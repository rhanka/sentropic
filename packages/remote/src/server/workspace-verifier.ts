import { createAuthClient, type FetchLike } from '@sentropic/auth-client';
import type { VerifiedWorkspace, WorkspaceVerifier } from '../broker/broker.ts';

export const remoteWorkspaceVerifyScope = 'remote:workspace-verify';
export const remoteApiTokenRefreshSkewSeconds = 60;

export interface ApiTokenSourceOptions {
  readonly issuerUrl: string;
  readonly resourceUri: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly tokenEndpoint?: string;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => Date;
}

export interface WorkspaceVerifierOptions {
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly bearerToken?: () => string | undefined | Promise<string | undefined>;
  readonly onUnauthorized?: () => void;
}

const defaultTimeoutMs = 2_000;

/**
 * In-process OAuth2 client_credentials token source reusing
 * `@sentropic/auth-client` with a 60 s pre-expiry refresh skew.
 * Derives the default token endpoint from `issuerUrl` (standalone IdP mount
 * `/api/v1/auth/oauth/token`), never from `apiBaseUrl`, and single-flights
 * concurrent mint requests.
 */
export function createApiTokenSource(options: ApiTokenSourceOptions): {
  readonly bearerToken: () => Promise<string>;
  readonly onUnauthorized: () => void;
} {
  const issuer = options.issuerUrl.replace(/\/+$/u, '');
  const resource = options.resourceUri.replace(/\/+$/u, '');
  const tokenEndpoint = options.tokenEndpoint ?? `${issuer}/api/v1/auth/oauth/token`;
  const client = createAuthClient({
    issuer,
    resource,
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    scope: [remoteWorkspaceVerifyScope],
    refreshSkewSeconds: remoteApiTokenRefreshSkewSeconds,
    tokenEndpoint,
    ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  let inFlight: Promise<string> | undefined;
  return {
    bearerToken: async () => {
      if (inFlight) return inFlight;
      const pending = client.getToken().then((token) => token.access_token);
      inFlight = pending;
      try {
        return await pending;
      } finally {
        if (inFlight === pending) inFlight = undefined;
      }
    },
    onUnauthorized: () => {
      inFlight = undefined;
      client.clearCache();
    },
  };
}

/**
 * HTTP adapter delegating Remote catalogue workspaceId verification to the
 * Sentropic API authority. Never stores or caches workspace membership in
 * Remote's database; fails closed on every error, timeout or mismatched reply.
 */
export function createApiWorkspaceVerifier(options: WorkspaceVerifierOptions): WorkspaceVerifier {
  const base = new URL(options.apiBaseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('Workspace verifier API URL must use http or https');
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

  return async ({ userId, tenantId, workspaceId }): Promise<VerifiedWorkspace | null> => {
    if (!userId || !tenantId || !workspaceId) return null;
    const url = new URL('/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/remote-verify', base);
    url.searchParams.set('principalId', userId);
    url.searchParams.set('tenantId', tenantId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const send = async (): Promise<Response> => {
        const token = await options.bearerToken?.();
        return fetchFn(url, {
          method: 'GET',
          signal: controller.signal,
          redirect: 'error',
          headers: token ? { authorization: 'Bearer ' + token } : undefined,
        });
      };
      let response = await send();
      if (response.status === 401 && options.onUnauthorized) {
        void response.body?.cancel().catch(() => {});
        options.onUnauthorized();
        response = await send();
      }
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (!body || typeof body !== 'object') return null;
      const record = body as Record<string, unknown>;
      if (record.workspaceId !== workspaceId || typeof record.name !== 'string' || !record.name.trim()) {
        return null;
      }
      return { workspaceId, name: record.name };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
