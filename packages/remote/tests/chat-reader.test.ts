import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectChat, type ChatEvent } from '../src/ui/chat/reader.ts';

const bootstrap = () => Response.json({ cursor: 'initial', events: [] });
const stream = (source: string) => new Response(new ReadableStream({
  start(controller) {
    for (const byte of new TextEncoder().encode(source)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  },
}), { headers: { 'content-type': 'text/event-stream' } });

test('only applied frames advance the in-memory cursor across split Unicode and EOF', async t => {
  const calls: { url: string; headers: Headers }[] = [];
  const events: ChatEvent[] = [];
  const eof = Promise.withResolvers<void>();
  const stop = connectChat(async (url, init) => {
    assert.equal(init?.mode, 'same-origin');
    assert.equal(init?.cache, 'no-store');
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    if (calls.length === 1) return bootstrap();
    return stream('event: stream_ready\ndata: {}\n\nevent: content_delta\nid: first\n' +
      'data: {"streamId":"a","sequence":1,"data":{"delta":"👋"}}\n\nevent: done\nid: partial\ndata: {');
  }, 'a/b', 'private', {
    reset() {}, apply: event => events.push(event), state(state) { if (state === 'offline') eof.resolve(); },
  }, 'restore');
  t.after(() => { stop(); });
  await eof.promise;
  assert.equal(stop(), 'first');
  assert.deepEqual(events, [{ streamId: 'a', sequence: 1, type: 'content_delta', data: { delta: '👋' } }]);
  assert.deepEqual(calls.map(c => c.url), ['/api/v1/chat/sessions/a%2Fb/bootstrap', '/api/v1/chat/sessions/a%2Fb/stream']);
  assert.deepEqual(calls.map(c => c.headers.get('last-event-id')), ['restore', 'initial']);
  assert.ok(calls.every(c => c.headers.get('x-remote-view') === 'private'));
});

test('a closed selection ignores a late bootstrap and never opens SSE', async () => {
  const response = Promise.withResolvers<Response>();
  let calls = 0;
  const stop = connectChat(() => { calls++; return response.promise; }, 's', 'private', {
    state() {}, apply: assert.fail, reset: assert.fail,
  });
  stop();
  response.resolve(bootstrap());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
});

test('a rejected event forces resync and cannot commit its id', async t => {
  const eof = Promise.withResolvers<void>();
  const states: string[] = [];
  const stop = connectChat(async url => String(url).endsWith('bootstrap') ? bootstrap() :
    stream('event: status\nid: skipped\ndata: {"sequence":12}\n\n'), 's', 'private', {
    reset() {}, apply() { throw new Error('gap'); },
    state(s) { states.push(s); if (s === 'offline') eof.resolve(); },
  });
  t.after(() => { stop(); });
  await eof.promise;
  assert.ok(states.includes('gap'));
  assert.equal(stop(), undefined);
});

test('bootstrap reconciles native receipts without a new command', async t => {
  const receipts: unknown[] = [];
  const done = Promise.withResolvers<void>();
  const stop = connectChat(async (url, init) => {
    assert.equal(init?.method, undefined);
    if (String(url).endsWith('bootstrap')) return Response.json({
      cursor: 'c', events: [], receipts: [{ inputId: 'opaque', disposition: 'applied' }],
    });
    return new Response(null, { status: 403 });
  }, 's', 'view', {
    receipt: data => receipts.push(data),
    reset() {}, apply: assert.fail, state(value) { if (value === 'revoked') done.resolve(); },
  });
  t.after(() => { stop(); });
  await done.promise;
  assert.deepEqual(receipts, [{ inputId: 'opaque', disposition: 'applied' }]);
});
