import type { AgentOptions } from './agent.js';
import { budgetSnapshot } from './context-budget.js';

export type RequestBody = Parameters<AgentOptions['transport']>[1];
export type CountInput = Omit<RequestBody, 'stream' | 'max_tokens'>;
export const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

async function nativeCount(options: AgentOptions, input: CountInput, signal: AbortSignal) {
  const { countTokens } = options;
  if (!countTokens) return;
  const controller = new AbortController(), pending = controller.signal;
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(new DOMException('Count timeout', 'TimeoutError')),
    options.limits?.countTimeoutMs ?? 2000);
  const count = async () => {
    const response = await countTokens('/v1/messages/count_tokens', structuredClone(input), pending);
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (response.status === 400 || response.status === 404) return;
      throw new Error(`Token count HTTP ${response.status}`);
    }
    const cancel = () => { void response.body?.cancel().catch(() => {}); };
    if (pending.aborted) { cancel(); return; }
    const data = await response.json().catch(() => null);
    if (Number.isSafeInteger(data?.input_tokens) && data.input_tokens >= 0) return data.input_tokens as number;
  };
  try {
    return await Promise.race([count(), new Promise<never>((_, reject) => {
      pending.addEventListener('abort', () => reject(pending.reason), { once: true });
      pending.throwIfAborted();
    })]);
  } catch (error) {
    signal.throwIfAborted();
    if (!(error instanceof Error && error.name === 'TimeoutError')) throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

export async function measure(options: AgentOptions, body: RequestBody, signal: AbortSignal) {
  signal.throwIfAborted();
  const { stream, max_tokens, ...input } = body;
  const count = await nativeCount(options, input, signal);
  signal.throwIfAborted();
  const estimated = count ?? bytes(body) + 16 + body.messages.length * 4;
  const { contextWindow = 8192, soft = 75, hard = 90 } = options.limits ?? {};
  const snapshot = budgetSnapshot(estimated + max_tokens, contextWindow, soft, hard);
  options.budget?.({ ...snapshot, source: count == null ? 'utf8-estimate' : 'count_tokens' });
  return snapshot;
}
