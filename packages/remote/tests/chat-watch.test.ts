import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Hono } from 'hono';
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { SxEvent } from '#cluster-mesh/trunk';
import { chatStream } from '../src/server/chat-stream.ts';
import { mountChatRoutes } from '../src/server/chat-routes.ts';
import { attachment, b64, origin, scenario, terminal } from './fixtures/broker/scenario.ts';

const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
const events = sxWireVectors().nodeToApp;
const inspection = { availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
  current: { model: null, level: null }, choices: [] } as const;

async function reader(t: TestContext) {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  node.catalogue();
  tab.open(9);
  const ch = node.socket.last('term.open').ch;
  node.opened(ch);
  const ref = tab.socket.last('term.opened').chatViewRef;
  const view = s.service.resolveChatView(owner, ref)!;
  const states: string[] = [];
  const sink = {
    onEvent(event: SxEvent) { states.push(event.kind); },
    onUnavailable() { states.push('unavailable'); },
    onClose(reason: string) { states.push(reason); },
  };
  function send(source: SxEvent, cliSeq = source.cliSeq) {
    const event = { ...source, sid: terminal.sid, ch, cliSeq, s: cliSeq + 3 };
    const bytes = trunkRecordJcsBytes(event).length;
    node.receive(event, bytes);
    return bytes;
  }
  return { ...s, node, tab, view, states, sink, send, ch, watch: s.service.watchChat };
}

test('a silent peer leaves the terminal usable and a late snapshot upgrades the same watch', async t => {
  const { node, tab, view, sink, watch, states, clock, send, ch } = await reader(t);
  assert.equal(node.socket.all('x-sx-watch').length, 0);
  assert.equal(watch({ ...view }, sink), false);
  assert.equal(watch(view, sink), true);
  assert.equal(watch(view, sink), false);
  assert.deepEqual(node.socket.last('x-sx-watch'), {
    t: 'x-sx-watch', ch, sid: terminal.sid, producer: null, afterCliSeq: 0,
    receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 131072,
  });
  clock.advance(2000);
  assert.deepEqual(states, ['unavailable']);
  const bytes = send(events[0]);
  assert.deepEqual(states, ['unavailable', 'status']);
  assert.equal(node.socket.last('x-sx-watch').receivedThroughBytes, bytes);
  assert.equal(node.socket.all('x-sx-claude').length, 0);
  tab.send({ t: 'term.close', ch: 9, sid: terminal.sid });
  send(events[1]);
  assert.deepEqual(states, ['unavailable', 'status', 'closed']);
  assert.equal(watch(view, sink), false);
  assert.equal(node.socket.closed, undefined);
});

test('a slow reader cannot stall PTY traffic and close cancels deferred grants', async t => {
  const { node, tab, view, sink, watch, send, ch, states } = await reader(t);
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  watch(view, { ...sink, onEvent: () => stalled });
  for (let i = 1; i <= 8; i++) send(i === 1 ? events[0] : events[3], i);
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  tab.credit(9);
  for (let i = 1; i <= 8; i++) {
    node.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq: i, lastSeq: i, seg: 0, segLast: true, dataB64: b64('x') });
  }
  assert.equal(tab.socket.all('term.out').length, 8);
  node.drop();
  assert.deepEqual(states, ['parked']);
  release();
  await stalled;
  assert.equal(node.socket.all('x-sx-watch').length, 1);
});

test('resume retains its initial pair and only acknowledges the fully drained prefix', async t => {
  const { node, view, sink, watch, send, ch, states, clock } = await reader(t);
  const releases: (() => void)[] = [];
  const checkpoint = { producer: 'cli', afterCliSeq: 2 };
  watch(view, { ...sink, onEvent: () => new Promise<void>(resolve => releases.push(resolve)) }, checkpoint);
  checkpoint.afterCliSeq = 99;
  const bytes = send(events[2]) + send(events[3]);
  releases[1]();
  await Promise.resolve();
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  releases[0]();
  await Promise.resolve();
  assert.deepEqual(node.socket.last('x-sx-watch'), {
    t: 'x-sx-watch', ch, sid: terminal.sid, producer: 'cli', afterCliSeq: 2,
    receivedThroughSeq: 2, receivedThroughBytes: bytes, sendLimitSeq: 10, sendLimitBytes: 131072 + bytes,
  });
  clock.advance(2500);
  assert.deepEqual(states, []);
});

