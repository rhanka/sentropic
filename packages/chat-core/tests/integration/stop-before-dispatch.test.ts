import { expect, it, vi } from 'vitest';
import { mapMessages, createAgentSession } from '../../src/agent.js';
import type { MeshStreamEvent } from '../../src/mesh-port.js';

const stream = () => import('../../../llm-gateway/src/native-sse.js');
const message = { type: 'message', role: 'assistant', content: [], stop_reason: null };
const start = { type: 'message_start', message };
const open = (index: number, id: string) => ({ type: 'content_block_start', index,
  content_block: { type: 'tool_use', id, name: 'lookup', input: {} } });
const part = (index: number, partial_json: string) => ({ type: 'content_block_delta', index,
  delta: { type: 'input_json_delta', partial_json } });
const close = (index: number) => ({ type: 'content_block_stop', index });
const end = (stop_reason: string) => ({ type: 'message_delta', delta: { stop_reason } });
const stop = { type: 'message_stop' };
const one = [start, open(0, 'wire'), part(0, '{}'), close(0), end('tool_use')];
const encode = (items: unknown[]) => items.map(item =>
  'event: ' + (item as { type: string }).type + '\ndata: ' + JSON.stringify(item) + '\n\n').join('');
const sse = (items: unknown[], extra = '') => new Response(encode(items) + extra);
async function collect(response: Response, streaming = true, out: MeshStreamEvent[] = []) {
  for await (const e of mapMessages(response, new AbortController().signal, streaming ? stream : undefined))
    out.push(e);
  return out;
}

it('stop-before-dispatch holds all calls until complete and preserves IDs across interleaved deltas', async () => {
  const frames = [start, open(0, 'A'), open(1, 'B'), part(1, '{"n":'), part(0, '{}'),
    close(0), part(1, '2}'), close(1), end('tool_use'), stop];
  const expected = [
    { type: 'tool_call_start', data: { tool_call_id: 'A', name: 'lookup', args: '{}' } },
    { type: 'tool_call_start', data: { tool_call_id: 'B', name: 'lookup', args: '{"n":2}' } },
    { type: 'done', data: {} },
  ];
  expect(await collect(sse(frames))).toEqual(expected);
  expect(await collect(Response.json({ ...message, stop_reason: 'tool_use',
    content: [open(0, 'A').content_block, { ...open(1, 'B').content_block, input: { n: 2 } }] }), false))
    .toEqual(expected);
});

it.each([
  one, [...one.slice(0, 3), end('tool_use'), stop], [...one, stop, { type: 'error' }],
  [start, open(0, 'x'), open(1, 'x'), close(1), close(0), end('tool_use'), stop],
  [start, open(0, 'x'), open(0, 'y'), close(0), end('tool_use'), stop],
  [...one.slice(0, 4), end('end_turn'), stop], [...one, stop, stop],
  [start, part(0, '{}'), ...one.slice(1), stop], [...one.slice(1), stop],
  ...['[]', 'null', '42', '{', '{}{}'].map(json =>
    [start, open(0, 'x'), part(0, json), close(0), end('tool_use'), stop]),
].map(frames => ({ frames })))('rejects invalid completion without leaking calls %#', async ({ frames }) => {
  const seen: MeshStreamEvent[] = [];
  await expect(collect(sse(frames), true, seen)).rejects.toThrow();
  expect(seen).toEqual([]);
});

it('fails closed on a partial trailing frame or malformed data', async () => {
  for (const tail of ['data: {', 'data: oops\n\n', 'event: error\n\n']) {
    const seen: MeshStreamEvent[] = [];
    await expect(collect(sse([...one, stop], tail), true, seen)).rejects.toThrow();
    expect(seen).toEqual([]);
  }
});

it('cancels a pending reader after a completed block without dispatch', async () => {
  const controller = new AbortController();
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode(encode(one))); },
    pull() { controller.abort(); }, cancel,
  }));
  await expect(mapMessages(response, controller.signal, stream).next()).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});

it('uses the same runtime finalizer for SSE with a lazy host framer', async () => {
  const load = vi.fn(stream);
  const agent = createAgentSession({
    model: { providerId: 'anthropic', modelId: 'model' },
    scope: { userId: 'user', sessionId: 's', workspaceId: 'w', currentUserRole: null, canWrite: false, readOnly: true },
    stream: load, transport: async (_, body) => {
      expect(body.stream).toBe(true);
      return sse([start, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } },
        close(0), end('end_turn'), stop]);
    },
  });
  expect(load).not.toHaveBeenCalled();
  expect(await agent.turn('hi')).toBe('hello');
  expect(load).toHaveBeenCalledOnce();
  expect(agent.events().map(e => e.eventType)).toEqual(['content_delta', 'done']);
});
