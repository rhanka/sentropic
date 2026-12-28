import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { connectChat } from '../src/ui/chat/reader.ts';
import type { ChatEvent, Consumer, FeedState, Start } from '../src/ui/chat/reader.ts';

const bootstrap = (data: object = {}) => Response.json({ cursor: 'initial', events: [], ...data });
/** Byte by byte: a character or a frame can be cut anywhere. */
const stream = (source: string) => new Response(new ReadableStream({
  start(controller) {
    for (const byte of new TextEncoder().encode(source)) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  },
}), { headers: { 'content-type': 'text/event-stream' } });
const frame = (id: string, event: string, data: object) => `event: ${event}\nid: ${id}\ndata: ${JSON.stringify(data)}\n\n`;
const ready = 'event: stream_ready\ndata: {"data":{"resync":false}}\n\n';

/** Reads until `state` is told, then stops there, as the conversation does when it is closed. */
async function reading(t: TestContext, answers: (() => Response)[], until: FeedState, more: Partial<Consumer> = {}, previous?: string) {
  const calls: { path: string; headers: Headers; init: RequestInit }[] = [];
  const starts: Start[] = [];
  const events: ChatEvent[] = [];
  const states: FeedState[] = [];
  const receipts: unknown[] = [];
  const reached = Promise.withResolvers<void>();
  const stop = connectChat(async (url, init = {}) => {
    calls.push({ path: String(url).split('/').at(-1)!, headers: new Headers(init.headers), init });
    return (answers.shift() ?? (() => new Response(null, { status: 403 })))();
  }, 'a/b', 'private', {
    state(value) { states.push(value); if (value === until) reached.resolve(); },
    start(from) { starts.push(from); }, apply(event) { events.push(event); }, receipt(data) { receipts.push(data); }, ...more,
  }, previous);
  t.after(() => { stop(); });
  await reached.promise;
  return { cursor: stop(), calls, starts, events, states, receipts };
}

test('only applied frames advance the place in the stream, across split characters and a cut', async (t) => {
  const result = await reading(t, [bootstrap, () => stream(ready + frame('first', 'content_delta', { streamId: 'a', sequence: 1, data: { delta: '👋' } }) +
    'event: done\nid: partial\ndata: {')], 'offline', {}, 'restore');
  assert.equal(result.cursor, 'first');
  assert.deepEqual(result.events, [{ streamId: 'a', sequence: 1, type: 'content_delta', data: { delta: '👋' } }]);
  assert.deepEqual(result.states, ['connecting', 'live', 'offline']);
  assert.deepEqual(result.calls.map(({ path }) => path), ['bootstrap', 'stream']);
  assert.deepEqual(result.calls.map(({ headers }) => headers.get('last-event-id')), ['restore', 'initial']);
  for (const { headers, init } of result.calls) {
    assert.equal(headers.get('x-remote-view'), 'private');
    assert.equal(headers.get('x-remote-server-tool-approval'), '1');
    assert.deepEqual([init.mode, init.cache, init.credentials, init.redirect], ['same-origin', 'no-store', 'same-origin', 'error']);
  }
});

test('the site says whether it goes on, what it lost, and which writes it received', async (t) => {
  const event = { eventType: 'content_delta', streamId: 'a', sequence: 4, data: { delta: 'x' } };
  const { starts, receipts, calls } = await reading(t, [
    () => bootstrap({ continued: true, truncated: true, events: [event], receipts: [{ inputId: 'opaque', disposition: 'applied' }] }),
  ], 'closed');
  assert.deepEqual(starts, [{ continued: true, truncated: true, events: [{ type: 'content_delta', streamId: 'a', sequence: 4, data: { delta: 'x' } }] }]);
  assert.deepEqual(receipts, [{ inputId: 'opaque', disposition: 'applied' }]);
  assert.ok(calls.every(({ init }) => init.method === undefined), 'reading never writes');
});

test('an event that does not follow asks for the conversation again, and never keeps its place', async (t) => {
  const { cursor, states } = await reading(t, [bootstrap, () => stream(ready + frame('skipped', 'status', { sequence: 12 }))], 'offline',
    { apply() { throw new Error('conflict'); } });
  assert.equal(cursor, undefined);
  assert.deepEqual(states, ['connecting', 'live', 'offline']);
  for (const lost of ['event: stream_ready\ndata: {"data":{"resync":true}}\n\n', 'event: status\ndata: {}\n\n', 'event: status\nid: a b\ndata: {}\n\n']) {
    assert.equal((await reading(t, [bootstrap, () => stream(lost)], 'offline')).cursor, undefined, lost);
  }
  assert.equal((await reading(t, [bootstrap, () => new Response(null, { status: 409 })], 'offline')).cursor, undefined);
});

