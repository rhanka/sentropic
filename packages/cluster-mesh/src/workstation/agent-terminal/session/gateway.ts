// SPDX-License-Identifier: Apache-2.0
import type { ModelAccess, ModelRow, SessionBlock, Usage } from '../types.js';

/** A cause written for the owner. */
export class TurnProblem extends Error {}

export interface ModelReply {
  content: SessionBlock[];
  usage: Usage;
  measured: boolean;
  observed?: string;
  empty?: boolean;
  problem?: TurnProblem;
}
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function refusal(response: Response, model: ModelRow, expired: boolean): Promise<TurnProblem> {
  const raw = (await response.text().catch(() => '')).slice(0, 65_536);
  let detail = '';
  try {
    const { error, message } = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    detail = String((isObject(error) ? error.message : error) ?? message ?? '');
  } catch { /* the status is enough */ }
  const { status } = response;
  const cause = expired ? 'the model gateway session expired'
    : status === 401 || status === 403 ? `the account of ${model.provider} is refused`
    : status === 429 ? `the allowance of ${model.provider} is used, or too many requests were sent`
      : status === 404 ? 'the model is unknown to the gateway' : 'the model service failed';
  const enrol = !expired && model.provider === 'mistral' && (status === 401 || status === 403) ? ' Re-enter the Mistral API key with /key.' : '';
  const retryAfter = response.headers.get('retry-after')?.trim();
  const wait = status === 429 && retryAfter && /^\d+$/.test(retryAfter) ? ` Retry after ${retryAfter} seconds.` : '';
  return new TurnProblem(`${model.id}: ${cause} (HTTP ${status})${detail && ': ' + detail.slice(0, 300)}.${enrol}${wait} /model changes the model.`);
}

/** One call to the model. `taken` holds the call names of the session, which must not repeat: some providers name
 *  a call after its tool or its position. */
export async function askModel(options: {
  access: ModelAccess; model: ModelRow; body: { max_tokens: number }; taken: Set<string>; signal: AbortSignal;
  timeoutMs: number; fetch: typeof fetch;
}): Promise<ModelReply> {
  const { access, model, body, taken, signal, timeoutMs } = options;
  // A stop of the owner or the end of the wait, whichever comes first.
  const either = new AbortController(), stop = () => either.abort(signal.reason);
  let late = false, answer: unknown;
  const timer = setTimeout(() => { late = true; either.abort(); }, timeoutMs);
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const payload = JSON.stringify(body);
    const request = async () => {
      const { endpoint, token, expires } = await access.ensure();
      either.signal.throwIfAborted();
      const response = await options.fetch(`${endpoint}/v1/messages`, {
        method: 'POST', redirect: 'error', signal: either.signal,
        headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
        body: payload,
      });
      // Admission adds a receipt before inference, including on provider errors.
      const expired = response.status === 401 && expires !== undefined && expires <= Date.now()
        && !response.headers.has('x-sentropic-receipt');
      return { response, expired };
    };
    let { response, expired } = await request();
    if (expired) {
      await response.body?.cancel().catch(() => {});
      either.signal.throwIfAborted();
      ({ response, expired } = await request());
    }
    if (!response.ok) throw await refusal(response, model, expired);
    answer = await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TurnProblem) throw error;
    throw new TurnProblem(late ? `${model.id} gave no answer in ${Math.round(timeoutMs / 1000)} seconds.`
      : `The model gateway does not answer: ${(error as Error).message}.`, { cause: error });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
  if (!isObject(answer) || !Array.isArray(answer.content)) throw new TurnProblem(`${model.id} gave an unreadable answer.`);
  const counters = isObject(answer.usage) ? answer.usage : {};
  const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const usage: Usage = {
    input: count(counters.input_tokens), output: count(counters.output_tokens),
    cacheRead: count(counters.cache_read_input_tokens), cacheWrite: count(counters.cache_creation_input_tokens),
    costUsd: null, rounds: 1,
  };
  const measured = usage.input !== null && usage.output !== null
    && ['cache_read_input_tokens', 'cache_creation_input_tokens'].every(key => !(key in counters) || count(counters[key]) !== null);
  const observed = typeof answer.model === 'string' ? answer.model : undefined;
  const reply = { content: [] as SessionBlock[], usage, measured, ...(observed === undefined ? {} : { observed }) };
  if (answer.stop_reason === 'max_tokens') {
    return { ...reply, problem: new TurnProblem(`The answer was cut at ${body.max_tokens} tokens. Ask for smaller steps.`) };
  }
  const reason = answer.stop_reason;
  if (typeof reason !== 'string' || !['end_turn', 'tool_use', 'stop_sequence'].includes(reason)) {
    // This transport receives one JSON message. Upstream stream events are not observable here.
    const known = ['refusal', 'error', 'pause_turn', 'model_context_window_exceeded'];
    const stop = reason === null ? 'null' : reason === undefined ? 'missing'
      : typeof reason === 'string' && known.includes(reason) ? reason : 'unknown';
    const reasoning = !!(answer.reasoning || answer.reasoning_content) || answer.content.some(block =>
      isObject(block) && (block.type === 'thinking' || block.type === 'redacted_thinking' ||
        block.type === 'reasoning' || block.reasoning || block.reasoning_content));
    const count = answer.content.length;
    return { ...reply, problem: new TurnProblem(`${model.id} stopped without an answer. Gateway reply · 1 JSON message · 0 stream events · `
      + `${count} content ${count === 1 ? 'block' : 'blocks'} · stop reason ${stop} · reasoning ${reasoning ? 'seen' : 'not seen'}.`) };
  }

  const content = answer.content.flatMap((block: unknown): SessionBlock[] => {
    if (!isObject(block)) return [];
    if (block.type === 'text' && typeof block.text === 'string' && block.text) return [{ type: 'text', text: block.text }];
    if (block.type === 'thinking') return [{ type: 'thinking', thinking: String(block.thinking ?? ''),
      ...(typeof block.signature === 'string' && { signature: block.signature }) }];
    if (block.type !== 'tool_use') return [];
    const wanted = String(block.id ?? '').trim() || 'call';
    let id = wanted;
    for (let n = 2; taken.has(id); n += 1) id = `${wanted}-${n}`;
    taken.add(id);
    return [{ type: 'tool_use', id, name: String(block.name ?? '').trim() || 'unknown',
      input: isObject(block.input) ? block.input : { unreadable: String(block.input) } }];
  });
  if (content.some(block => block.type === 'tool_use') !== (reason === 'tool_use'))
    return { ...reply, problem: new TurnProblem(`${model.id} returned tool calls inconsistent with its stop reason.`) };
  const empty = !content.some(block => block.type === 'tool_use' || (block.type === 'text' && block.text.trim()));
  if (empty) content.push({ type: 'text', text: '(The model ended without a text.)' });
  return { ...reply, content, ...(empty && { empty }) };
}

/** The sentence for the owner. The compared texts are those of chat-core. */
export function explain(error: unknown, model: ModelRow, maxRounds: number): string {
  if (error instanceof TurnProblem) return error.message;
  const message = error instanceof Error ? error.message : String(error);
  if (message === 'Tool iteration limit') return `The limit of ${maxRounds} model calls in one turn is reached. Say "continue" to go on.`;
  if (message === 'Context budget exceeded') return `The conversation is too long for ${model.id}. Use /compact or /clear.`;
  if (message === 'Tool loop stopped') return 'The model repeated the same failing call.';
  return message;
}
