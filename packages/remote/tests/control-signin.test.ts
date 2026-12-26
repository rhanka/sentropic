import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BrowserFrame } from '../src/broker/protocol.ts';
import { controlledPages, minute, second, settle } from './fixtures/broker/controlled-pages.ts';
import { Socket, terminal } from './fixtures/broker/scenario.ts';

// Contract B acceptance (CONTRACT-B.md §7), broker side: routine control
// (send, stop the turn, answer a card) follows the server-verified passkey
// sign-in session alone — no popup, no proof, no JTI consumed — while
// recovery after a stop/quarantine still asks the passkey.

test('after sign-in, the first acquire is forwarded with no popup and no proof', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);

  // The policy is projected before any acquire: the page can know it must
  // not open the routine step-up popup, while no grant exists yet.
  const atConnect = owner.socket.last('conn.state');
  assert.equal(atConnect.controlFromSiteSession, true);
  assert.equal(atConnect.controlGrant, false);

  await owner.take();
  assert.equal(owner.socket.all('term.ctl.state').length, 0, 'no refused-step-up-required precedes the forward');
  assert.equal(node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, 1);
  assert.equal(h.proofReads.count, 0, 'no step-up proof is consulted');

  const deadline = h.granted(node, 1);
  assert.ok(Number.isFinite(deadline));
  assert.equal(owner.state().state, 'granted');
  const granted = owner.socket.last('conn.state');
  assert.equal(granted.controlGrant, true);
  assert.equal(granted.controlFromSiteSession, true);
  assert.equal(granted.grantExpiresAtMs, h.session.expiresAt, 'the grant ends with the site session');

  await owner.type(1);
  assert.equal(h.typed(node), 1, 'sending works on the grant alone');
});

test('the grant expires at the earlier of the site session and the v1 deadline', async () => {
  const probe = controlledPages();
  const v1 = probe.clock.now() + 5 * minute;
  const h = controlledPages({ sessionMs: 8 * 60 * minute, v1ExpiresAtMs: v1 });
  assert.ok(h.session.expiresAt > v1);
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);
  await owner.take();
  h.granted(node, 1);
  assert.equal(owner.socket.last('conn.state').grantExpiresAtMs, v1, 'the v1 deadline wins when earlier');
});

test('the write-ahead control intent identifies the site login that authorized it', async () => {
  const h = controlledPages();
  const { owner } = await h.inControl();
  const intent = h.receipts.find(({ event }) => event === 'term-ctl-intent');
  assert.ok(intent?.opId);
  assert.equal(intent.connectionId, owner.id);
  assert.equal(intent.jti, h.session.loginJti);
});

test('concurrent acquires on two terminals share the connection grant', async () => {
  const h = controlledPages();
  const owner = h.page();
  const node = h.workstation();
  owner.open(node);
  owner.open(node, second, 3);
  const firstIntent = h.hold('term-ctl-intent');
  const firstAcquire = owner.take();
  owner.send({ t: 'term.ctl', ch: 3, ...second, action: 'acquire' });
  await firstAcquire;
  await firstIntent.go();
  const acquires = node.socket.all('term.ctl').filter(({ action }) => action === 'acquire');
  assert.deepEqual(acquires.map(({ sid }) => sid).sort(), [terminal.sid, second.sid].sort());
  for (const { ch, sid } of acquires) {
    const identity = sid === second.sid ? second : terminal;
    node.receive({ t: 'term.ctl.state', ch, ...identity, state: 'granted', epoch: 1 });
  }
  assert.deepEqual(owner.socket.all('term.ctl.state').map(({ state }) => state), ['granted', 'granted']);
});

