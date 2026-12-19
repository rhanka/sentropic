import type { MeshStreamEvent } from './mesh-port.js';
type Frame = { event?: string; data?: string; rawBytes: Uint8Array };
export type LoadGateway = () => Promise<{
  parseNativeSseStream(source: AsyncIterable<Uint8Array>): AsyncIterable<Frame>;
}>;
type Tool = { id: string; name: string; input: object; partial?: string };
type Block = { type: string; closed: boolean; tool?: Tool };
function requireValid(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid or incomplete Messages response');
}
const isObject = (value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value);
async function* frames(response: Response, signal: AbortSignal, load?: LoadGateway) {
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Messages HTTP ${response.status}`);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, framed = 0;
  async function* chunks() {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return;
      requireValid((bytes += value.length) <= 1_048_576);
      yield value;
    }
  }
  try {
    if (load) {
      const { parseNativeSseStream } = await load();
      for await (const frame of parseNativeSseStream(chunks())) {
        framed += frame.rawBytes.length;
        const raw = decoder.decode(frame.rawBytes);
        if (!frame.event && frame.data === undefined && (!raw.trim() || raw.startsWith(':'))) continue;
        requireValid(frame.data);
        const event = JSON.parse(frame.data);
        requireValid(!frame.event || frame.event === event?.type);
        yield event;
      }
      requireValid(bytes === framed);
    } else {
      let json = '';
      for await (const chunk of chunks()) json += decoder.decode(chunk, { stream: true });
      const message = JSON.parse(json + decoder.decode());
      requireValid(Array.isArray(message?.content));
      yield { type: 'message_start', message: { ...message, content: [], stop_reason: null } };
      for (const [index, content_block] of message.content.entries()) {
        yield { type: 'content_block_start', index, content_block };
        yield { type: 'content_block_stop', index };
      }
      yield { type: 'message_delta', delta: message };
      yield { type: 'message_stop' };
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}
export async function* mapMessages(response: Response, signal: AbortSignal, load?: LoadGateway,
  record?: (input: number, output: number, spend?: number) => void): AsyncGenerator<MeshStreamEvent> {
  let usage;
  const blocks = new Map<number, Block>(), ids = new Set<string>();
  let started = false, stopped = false, reason = '', hasText = false;
  for await (const event of frames(response, signal, load)) {
    signal.throwIfAborted();
    const { type, index, delta, message, content_block: b } = event;
    requireValid(!stopped);
    if (type === 'ping') continue;
    if (type === 'message_start') {
      requireValid(!started && message?.type === 'message' && message.role === 'assistant'
        && Array.isArray(message.content) && !message.content.length && message.stop_reason === null);
      usage = message.usage;
      started = true;
      continue;
    }
    requireValid(started);
    if (type === 'message_stop') {
      requireValid(reason);
      stopped = true;
      continue;
    }
    requireValid(!reason);
    if (type === 'message_delta') {
      requireValid([...blocks.values()].every(block => block.closed));
      if (event.usage) usage = { ...usage, ...event.usage };
      reason = ids.size ? 'tool_use' : 'end_turn';
      requireValid(delta?.stop_reason === reason && (ids.size || hasText));
      continue;
    }
    requireValid(Number.isSafeInteger(index) && index >= 0);
    const block = blocks.get(index);
    if (type === 'content_block_start') {
      requireValid(!block && b);
      const next: Block = { type: b.type, closed: false };
      blocks.set(index, next);
      if (b.type === 'tool_use') {
        requireValid(typeof b.id === 'string' && b.id && b.id.trim() === b.id && !ids.has(b.id)
          && typeof b.name === 'string' && b.name && b.name.trim() === b.name && isObject(b.input));
        ids.add(b.id);
        next.tool = { id: b.id, name: b.name, input: b.input };
        continue;
      }
    } else {
      requireValid(block && !block.closed);
      if (type === 'content_block_stop') {
        block.closed = true;
        continue;
      }
      requireValid(type === 'content_block_delta' && delta);
      if (block.tool) {
        requireValid(delta.type === 'input_json_delta' && typeof delta.partial_json === 'string'
          && !Object.keys(block.tool.input).length);
        block.tool.partial = (block.tool.partial ?? '') + delta.partial_json;
        continue;
      }
      if (block.type === 'thinking' && delta.type === 'signature_delta' && typeof delta.signature === 'string') continue;
      requireValid(delta.type === block.type + '_delta');
    }
    const kind = block?.type ?? b.type;
    const text = (block ? delta : b)[kind];
    requireValid((kind === 'text' || kind === 'thinking') && typeof text === 'string');
    if (kind === 'text' && text.trim()) hasText = true;
    if (text) yield { type: kind === 'text' ? 'content_delta' : 'reasoning_delta', data: { delta: text } };
  }
  signal.throwIfAborted();
  requireValid(stopped);
  // Validate the entire batch before handing the first call to the runtime.
  const calls: MeshStreamEvent[] = [];
  for (const [, { tool }] of [...blocks].sort(([a], [b]) => a - b)) {
    if (!tool) continue;
    const args = tool.partial ?? JSON.stringify(tool.input);
    requireValid(isObject(JSON.parse(args)));
    calls.push({ type: 'tool_call_start', data: { tool_call_id: tool.id, name: tool.name, args } });
  }
  if (usage) record?.(usage.input_tokens, usage.output_tokens, usage.estimated_spend_micros);
  for (const call of calls) { signal.throwIfAborted(); yield call; }
  yield { type: 'done', data: {} };
}
