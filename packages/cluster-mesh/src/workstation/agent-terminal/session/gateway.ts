import type { ModelAccess, ModelRow, SessionBlock } from '../types.js';

/** A cause written for the owner. */
export class TurnProblem extends Error {}

export interface ModelReply { content: SessionBlock[]; input: number; output: number; measured: boolean; observed?: string; empty?: boolean }
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

async function refusal(response: Response, model: ModelRow): Promise<TurnProblem> {
  const raw = (await response.text().catch(() => '')).slice(0, 65_536);
  let detail = '';
  try {
    const { error, message } = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    detail = String((isObject(error) ? error.message : error) ?? message ?? '');
  } catch { /* the status is enough */ }
  const { status } = response;
  const cause = status === 401 || status === 403 ? `the account of ${model.provider} is refused`
    : status === 429 ? `the allowance of ${model.provider} is used, or too many requests were sent`
      : status === 404 ? 'the model is unknown to the gateway' : 'the model service failed';
  return new TurnProblem(`${model.id}: ${cause} (HTTP ${status})${detail && ': ' + detail.slice(0, 300)}. /model changes the model.`);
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
  let late = false, asked = false, answer: unknown;
  const timer = setTimeout(() => { late = true; either.abort(); }, timeoutMs);
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    asked = true;
    const { endpoint, token } = await access.ensure();
    const response = await options.fetch(`${endpoint}/v1/messages`, {
      method: 'POST', redirect: 'error', signal: either.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await refusal(response, model);
    answer = await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TurnProblem) throw error;
    throw new TurnProblem(late ? `${model.id} gave no answer in ${Math.round(timeoutMs / 1000)} seconds.`
      : `The model gateway does not answer: ${(error as Error).message}.`, { cause: error });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    if (asked) access.used?.();
  }
  if (!isObject(answer) || !Array.isArray(answer.content)) throw new TurnProblem(`${model.id} gave an unreadable answer.`);
  if (answer.stop_reason === 'max_tokens')
    throw new TurnProblem(`The answer was cut at ${body.max_tokens} tokens. Ask for smaller steps.`);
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
    throw new TurnProblem(`${model.id} stopped without an answer. Gateway reply · 1 JSON message · 0 stream events · `
      + `${count} content ${count === 1 ? 'block' : 'blocks'} · stop reason ${stop} · reasoning ${reasoning ? 'seen' : 'not seen'}.`);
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
  const empty = !content.some(block => block.type === 'tool_use' || (block.type === 'text' && block.text.trim()));
  if (empty) content.push({ type: 'text', text: '(The model ended without a text.)' });
  const usage = isObject(answer.usage) ? answer.usage : {};
  const sum = (...names: string[]): number => names.reduce((all, name) => all + (Number(usage[name]) || 0), 0);
  const valid = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
  const measured = valid(usage.input_tokens) && valid(usage.output_tokens)
    && ['cache_read_input_tokens', 'cache_creation_input_tokens'].every(key => !(key in usage) || valid(usage[key]));
  return { content, input: sum('input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'), output: sum('output_tokens'), measured,
    ...(typeof answer.model === 'string' && { observed: answer.model }), ...(empty && { empty }) };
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