test('a missing watch, wrong SID, false byte count or absent initial snapshot fails closed', async t => {
  for (const fault of ['watch', 'sid', 'bytes', 'snapshot']) {
    const { node, view, sink, watch, states, ch } = await reader(t);
    if (fault !== 'watch') watch(view, sink);
    const event = { ...events[fault === 'snapshot' ? 2 : 0], ch, sid: fault === 'sid' ? 'other' : terminal.sid };
    node.receive(event, trunkRecordJcsBytes(event).length - Number(fault === 'bytes'));
    assert.equal(node.socket.closed, 'protocol-error');
    assert.deepEqual(states, fault === 'watch' ? [] : ['parked']);
  }
});

test('a stalled sink cannot exceed 128 KiB even with record slots remaining', async t => {
  const { node, view, watch, sink, send } = await reader(t);
  let delivered = 0;
  watch(view, { ...sink, onEvent: () => { delivered++; return new Promise<void>(() => {}); } });
  send(events[0]);
  const delta = { ...events[2], payload: { turnId: 'a', sequence: 2, data: { delta: '🌐'.repeat(6000) } } };
  for (let seq = 2; seq <= 7; seq++) send(delta, seq);
  assert.equal(delivered, 6);
  assert.equal(node.socket.closed, 'protocol-error');
});

test('revocation retires the watch immediately, before a timeout or further event', async t => {
  const { service, view, sink, watch, states, clock, send } = await reader(t);
  watch(view, sink);
  service.revokeShare(terminal.sid);
  assert.deepEqual(states, ['closed']);
  clock.advance(2500);
  send(events[0]);
  assert.deepEqual(states, ['closed']);
});

test('an expired HTTP owner retires the watch even if the terminal remains authorized', async t => {
  const { service, view, clock, node, send } = await reader(t);
  const session = { ...owner, expiresAt: 10 };
  const { feed } = service.chatViews.open(session, view, clock.now())!;
  assert.ok(service.startChat(session, view, feed));
  send(events[0]);
  clock.advance(10);
  assert.equal(service.resolveChatView(session, view.chatViewRef), undefined);
  send(events[1]);
  send(events[2]); // In flight after retirement.
  await Promise.resolve();
  assert.equal(feed.closed, true);
  assert.deepEqual(feed.snapshot(clock.now(), true), []);
  assert.equal(service.chatViews.get(view), undefined);
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  assert.equal(node.socket.closed, undefined);
  assert.equal(service.resolveChatView(owner, view.chatViewRef), view);
  const fresh = service.chatViews.open(owner, view, clock.now())!;
  assert.ok(service.startChat(owner, view, fresh.feed));
  assert.equal(node.socket.all('x-sx-watch').length, 2);
});

test('a deferred drain cannot renew structured credit after HTTP authorization expires', async t => {
  const { service, view, clock, node, send } = await reader(t);
  const session = { ...owner, expiresAt: 10 };
  const { feed } = service.chatViews.open(session, view, clock.now())!;
  assert.ok(service.startChat(session, view, feed));
  send(events[0]);
  clock.advance(10);
  feed.drain(1);
  await Promise.resolve();
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  assert.equal(feed.closed, true);
});

test('Claude queries once after watch credit and accepts only the queried session', async t => {
  const { service, node, tab, view, clock, send, ch } = await reader(t);
  const { feed } = service.chatViews.open(owner, view, clock.now())!;
  assert.ok(service.startChat(owner, view, feed));
  send(events[0]);
  feed.optInClaude();
  assert.deepEqual(node.socket.last('x-sx-claude'), { t: 'x-sx-claude', ch, sid: terminal.sid, kind: 'query' });
  assert.equal(node.socket.all('x-sx-claude').length, 1);
  const state = { v: 1, t: 'x-sx-claude', s: 20, ch, sid: terminal.sid, kind: 'state', value: inspection } as const;
  node.receive({ ...state, sid: 'foreign' }, trunkRecordJcsBytes({ ...state, sid: 'foreign' }).length);
  assert.equal(feed.claudeSource, undefined);
  node.receive(state, trunkRecordJcsBytes(state).length);
  assert.deepEqual(feed.claudeSource, inspection);
  tab.send({ t: 'term.close', ch: 9, sid: terminal.sid });
  node.receive(state, trunkRecordJcsBytes(state).length);
  assert.equal(feed.claudeSource, undefined);
});

