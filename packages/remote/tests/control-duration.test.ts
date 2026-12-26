import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, minute, settle } from './fixtures/broker/controlled-pages.ts';
import { b64, terminal } from './fixtures/broker/scenario.ts';

// How long control lasts: the grant follows the site session, each lease
// its own idle, grace and two-hour bounds (sections 5.4 and 8.1).

test('control outlives any proof age while the owner keeps typing', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  for (let i = 1; i <= 8; i++) {
    h.clock.advance(14 * minute);
    await owner.type(1);
    assert.equal(h.typed(node), i, `input ${i} reaches the workstation`);
  }
  assert.equal(owner.state().state, 'granted');
  assert.equal(owner.grant(), true);
  assert.equal(h.releases(node), 0);
  assert.equal(h.proofReads.count, 0, 'no step-up proof is consulted for routine control');
});

test('15 minutes without input release control, whatever else the session does', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  const credit = (seen: number) => owner.send({ t: 'credit', ch: 2, receivedThroughSeq: seen, receivedThroughBytes: 6 * seen,
    sendLimitSeq: seen + 8, sendLimitBytes: 6 * seen + 131_072 });
  credit(0);
  for (let i = 1; i <= 14; i++) {
    h.clock.advance(minute);
    node.receive({ t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation,
      firstSeq: i, lastSeq: i, seg: 0, segLast: true, dataB64: b64('output') });
    credit(i);
    // The emulator answers queries of the running program by itself.
    await owner.type(1, 'terminal-reply', '\x1b[1;1R');
    owner.send({ t: 'term.resize', ch: 2, sid: terminal.sid, cols: 80 + i, rows: 24 });
    h.broker.sweep();
  }
  assert.equal(owner.socket.all('term.out').length, 14);
  assert.equal(h.typed(node), 14, 'the replies are delivered');
  h.clock.advance(minute - 1);
  assert.equal(owner.state().state, 'granted');
  h.clock.advance(1);
  assert.equal(owner.state().state, 'idle-released');
  assert.equal(h.releases(node), 1);

  await owner.type(1);
  assert.equal(owner.socket.last('term.in.ack').reason, 'stale-epoch');
  assert.equal(h.typed(node), 14, 'the ended lease writes nothing');
});

test('control is taken back in one tap after an idle release, without a passkey', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  h.clock.advance(15 * minute);
  assert.equal(owner.state().state, 'idle-released');
  assert.equal(owner.grant(), true, 'the page knows it needs no popup');
  h.clock.advance(60 * minute);
  await owner.take();
  h.granted(node, 2);
  assert.equal(owner.state().state, 'granted');
  await owner.type(1);
  assert.equal(owner.socket.last('term.in.ack').reason, 'stale-epoch');
  assert.equal(h.typed(node), 0);
  await owner.type(2);
  assert.equal(h.typed(node), 1);
  assert.equal(h.proofReads.count, 0);
});

test('control ends with the site session, on the workstation too', async () => {
  const h = controlledPages({ sessionMs: 40 * minute });
  const { node, owner, deadline } = await h.inControl();
  assert.ok(deadline < h.session.expiresAt, 'the workstation ends the lease before the session');
  assert.ok(deadline >= h.session.expiresAt - 2_000);
  for (let i = 1; i <= 3; i++) { h.clock.advance(12 * minute); await owner.type(1); }
  assert.equal(h.typed(node), 3);
  h.clock.advance(4 * minute);
  assert.equal(owner.socket.closed, 'session-ended');
  assert.equal(h.releases(node), 1);
  await owner.type(1);
  assert.equal(h.typed(node), 3);
});

test('one lease stops after two hours of typing and is taken back in one tap', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  for (let i = 1; i <= 11; i++) { h.clock.advance(10 * minute); await owner.type(1); }
  h.clock.advance(10 * minute);
  assert.equal(owner.state().state, 'lease-expired');
  await owner.take();
  h.granted(node, 2);
  await owner.type(2);
  assert.equal(h.typed(node), 12);
  assert.equal(h.proofReads.count, 0);
});

test('two pages: one controller, and each page takes control on its own sign-in session', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  const other = h.page();
  other.open(node);
  h.clock.advance(10 * minute);
  await other.take();
  assert.equal(other.state().state, 'refused-held');
  assert.equal(other.grant(), false);

  h.clock.advance(5 * minute);
  assert.equal(owner.state().state, 'idle-released');
  await other.take();
  h.granted(node, 2);
  assert.equal(other.state().state, 'granted');
  await owner.take();
  assert.equal(owner.state().state, 'refused-held');
  await owner.type(1);
  assert.equal(h.typed(node), 0);
});