test('a session the server did not verify as a passkey sign-in is refused, with no challenge', async () => {
  const h = controlledPages();
  const stranger = h.page(undefined, { ...h.session, passkeyVerified: false });
  const node = h.workstation();
  stranger.open(node);
  assert.equal(stranger.socket.last('conn.state').controlFromSiteSession, false);
  await stranger.take();
  const refusal = stranger.state();
  assert.deepEqual([refusal.state, refusal.reason], ['refused-step-up-required', 'step-up-required']);
  assert.equal(refusal.acquireChallengeId, undefined, 'no challenge is minted');
  assert.equal(refusal.startTicket, undefined);
  assert.equal(node.socket.all('term.ctl').length, 0, 'nothing is forwarded');
  assert.equal(h.proofReads.count, 0);
});

test('after sign-out the connection is ended and nothing more is forwarded', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  const before = node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length;
  h.broker.logout(h.session.siteSessionId, h.session.expiresAt);
  assert.equal(owner.socket.closed, 'session-ended');
  await owner.take();
  await settle();
  assert.equal(node.socket.all('term.ctl').filter(({ action }) => action === 'acquire').length, before);
  await owner.type(1);
  assert.equal(h.typed(node), 0);
});

test('logout refuses an already authorized upgrade even with no browser registered yet', () => {
  const h = controlledPages();
  h.broker.logout(h.session.siteSessionId, h.session.expiresAt);
  const connect = (session = h.session) => h.broker.connectBrowser(session, new Socket<BrowserFrame>());
  assert.equal(connect(), undefined);
  assert.ok(connect({ ...h.session, siteSessionId: 'another-sign-in' }));
  h.clock.advance(h.session.expiresAt - h.clock.now() - 1);
  assert.equal(connect(), undefined);
  h.clock.advance(1);
  assert.equal(connect(), undefined, 'the original upgrade has now expired');
  assert.ok(connect({ ...h.session, expiresAt: h.clock.now() + minute }), 'the logout entry has expired');
});

test('after the site session expires the connection ends and a fresh connect is refused', async () => {
  const h = controlledPages();
  const { node, owner } = await h.inControl();
  h.clock.advance(h.session.expiresAt - h.clock.now() + 1);
  assert.equal(owner.socket.closed, 'session-ended');
  assert.ok(h.releases(node) >= 1, 'the lease is released on expiry');
  const admitted = h.broker.connectBrowser(
    { ...h.session, expiresAt: h.clock.now() },
    { write: () => true, flush: () => Promise.resolve(), close: () => {} },
  );
  assert.equal(admitted, undefined, 'an expired session is never admitted');
});

test('taken back by the workstation, control is taken again on the same sign-in', async () => {
  const h = controlledPages();
  const { node, owner, ch } = await h.inControl();
  node.states(ch, 'taken-back', 1);
  assert.equal(owner.state().state, 'taken-back');
  await owner.take();
  h.granted(node, 2);
  assert.equal(owner.state().state, 'granted');
  assert.equal(h.proofReads.count, 0, 'no passkey is asked again');
  await owner.type(2);
  assert.equal(h.typed(node), 1);
});

test('recovery after a stop still asks the passkey: a challenge and a ticket are issued', async () => {
  const h = controlledPages();
  await h.controlState.restrict('killed', { reason: 'owner-kill' });
  h.broker.killAll();
  const owner = h.page();
  const conn = owner.socket.last('conn.state');
  assert.equal(conn.mode, 'restricted');
  owner.send({ t: 'ctl.recover', op: 'reactivate' });
  await settle();
  const recover = owner.socket.all('ctl.recover.state').at(-1) as Extract<BrowserFrame, { t: 'ctl.recover.state' }>;
  assert.equal(recover.state, 'step-up-required', 'recovery still requires the passkey ceremony');
  assert.ok(recover.recoveryChallengeId);
  assert.match(String(recover.startTicket), /^[A-Za-z0-9_-]{22}$/u);
  assert.equal(h.broker.redeemStartTicket(recover.startTicket).ok, true, 'the recovery ticket still redeems');
  assert.equal(h.proofReads.count, 0, 'routine proof source untouched by the challenge issuance');
});
