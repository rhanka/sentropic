import type { AnthropicAdapterClient } from '../adapters.js';
import { getSecretAuthMaterial } from '../auth.js';
import type { GenerateRequest, GenerateResponse, StreamRequest, StreamResult } from '../generation.js';
import { NativeMessagesUpstreamError } from '../native-messages.js';
import type { ProviderRuntimeContext } from '../registry.js';
import type { StreamEvent } from '../streaming.js';
import { claudeDirectBody } from './claude-direct-request.js';
import { decodeClaudeMessage, protocolError } from './claude-direct-response.js';
import { decodeClaudeStream } from './claude-direct-stream.js';

export interface ClaudeDirectRuntimeClientOptions {
  fetch?: typeof fetch;
}

const unavailable = () => new NativeMessagesUpstreamError({ status: 401, code: 'account_unavailable' });
const aborted = () => new DOMException('Request aborted', 'AbortError');
const MAX_JSON_BYTES = 2 * 1024 * 1024;

/** Dedicated browser grants only. No CLI inference, redirects, API keys or automatic retries. */
export class ClaudeDirectRuntimeClient implements AnthropicAdapterClient {
  constructor(private readonly options: ClaudeDirectRuntimeClientOptions = {}) {}

  private async open(request: StreamRequest, context: ProviderRuntimeContext | undefined, stream: boolean) {
    if (request.signal?.aborted) throw aborted();
    let body: string;
    try { body = claudeDirectBody(request, stream); }
    catch { throw new Error('Unsupported Claude Messages request'); }
    const auth = getSecretAuthMaterial(context?.auth ?? (typeof request.auth === 'function' ? undefined : request.auth));
    if (auth?.type !== 'account-transport' || auth.provider !== 'claude-code' || 'status' in auth
      || auth.metadata?.enrollmentMethod !== 'browser'
      || typeof auth.metadata.authClientConfigVersion !== 'string'
      || !/^claude-direct-v1-[0-9a-f]{64}$/.test(auth.metadata.authClientConfigVersion)
      || !Array.isArray(auth.metadata.scopes) || !auth.metadata.scopes.includes('user:inference')
      || !auth.accountId?.trim() || !auth.accessToken
      || !/^[\w.~+/-]+=*$/.test(auth.accessToken) || auth.accessToken.startsWith('sk-ant-api')
      || !auth.expiresAt || !(Date.parse(auth.expiresAt) > Date.now())) throw unavailable();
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
        headers: { Authorization: 'Bearer ' + auth.accessToken, 'User-Agent': '@sentropic/llm-mesh',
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
      let size = 0;
      const bounded = call.response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > MAX_JSON_BYTES) throw protocolError();
          controller.enqueue(chunk);
        },
      }), { signal: call.signal });
      const raw = await new Response(bounded).json();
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