for (const start of ['fresh', 'resumed', 'gap', 'quiet'] as const) {
  test(`Claude discovery waits for live capabilities on a ${start} view`, async t => {
    const { service, node, view, clock, send, ch } = await reader(t);
    const views = service.chatViews;
    const capability = (seq: number): SxEvent => ({ ...events[0], sid: view.sid, ch, cliSeq: seq,
      payload: { ...events[0].payload, turnId: 'view:cap-' + seq } } as SxEvent);
    let cursor: string | undefined;
    if (start === 'resumed') {
      const old = { ...view, chatViewRef: 'prior' };
      const { feed } = views.open(owner, old, clock.now())!;
      feed.receive(capability(1), clock.now());
      cursor = feed.store.head.cursor;
      feed.receive(capability(2), clock.now());
      views.park(old, clock.now());
    } else if (start === 'gap') cursor = 'unresumable';

    const app = new Hono();
    mountChatRoutes(app, { origin, views, now: clock.now, verifyOwnerSession: async () => owner,
      resolveChatView: service.resolveChatView, start: service.startChat, stream: stream => chatStream(stream, clock) });
    const headers = { 'X-Remote-View': view.chatViewRef, 'X-Remote-Claude': '1',
      ...(cursor ? { 'Last-Event-ID': cursor } : {}) };
    const bootstrap = () => app.request('/api/v1/chat/sessions/sid/bootstrap', { headers });
    const queries = () => node.socket.all('x-sx-claude').length;
    const stationState = (s: number) => {
      const frame = { v: 1, t: 'x-sx-claude', s, ch, sid: view.sid, kind: 'state', value: inspection } as const;
      node.receive(frame, trunkRecordJcsBytes(frame).length);
    };
    const bindingAttempts: unknown[] = [];
    if (start === 'quiet') {
      const { feed } = views.open(owner, view, clock.now())!;
      assert.ok(service.startChat(owner, view, feed));
      send(capability(1));
      assert.equal(feed.reason, 'live');
      node.quiet(true);
      const query = feed.onClaudeQuery!;
      feed.onClaudeQuery = invalidate => {
        const sent = query(invalidate);
        if (!invalidate) bindingAttempts.push(sent);
        return sent;
      };
    }
    const response = await bootstrap();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).claude, null);
    const feed = views.get(view)!;
    assert.equal(feed.reason, start === 'gap' ? 'gap' : start === 'quiet' ? 'live' : 'connecting');
    // A station speaking before the current capability snapshot cannot bind the extension.
    stationState(20);
    assert.equal(feed.claudeSource, undefined);
    assert.equal(queries(), 0);
    if (start === 'quiet') {
      assert.equal((await (await bootstrap()).json()).claude, null);
      assert.deepEqual(bindingAttempts, [false, false]);
      assert.equal(queries(), 0);
      node.quiet(false);
      assert.equal(feed.closed, true, 'recovery retires the quiet mapping');
      return;
    }
    if (start === 'resumed') {
      assert.equal(node.socket.last('x-sx-watch').afterCliSeq, 1);
      send(capability(2));
      stationState(21);
      assert.equal(feed.claudeSource, undefined);
      assert.equal(feed.reason, 'connecting');
      assert.equal(queries(), 0, 'historical capabilities do not bind a resumed view');
    }
    const seq = start === 'resumed' ? 3 : start === 'gap' ? 7 : 1;
    send(capability(seq));
    assert.equal(feed.reason, 'live');
    assert.equal(queries(), 1);
    stationState(22);
    assert.deepEqual(feed.claudeSource, inspection);
    assert.equal((await (await bootstrap()).json()).claude.data.availability, 'inspect');
    send(capability(seq + 1));
    assert.equal(queries(), 1);
  });
}
