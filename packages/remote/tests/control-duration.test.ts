import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlledPages, minute, proofMs, settle } from './fixtures/broker/controlled-pages.ts';
import { b64, terminal } from './fixtures/broker/scenario.ts';

// How long control lasts, apart from how long a passkey proof may be spent
// (SPEC_EVOL_REMOTE_FASTLANE.md sections 5.4 and 8.1).

test('control outlives the passkey proof while the owner keeps typing', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  for (let i = 1; i <= 8; i++) {
    h.clock.advance(14 * minute);
    await owner.type(1);
    assert.equal(h.typed(node), i, `input ${i} reaches the workstation`);
  }
  assert.ok(112 * minute > proofMs);
  assert.equal(owner.state().state, 'granted');
  assert.equal(owner.grant(), true);
  assert.equal(h.releases(node), 0);
  assert.equal(h.spent.size, 1, 'one ceremony');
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
  assert.equal(h.spent.size, 1);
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
  assert.equal(h.spent.size, 1);
});

test('two pages: one controller, and each page confirms its own passkey', async () => {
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
  assert.equal(other.state().state, 'refused-step-up-required', 'a cookie does not carry the confirmation of another page');
  const { challenge } = other.confirm();
  await other.take(challenge);
  h.granted(node, 2);
  assert.equal(other.state().state, 'granted');
  await owner.take();
  assert.equal(owner.state().state, 'refused-held');
  await owner.type(1);
  assert.equal(h.typed(node), 0);
});
