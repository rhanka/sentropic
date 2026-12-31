import type { StreamRequest } from '../generation.js';
import type { DoneEvent, StreamEvent } from '../streaming.js';
import { ClaudeMessage, protocolError, record } from './claude-direct-response.js';

const MAX_FRAME = 2 * 1024 * 1024;

async function* frames(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, { once: true });
  let pending = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (signal.aborted) break;
      pending += decoder.decode(value, { stream: !done });
      let split;
      while ((split = /\r?\n\r?\n/.exec(pending))) {
        if (split.index > MAX_FRAME) throw protocolError();
        const data = pending.slice(0, split.index).split(/\r?\n/)
          .filter(line => line.startsWith('data:')).map(line => line.slice(5)).join('\n');
        pending = pending.slice(split.index + split[0].length);
        if (data) yield record(JSON.parse(data));
        if (signal.aborted) throw protocolError();
      }
      if (done || pending.length > MAX_FRAME) break;
    }
    throw protocolError(); // EOF without message_stop is never a successful completion.
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    reader.releaseLock();
  }
}

export async function* decodeClaudeStream(request: StreamRequest,
  body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<StreamEvent> {
  let message: ClaudeMessage | undefined;
  let block: Record<string, unknown> | undefined;
  let index = 0;
  let input = '';
  let done: DoneEvent | undefined;
  for await (const event of frames(body, signal)) {
    if (event.type === 'ping') continue;
    if (event.type === 'message_start' && !message) {
      message = new ClaudeMessage(request, record(event.message));
      continue;
    }
    if (!message) throw protocolError();
    if (event.type === 'message_stop' && done) {
      yield done;
      return;
    }
    if (done) throw protocolError();
    if (event.type === 'message_delta' && !block) {
      done = message.done(record(event.delta).stop_reason, event.usage);
      continue;
    }
    if (event.index !== index) throw protocolError();
    if (event.type === 'content_block_start' && !block) {
      block = record(event.content_block);
      input = '';
      if (block.type === 'text') {
        if (typeof block.text !== 'string') throw protocolError();
        if (block.text) yield { type: 'content_delta', data: { delta: block.text, index } };
      } else if (!['tool_use', 'thinking', 'redacted_thinking'].includes(String(block.type))) {
        throw protocolError();
      }
    } else if (event.type === 'content_block_delta' && block) {
      const delta = record(event.delta);
      if (block.type === 'text' && delta.type === 'text_delta' && typeof delta.text === 'string') {
        yield { type: 'content_delta', data: { delta: delta.text, index } };
      } else if (block.type === 'tool_use' && delta.type === 'input_json_delta'
        && typeof delta.partial_json === 'string') {
        input += delta.partial_json;
        if (input.length > MAX_FRAME) throw protocolError();
      } else if (block.type !== 'thinking' || !['thinking_delta', 'signature_delta'].includes(String(delta.type))) {
        throw protocolError();
      }
    } else if (event.type === 'content_block_stop' && block) {
      if (block.type === 'tool_use') {
        if (input) block.input = JSON.parse(input);
        yield { type: 'tool_call_start', data: message.tool(block) };
      }
      block = undefined;
      index++;
    } else throw protocolError();
  }
}