test('a workstation link that returns within 30 seconds keeps control, a later one does not', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  h.clock.advance(10 * minute);
  await owner.type(1);
  node.drop();
  h.clock.advance(29_000);
  await owner.type(1);
  assert.equal(owner.socket.last('term.in.ack').reason, 'not-controller', 'no input during the break');
  const back = h.workstation();
  const { ch } = back.socket.last('term.open');
  back.opened(ch, 1);
  back.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  back.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 1, evicted: false });
  owner.send({ t: 'term.in', ch: 2, ...terminal, epoch: 1, inSeq: 2, ackThrough: 0, origin: 'user', dataB64: b64('b') });
  await settle();
  assert.equal(h.typed(back), 1, 'the same lease types again');

  back.drop();
  h.clock.advance(30_000);
  assert.equal(owner.state().state, 'lost-link');
  const late = h.workstation();
  late.opened(late.socket.last('term.open').ch);
  await owner.type(1);
  assert.equal(h.typed(late), 0);
  await owner.take();
  h.granted(late, 2);
  assert.equal(owner.state().state, 'granted');
  assert.equal(h.proofReads.count, 0);
});

test('a workstation link that returns in time does not restart the 15 minutes', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  h.clock.advance(minute);
  await owner.type(1);
  h.clock.advance(14 * minute);
  node.drop();
  h.clock.advance(20_000);
  const back = h.workstation();
  const { ch } = back.socket.last('term.open');
  back.opened(ch, 1);
  back.receive({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  back.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 1, evicted: false });
  h.clock.advance(40_000 - 1);
  assert.equal(owner.state().state, 'granted', 'the link came back within its grace');
  h.clock.advance(1);
  assert.equal(owner.state().state, 'idle-released');
  assert.equal(h.releases(back), 1);
});

test('a late answer from the workstation does not move the end of the lease', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);
  await owner.take();
  h.clock.advance(20_000);
  const deadline = h.granted(node, 1);
  while (deadline - h.clock.now() > 10 * minute) { h.clock.advance(10 * minute); await owner.type(1); }
  h.clock.advance(deadline - h.clock.now() - 1);
  assert.equal(owner.state().state, 'granted');
  h.clock.advance(1);
  assert.equal(owner.state().state, 'lease-expired', 'both sides end the lease at the forwarded deadline');
});

// Owner exception RX-MON-B1: the grant belongs to one live connection; a
// reconnected page re-acquires silently from its sign-in before typing.
test('a page that reconnects shows the terminal and takes control again before typing', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  owner.drop();
  h.clock.advance(10_000);
  const back = h.page(owner.id);
  assert.equal(back.id, owner.id);
  assert.equal(back.grant(), false, 'no grant survives the old socket');
  assert.equal(back.socket.last('conn.state').controlFromSiteSession, true, 'the sign-in policy is projected again');
  back.send({ t: 'resume', ch: 2, nodeId: 'node', ...terminal, epoch: 1, lastAckedInSeq: 0, afterSeq: null, receivedSegBytes: 0 });
  const { ch } = node.socket.last('term.open');
  node.opened(ch, 1);
  node.receive({ t: 'term.in.synced', ch, sid: terminal.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false });
  await back.type(1);
  assert.equal(h.typed(node), 0, 'typing before re-acquiring writes nothing');
  await back.take();
  h.granted(node, 2);
  assert.equal(back.state().state, 'granted');
  await back.type(2);
  assert.equal(h.typed(node), 1);
  assert.equal(h.proofReads.count, 0);
});

test('control is taken again from the same sign-in, legacy challenge id ignored', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  owner.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 1 });
  // A stale acquireChallengeId from an older page proves nothing and is
  // ignored: the explicit acquire proceeds on the verified session alone.
  owner.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'acquire', acquireChallengeId: 'legacy-spent-challenge' });
  await settle();
  h.granted(node, 2);
  assert.equal(owner.state().state, 'granted');

  const other = h.page();
  other.open(node);
  await other.take();
  assert.equal(other.state().state, 'refused-held', 'one controller at a time');
  assert.equal(other.grant(), false);
  owner.send({ t: 'term.ctl', ch: 2, ...terminal, action: 'release', epoch: 2 });
  await other.take();
  h.granted(node, 3);
  assert.equal(other.state().state, 'granted');
  assert.equal(h.proofReads.count, 0, 'no proof is replayed or consumed');
});

test('a session that ends while the acquire is being recorded gives no control', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);
  const recording = h.hold('term-ctl-intent');
  await owner.take();
  h.clock.advance(h.session.expiresAt - h.clock.now() + 1);
  await recording.go();
  assert.equal(owner.socket.closed, 'session-ended');
  assert.equal(node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, 0);
  assert.equal(h.proofReads.count, 0);
});

test('a kill, a stopped share and a logout still end the grant at once', async () => {
  for (const [name, end] of [
    ['kill', (h: ReturnType<typeof controlledPages>) => h.broker.killAll()],
    ['share', (h: ReturnType<typeof controlledPages>) => h.broker.revokeShare(terminal.sid)],
    ['logout', (h: ReturnType<typeof controlledPages>) => h.broker.logout(h.session.siteSessionId, h.session.expiresAt)],
  ] as const) {
    const h = controlledPages();
    const { node, owner } = await h.inControl();
    h.clock.advance(10 * minute);
    end(h);
    assert.equal(h.releases(node), 1, name);
    await owner.type(1);
    assert.equal(h.typed(node), 0, name);
    const again = name === 'logout' ? h.page(undefined, { ...h.session, siteSessionId: 'new-sign-in' }) : h.page();
    assert.equal(again.grant(), false, name);
  }
});
