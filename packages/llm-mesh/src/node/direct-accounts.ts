import { ClaudeCodeEnrollmentProvider, claudeDirectProfile } from '../enrollment/claude-code.js';
import { MistralVibeEnrollmentProvider } from '../enrollment/mistral-vibe.js';
import { LocalAccountTransportService } from '../service/local-account-transport-service.js';
import { EncryptedFileKeyring } from './keyring/encrypted-file-keyring.js';
import { AnthropicAdapter, MistralAdapter, type ProviderAdapterClient } from '../adapters.js';
import { createLlmMesh, type LlmMesh } from '../mesh.js';
import { createProviderRegistry } from '../registry.js';
import { ClaudeDirectRuntimeClient } from '../transport/claude-direct-runtime-client.js';
import { MistralRuntimeClient } from '../transport/mistral-runtime-client.js';

export type DirectAccountOptions = {
  keyringDir: string;
  masterKey: Uint8Array;
  ownerScope: string;
  fetch?: typeof fetch;
} & ({ provider: 'claude-code'; clientId: string } | { provider: 'mistral-vibe' });

function openDirectAccounts(options: DirectAccountOptions) {
  const { provider, ownerScope, keyringDir, masterKey, fetch: send = fetch } = options;
  if (!ownerScope?.trim() || !keyringDir?.trim() || !['claude-code', 'mistral-vibe'].includes(provider)) {
    throw new Error('A provider, owner scope and encrypted keyring directory are required');
  }
  const keyring = new EncryptedFileKeyring(keyringDir, Buffer.from(masterKey));
  const sendWithHeaders: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('user-agent', '@sentropic/llm-mesh');
    return send(url, { ...init, headers, credentials: 'omit' });
  };
  const fetchFn: typeof fetch = (url, init) => sendWithHeaders(url, { ...init, redirect: 'error' });
  const profile = options.provider === 'claude-code' ? claudeDirectProfile(options.clientId) : undefined;
  const configResolver = { resolveConfig: async () => profile ?? {} };
  const enrollment = profile
    ? new ClaudeCodeEnrollmentProvider({ configResolver, fetchFn })
    : new MistralVibeEnrollmentProvider({ fetchFn: sendWithHeaders });
  const service = new LocalAccountTransportService(keyring, new Map([[provider, enrollment]]), configResolver);
  return { service, profile, fetchFn, ownerScope: ownerScope.trim() };
}

export class DirectAccountUnavailableError extends Error {
  constructor() { super('Account unavailable for the selected owner, provider or application'); }
}

export interface DirectAccountConsent {
  url: string;
  expiresAt: string;
}

/** One credential owner per keyring. Both providers reuse the service's persistence and acquisition. */
export function createDirectAccounts(options: DirectAccountOptions) {
  const { provider } = options;
  const { service, profile, fetchFn, ownerScope } = openDirectAccounts(options);
  const targetProviderId = profile ? 'anthropic' : 'mistral';
  const Client = profile ? ClaudeDirectRuntimeClient : MistralRuntimeClient;
  const Adapter = profile ? AnthropicAdapter : MistralAdapter;

  async function enroll(authorize: (consent: DirectAccountConsent) => Promise<string | void>) {
    const session = await service.enroll(provider, {
      configRef: provider, ownerScope, redirectUri: '', mode: 'cli',
    }).catch(() => { throw new Error('Browser enrollment unavailable'); });
    try {
      if (session.kind !== 'authorization-url') throw new Error();
      const code = await authorize({ url: session.url, expiresAt: session.expiresAt });
      const completed = profile
        ? await service.completeClaudeEnrollment(session.enrollmentId, code ?? '', ownerScope)
        : await service.pollForCompletion(session.enrollmentId);
      return { accountId: completed.accountId, providerId: provider };
    } catch {
      throw new Error('Browser enrollment failed. Check the application grant and start a new sign-in.');
    } finally { await service.cancel(session.enrollmentId); }
  }

  function mesh(accountId: string): LlmMesh {
    const acquire = async (modelId?: string, signal?: AbortSignal) => {
      if (signal?.aborted) throw new DOMException('Request aborted', 'AbortError');
      const lease = await service.acquireDirect({
        accountId, ownerScopeRef: ownerScope, transportProviderId: provider, targetProviderId, modelId,
      }, profile?.id).catch(() => { throw new DirectAccountUnavailableError(); });
      const { refreshToken: _private, ...auth } = lease.material;
      // Bind the outcome to the exact lease, and count only a provider HTTP 401.
      const client = new Client({ fetch: async (url, init) => {
        const response = await fetchFn(url, init);
        if (response.status === 401) await service.recordDirectAuthFailure(lease).catch(() => {});
        return response;
      } });
      return { client, auth, release: () => service.release(lease) };
    };
    const bound: ProviderAdapterClient = {
      async generate(request) {
        const { client, auth, release } = await acquire(request.modelId, request.signal);
        try { return await client.generate(request, { auth }); }
        finally { await release(); }
      },
      async stream(request) {
        return (async function* () {
          const { client, auth, release } = await acquire(request.modelId, request.signal);
          try { yield* await client.stream(request, { auth }); }
          finally { await release(); }
        })();
      },
    };
    const adapter = new Adapter({ client: bound, validateAuth: source => source
      ? { ok: false, message: 'Cannot override a bound mesh account' } : { ok: true } });
    return createLlmMesh({ registry: createProviderRegistry([adapter]) });
  }
  return { enroll, mesh };
}