test('the next try reads the conversation again after a conflict, and goes on after a simple cut', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const paths = async (second: () => Response) => {
    const calls: string[] = [];
    const answers = [bootstrap, second, bootstrap];
    const stop = connectChat(async (url) => { calls.push(String(url).split('/').at(-1)!); return (answers.shift() ?? (() => new Response(null, { status: 403 })))(); },
      's', 'view', { state() {}, start() {}, apply() {} });
    const pass = async () => { for (let turn = 0; turn < 40; turn++) await new Promise((resolve) => setImmediate(resolve)); };
    await pass();
    t.mock.timers.tick(250);
    await pass();
    stop();
    return calls.slice(0, 3);
  };
  assert.deepEqual(await paths(() => new Response(null, { status: 409 })), ['bootstrap', 'stream', 'bootstrap']);
  assert.deepEqual(await paths(() => stream(ready)), ['bootstrap', 'stream', 'stream']);
  assert.deepEqual(await paths(() => new Response(null, { status: 503 })), ['bootstrap', 'stream', 'stream']);
});

test('a refusal ends the reading, and a source without a conversation is told apart from it', async (t) => {
  for (const status of [401, 403]) assert.equal((await reading(t, [() => new Response(null, { status })], 'closed')).calls.length, 1);
  assert.equal((await reading(t, [() => new Response(null, { status: 404 })], 'unavailable')).calls.length, 1);
  assert.deepEqual((await reading(t, [() => bootstrap({ reason: 'unsupported' })], 'closed')).states, ['connecting', 'unavailable', 'closed']);
  const ping = 'event: ping\ndata: {"data":{"reason":"unsupported"}}\n\n';
  const caps = frame('c', 'status', { streamId: 'v', sequence: 1, data: { state: 'capabilities', structuredDeltas: 'installed-qualified' } });
  assert.deepEqual((await reading(t, [bootstrap, () => stream(ready + ping + ping + caps)], 'offline')).states,
    ['connecting', 'live', 'unavailable', 'live', 'offline'], 'a source can begin later');
});

test('a closed selection ignores a late answer and never opens the stream', async () => {
  const response = Promise.withResolvers<Response>();
  let calls = 0;
  const fail = () => { throw new Error('closed'); };
  const stop = connectChat(() => { calls++; return response.promise; }, 's', 'private', { state() {}, apply: fail, start: fail });
  stop();
  response.resolve(bootstrap());
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
});

test('Claude readings and receipts use a separate sequence and preserve the chat cursor', async t => {
  const heard: unknown[] = [];
  const readingFrame = { streamId: 'view:claude', sequence: 1, data: {
    availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [], change: { ready: false, reason: 'not-controller' },
  } };
  const result = { streamId: 'view:claude-result', sequence: 2,
    data: { orderId: '7:00000000-0000-4000-8000-000000000001', disposition: 'refused', reason: 'busy' } };
  const answer = await reading(t, [() => bootstrap({ claude: null, claudeReceipts: [] }), () => stream(ready +
    frame('initial', 'session_claude', readingFrame) + frame('initial', 'claude_result', result) +
    frame('initial', 'session_claude', readingFrame) + frame('forged', 'session_claude', { ...readingFrame, sequence: 3 }) +
    frame('delta', 'content_delta', { streamId: 'turn', sequence: 1, data: { delta: 'ordinary' } }))], 'offline', {
    claude: { bootstrap: value => heard.push(value), reading: value => heard.push(value), result: value => heard.push(value) },
  });
  assert.deepEqual(answer.calls.map(call => call.headers.get('x-remote-claude')), ['1', '1']);
  assert.deepEqual(heard, [{ claude: null, claudeReceipts: [] }, readingFrame, result]);
  assert.equal(answer.events.length, 1);
  assert.equal(answer.cursor, 'delta');
});

test('should replay the current Claude reading after a stream cut and accept an explicit stale state', async t => {
  const heard: unknown[] = [];
  const data = { availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
    current: { model: null, level: null }, choices: [], change: { ready: true, reason: null } };
  const current = { streamId: 'view:claude', sequence: 1, data };
  const stale = { ...current, sequence: 2, data: { ...data, change: { ready: false, reason: 'stale' } } };
  const first = frame('initial', 'session_claude', current);
  const second = frame('initial', 'session_claude', stale);
  const { calls } = await reading(t, [bootstrap, () => stream(ready + first),
    () => stream(ready + first + second), () => stream(ready + first + second)], 'closed', {
    claude: { bootstrap() {}, reading: value => heard.push(value), result() {} },
  });
  // The last stream repeats the newest reading, never the one it replaced.
  assert.deepEqual(heard, [current, current, stale, stale]);
  assert.deepEqual(calls.map(({ path }) => path), ['bootstrap', 'stream', 'stream', 'stream', 'stream']);
});
