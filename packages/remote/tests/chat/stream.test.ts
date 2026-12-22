import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sxWireVectors } from '#cluster-mesh/trunk';
import { CursorSeal } from '../../src/chat/cursor.ts';
import { ChatFeed } from '../../src/chat/feed.ts';
import { VolatileJournal } from '../../src/chat/journal.ts';
import { chatStream } from '../../src/server/chat-stream.ts';
import { webToNodeStream } from '../../src/server/stream-bridge.ts';

function fixture() {
  const feed = new ChatFeed('session', new VolatileJournal(new CursorSeal(), 'v'));
  const cursor = feed.store.head.cursor;
  const abort = new AbortController();
  const request = new Request('https://remote.invalid', { signal: abort.signal });
  let timer: (() => void) | undefined;
  const clock = { now: () => 0, schedule(delay: number, fn: () => void) {
    assert.equal(delay, 25_000);
    timer = fn;
    return () => { timer = undefined; };
  } };
  const reader = { feed, request, authorized: () => true, approvals: true, cursor };
  const open = (options: { cursor?: string; request?: Request } = {}) =>
    chatStream({ ...reader, ...options, authorized: () => reader.authorized() }, clock);
  return { feed, reader, open, abort, timer: () => timer };
}
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const next = async (reader: ReadableStreamDefaultReader<Uint8Array>) => decode((await reader.read()).value!);
const { nodeToApp } = sxWireVectors();

test('reconnect before and after a tool, keep reading after done and dispose on abort', async () => {
  const f = fixture();
  for (const source of nodeToApp) f.feed.receive(source, 0);
  for (const row of f.feed.store.entries(0)) {
    const response = f.open();
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.match(response.headers.get('cache-control')!, /no-store/);
    const stream = response.body!.getReader();
    const frame = await next(stream);
    assert.ok(frame.startsWith('event: ' + row.event.eventType + '\nid: ' + row.cursor + '\n'));
    f.reader.cursor = row.cursor;
    await stream.cancel();
    assert.equal(f.timer(), undefined);
  }
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /event: stream_ready/);
  const ping = next(stream);
  f.timer()!();
  assert.match(await ping, /event: ping/);
  const pending = stream.read();
  f.abort.abort();
  assert.equal((await pending).done, true);
  assert.equal(f.timer(), undefined);
});

test('structured credit waits for a pull and rechecks authority before each frame', async () => {
  const f = fixture();
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /stream_ready/);
  let drained = false;
  const credit = f.feed.accept(nodeToApp[0], 0)!.then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  assert.match(await next(stream), /capabilities/);
  assert.equal(drained, false);
  const tail = stream.read();
  await credit;
  f.reader.authorized = () => false;
  f.feed.receive(nodeToApp[1], 0);
  assert.equal((await tail).done, true);
  assert.equal(f.timer(), undefined);
});

test('a reader older than the replay window receives a single resync and no history', async () => {
  const f = fixture();
  for (let i = 1; i <= 514; i++) {
    f.feed.receive({ ...nodeToApp[2], cliSeq: i, payload: { ...nodeToApp[2].payload, sequence: i } }, 0);
  }
  assert.equal(f.feed.store.entries(0).length, 512);
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /"resync":true/);
  assert.equal((await stream.read()).done, true);
});

test('the byte-counted bridge carries 320 Unicode frames and then a live event', async () => {
  const f = fixture();
  for (let i = 1; i <= 320; i++) {
    f.feed.receive({ ...nodeToApp[3], cliSeq: i, payload: { ...nodeToApp[3].payload, sequence: i } }, 0);
  }
  const node = webToNodeStream(f.open().body!, 31);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  for await (const chunk of node) {
    for (const byte of chunk) text += decoder.decode(Uint8Array.of(byte), { stream: true });
    if (text.includes('event: stream_ready')) {
      f.feed.receive({ ...nodeToApp[6], cliSeq: 321, payload: { ...nodeToApp[6].payload, sequence: 321 } }, 0);
    }
    if (text.includes('event: done')) break;
  }
  assert.equal(text.match(/🌐/gu)?.length, 320);
  assert.equal(text.match(/event: content_delta/g)?.length, 320);
  assert.equal(text.match(/event: stream_ready/g)?.length, 1);
});

test('a mixed-version discovery timeout reaches an idle reader before its first timer', async () => {
  const f = fixture();
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /"reason":"connecting"/);
  const timedOut = next(stream);
  f.feed.unavailable('unsupported');
  assert.match(await timedOut, /event: ping[\s\S]*"reason":"unsupported"/);
  f.feed.receive(nodeToApp[0], 0);
  assert.match(await next(stream), /capabilities/);
  await stream.cancel();
  assert.equal(f.timer(), undefined);
});

test('a missing applied cursor cannot skip events that arrived after bootstrap', async () => {
  const f = fixture();
  f.feed.receive(nodeToApp[0], 0);
  for (const cursor of [undefined, '']) {
    const response = f.open({ cursor });
    assert.equal(response.status, 409);
    assert.equal(response.body, null);
  }
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /capabilities/);
  await stream.cancel();
});

test('an authorized reconnect can resume before the previous request abort arrives', async () => {
  const f = fixture();
  const first = f.open().body!.getReader();
  assert.match(await next(first), /event: stream_ready/);
  const pending = first.read();
  const response = f.open({ request: new Request('https://remote.invalid') });
  assert.equal(response.status, 200);
  assert.equal((await pending).done, true);
  assert.equal(f.timer(), undefined);
  const second = response.body!.getReader();
  assert.match(await next(second), /event: stream_ready/);
  f.abort.abort();
  const replay = next(second);
  f.feed.receive(nodeToApp[0], 0);
  assert.match(await replay, /capabilities/);
  await second.cancel();
  assert.equal(f.timer(), undefined);
});

test('a foreign cursor receives resync without evicting the current reader', async () => {
  const f = fixture();
  const stream = f.open().body!.getReader();
  assert.match(await next(stream), /event: stream_ready/);
  const stale = f.open({ cursor: fixture().reader.cursor }).body!.getReader();
  assert.match(await next(stale), /"resync":true/);
  assert.equal((await stale.read()).done, true);
  const live = next(stream);
  f.feed.receive(nodeToApp[0], 0);
  assert.match(await live, /capabilities/);
  await stream.cancel();
});
