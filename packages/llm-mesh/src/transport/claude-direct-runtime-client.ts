import type { AnthropicAdapterClient } from '../adapters.js';
import { getSecretAuthMaterial, type AccountTransportAuthMaterial } from '../auth.js';
import type { GenerateRequest, GenerateResponse, StreamRequest, StreamResult } from '../generation.js';
import { NativeMessagesUpstreamError } from '../native-messages.js';
import type { ProviderRuntimeContext } from '../registry.js';
import type { StreamEvent } from '../streaming.js';
import { claudeDirectBody } from './claude-direct-request.js';
import { decodeClaudeMessage, protocolError } from './claude-direct-response.js';
import { decodeClaudeStream } from './claude-direct-stream.js';

export interface ClaudeDirectRuntimeClientOptions {
  acceptWorkspaceBilling: true;
  fetch?: typeof fetch;
  /** Optional trusted account binding. When present, reject per-request credentials. */
  acquire?: (signal?: AbortSignal) => Promise<AccountTransportAuthMaterial>;
}

const unavailable = () => new NativeMessagesUpstreamError({ status: 401, code: 'account_unavailable' });
const aborted = () => new DOMException('Request aborted', 'AbortError');

/** Claude Console OAuth only. No CLI inference, redirects, API keys or automatic retries. */
export class ClaudeDirectRuntimeClient implements AnthropicAdapterClient {
  constructor(private readonly options: ClaudeDirectRuntimeClientOptions) {}

  private async open(request: StreamRequest, context: ProviderRuntimeContext | undefined, stream: boolean) {
    if (request.signal?.aborted) throw aborted();
    if (this.options.acceptWorkspaceBilling !== true) throw unavailable();
    let body: string;
    try { body = claudeDirectBody(request, stream); }
    catch { throw new Error('Unsupported Claude Messages request'); }
    if (this.options.acquire && (context?.auth || request.auth)) throw unavailable();
    const auth = this.options.acquire ? await this.options.acquire(request.signal)
      : getSecretAuthMaterial(context?.auth ?? (typeof request.auth === 'function' ? undefined : request.auth));
    if (auth?.type !== 'account-transport' || auth.provider !== 'claude-console' || 'status' in auth
      || !auth.accountId?.trim() || auth.refreshToken || auth.headers || !auth.accessToken
      || !/^[\w.~+/-]+=*$/.test(auth.accessToken) || auth.accessToken.startsWith('sk-ant-api')
      || (auth.expiresAt != null && !(Date.parse(auth.expiresAt) > Date.now()))) throw unavailable();
    if (request.signal?.aborted) throw aborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, 120_000);
    const cleanup = () => {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', abort);
      abort();
    };
    const failure = () => request.signal?.aborted ? aborted() : controller.signal.aborted
      ? new NativeMessagesUpstreamError({ status: 504, code: 'timeout' }) : protocolError();
    let response: Response;
    try {
      response = await (this.options.fetch ?? fetch)('https://api.anthropic.com/v1/messages', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: controller.signal,
        headers: { Authorization: 'Bearer ' + auth.accessToken,
          'anthropic-version': '2026-10-21', 'Content-Type': 'application/json' },
        body,
      });
    } catch {
      const error = failure();
      cleanup();
      throw error;
    }
    if (controller.signal.aborted || response.status !== 200 || !response.body) {
      const error = controller.signal.aborted || response.status === 200
        ? failure() : new NativeMessagesUpstreamError({ status: response.status });
      cleanup();
      void response.body?.cancel().catch(() => {});
      throw error;
    }
    return { response, signal: controller.signal, failure, cleanup };
  }

  async generate(request: GenerateRequest, context?: ProviderRuntimeContext): Promise<GenerateResponse> {
    const call = await this.open(request, context, false);
    try {
      const raw = await call.response.json();
      if (call.signal.aborted) throw aborted();
      return decodeClaudeMessage(request, raw);
    } catch { throw call.failure(); }
    finally { call.cleanup(); }
  }

  async stream(request: StreamRequest, context?: ProviderRuntimeContext): Promise<StreamResult> {
    return this.events(request, context);
  }

  private async *events(request: StreamRequest, context?: ProviderRuntimeContext): AsyncGenerator<StreamEvent> {
    const call = await this.open(request, context, true);
    try { yield* decodeClaudeStream(request, call.response.body!, call.signal); }
    catch { throw call.failure(); }
    finally { call.cleanup(); }
  }
}
