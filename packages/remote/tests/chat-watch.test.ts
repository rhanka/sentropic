import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { SxEvent } from '#cluster-mesh/trunk';
import { attachment, b64, scenario, terminal } from './fixtures/broker/scenario.ts';

const owner = { ...attachment, siteSessionId: 'session', expiresAt: 60_000 };
const events = sxWireVectors().nodeToApp;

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
  // One watch a channel (FL5): the workstation takes a second one on an open channel as credit and refuses a
  // reset. The same terminal goes on alone until it opens again on a fresh mapping.
  const fresh = service.chatViews.open(owner, view, clock.now())!;
  assert.ok(service.startChat(owner, view, fresh.feed));
  assert.equal(node.socket.all('x-sx-watch').length, 1);
  assert.equal(fresh.feed.reason, 'unsupported');
  send(events[2], 4);
  assert.equal(node.socket.closed, undefined);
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
