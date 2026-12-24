import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { buildOperateAcquireTargetId, passkeyFreshAcr } from '../src/ports/remote.ts';
import { createBrokerGeneration, brokerClaimSql, brokerHeartbeatSql, brokerCleanStopSql } from '../src/server/broker-generation.ts';
import type { BrokerGenerationPool } from '../src/server/broker-generation.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { createStepUpGate, PgStepUpJtiStore } from '../src/server/step-up.ts';
import type { StepUpPool, StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';

/**
 * r3 acceptance focus: SAT-13 (fail-closed boot after an unclean stop),
 * SAT-16 (revoked-during-audit-wait), SAT-17 (interleavings end restrictive)
 * and SAT-19 (opt-out, stale incarnation, overlapping brokers) at the unit
 * level, plus the broker-generation module itself (4.3.9).
 */

const startMs = Date.parse('2026-12-07T12:00:00.000Z');
const v1ExpiresAtMs = Date.parse('2026-12-21T00:00:00.000Z');
const loginJti = '99999999-8888-4777-8666-555555555555';

/** Fake `remote.v1_control_state` row + statement-shape pool for broker-generation. */
function createGenerationPool() {
  const row = {
    broker_generation: 0,
    boot_id: null as string | null,
    killed: false,
    quarantined: false,
    recovery_required: false,
    revoked_node_fingerprints: [] as string[],
    run_state: 'clean' as 'running' | 'clean',
    state_generation: 0,
  };
  let failQueries = false;
  let heartbeatRows = 1;
  const pool: BrokerGenerationPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (failQueries) throw new Error('pg down');
      if (sql === brokerClaimSql) {
        row.broker_generation += 1;
        row.boot_id = values[0] as string;
        row.recovery_required = row.recovery_required || row.run_state === 'running';
        row.run_state = 'running';
        row.state_generation += 1;
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql === brokerHeartbeatSql) {
        if (heartbeatRows === 0 || row.broker_generation !== Number(values[0]) || row.boot_id !== values[1]) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ broker_generation: row.broker_generation }], rowCount: 1 };
      }
      if (sql === brokerCleanStopSql) {
        if (row.broker_generation === Number(values[0]) && row.boot_id === values[1] && row.run_state === 'running') {
          row.run_state = 'clean';
          return { rows: [{ broker_generation: row.broker_generation }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as BrokerGenerationPool['query'],
  };
  return {
    pool,
    row,
    setFail: (v: boolean) => { failQueries = v; },
    setHeartbeatRows: (v: number) => { heartbeatRows = v; },
  };
}

test('SAT-13/SAT-19: broker generation claim folds an unclean predecessor into recovery-required and fences itself when superseded', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createGenerationPool();
  const events: string[] = [];
  const gen1 = createBrokerGeneration({
    pool: fake.pool, clock, heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: { onSuperseded: () => events.push('superseded'), onGenerationLost: () => events.push('lost') },
  });
  const claim1 = await gen1.claim();
  assert.equal(claim1.kind, 'claimed');
  if (claim1.kind === 'claimed') {
    assert.equal(claim1.claim.recoveryRequired, false);
    assert.equal(claim1.claim.brokerGeneration, 1);
  }
  assert.equal(gen1.isConfirmed(), true);
  gen1.start();

  // A second broker booting while the first is alive (run_state 'running')
  // starts fail-closed in recovery-required — replacement is fail-closed both
  // for a crashed and for a still-alive predecessor.
  const gen2 = createBrokerGeneration({ pool: fake.pool, clock });
  const claim2 = await gen2.claim();
  assert.equal(claim2.kind, 'claimed');
  if (claim2.kind === 'claimed') assert.equal(claim2.claim.recoveryRequired, true);

  // The first broker's next heartbeat matches no row (superseded) -> self-fence.
  clock.advance(2_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ['superseded']);
  assert.equal(gen1.isConfirmed(), false);

  // A broker that cannot confirm its generation for 6 s fires onGenerationLost once.
  const gen3 = createBrokerGeneration({
    pool: fake.pool, clock, heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: { onSuperseded: () => events.push('superseded3'), onGenerationLost: () => events.push('lost3') },
  });
  await gen3.claim();
  gen3.start();
  fake.setFail(true);
  clock.advance(6_500);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events.filter((e) => e === 'lost3'), ['lost3']);
  assert.equal(gen3.isConfirmed(), false);
  fake.setFail(false);
  await gen3.close();

  // Clean stop writes the marker; the next boot is NOT recovery-required.
  // (Fresh row: the first claim saw run_state 'clean', and recovery_required
  // is still false — a clean drain leaves the next broker active.)
  const fake2 = createGenerationPool();
  const genA = createBrokerGeneration({ pool: fake2.pool, clock });
  const claimA = await genA.claim();
  assert.equal(claimA.kind, 'claimed');
  if (claimA.kind === 'claimed') assert.equal(claimA.claim.recoveryRequired, false);
  assert.equal(await genA.markCleanStop(), true);
  assert.equal(fake2.row.run_state, 'clean');
  const genB = createBrokerGeneration({ pool: fake2.pool, clock });
  const claimB = await genB.claim();
  assert.equal(claimB.kind, 'claimed');
  if (claimB.kind === 'claimed') assert.equal(claimB.claim.recoveryRequired, false);

  // SIGKILL leaves run_state 'running': the next boot IS recovery-required,
  // and the latch persists until the owner's 2FA recovery clears it.
  fake2.row.run_state = 'running';
  fake2.row.recovery_required = false;
  const genC = createBrokerGeneration({ pool: fake2.pool, clock });
  const claimC = await genC.claim();
  assert.equal(claimC.kind, 'claimed');
  if (claimC.kind === 'claimed') assert.equal(claimC.claim.recoveryRequired, true);
  assert.equal(fake2.row.recovery_required, true);

  // PostgreSQL unreachable at claim: unavailable, never confirmed, trunk stays closed.
  fake.setFail(true);
  const gen7 = createBrokerGeneration({ pool: fake.pool, clock });
  assert.equal((await gen7.claim()).kind, 'unavailable');
  assert.equal(gen7.isConfirmed(), false);
  await gen1.close();
  await gen2.close();
  await genA.close();
  await genB.close();
  await genC.close();
  await gen7.close();
});

/** Broker harness with a controllable (deferred) audit sink for SAT-16. */
function makeSat16Harness() {
  const clock = new Clock();
  clock.advance(startMs);
  const consumed = new Set<string>();
  const jtiPool: StepUpPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (sql === 'select 1') return { rows: [{ x: 1 }], rowCount: 1 };
      const jti = values[0] as string;
      if (consumed.has(jti)) return { rows: [], rowCount: 0 };
      consumed.add(jti);
      return { rows: [{ jti }], rowCount: 1 };
    }) as StepUpPool['query'],
  };
  const jtiStore = new PgStepUpJtiStore({ pool: jtiPool, now: () => clock.now() });
  const proofs = new Map<string, unknown>();
  const proofSource: StepUpProofSource = {
    readProof: async (req) => (proofs.get(req.targetId) ?? null) as never,
  };
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const auditRows: BrokerReceipt[] = [];
  let releaseIntent: (() => void) | undefined;
  let intentHeld: Promise<void> | undefined;
  const auditSink = {
    isReady: () => true,
    append: async (receipt: BrokerReceipt) => {
      auditRows.push(receipt);
      // Hold only the term.in intent commit until the test releases it; every
      // other receipt (step-up, ctl, losses) commits immediately.
      if (receipt.event === 'term-in-intent') {
        intentHeld = new Promise<void>((resolve) => { releaseIntent = resolve; });
        await intentHeld;
      }
    },
  };
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: auditSink });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate, durableAudit: true, termInBatchMs: 0, auditTimeoutMs: 60_000, v1ExpiresAtMs, controlState,
  });
  const trunkFrames: TrunkFrame[] = [];
  const trunk = broker.connectTrunk(
    { meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'e', nodeId: 'ws-1' },
    { write: (f) => { trunkFrames.push(f); return true; }, flush: () => Promise.resolve(), close: () => {} },
    () => true,
  )!;
  const frames: BrowserFrame[] = [];
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: startMs + 8 * 3_600_000,
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1', loginJti,
  };
  const conn = broker.connectBrowser(session, {
    write: (f) => { frames.push(f); return true; }, flush: () => Promise.resolve(), close: () => {},
  })!;
  trunk.receive({
    v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
    rows: [{ sid: 'sess-1', operable: true, generation: 1, incarnation: 'inc-1' }],
  }, 100);
  trunk.receive({
    v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
    partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 50);
  conn.receive({ t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const trunkCh = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  return {
    clock, broker, trunk, trunkFrames, frames, conn, proofs, controlState, auditRows,
    releaseGate: () => releaseIntent?.(),
    waitGate: () => new Promise<void>((r) => { const i = setInterval(() => { if (intentHeld) { clearInterval(i); r(); } }, 5); }),
  };
}

async function acquireGranted(h: ReturnType<typeof makeSat16Harness>) {
  h.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const chal = h.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.ok(chal && chal.t === 'term.ctl.state' && chal.acquireChallengeId);
  const targetId = buildOperateAcquireTargetId('remote-preprod', h.conn.connectionId, chal.acquireChallengeId);
  h.proofs.set(targetId, {
    jti: '11111111-2222-4333-8444-555555555551', siteSessionId: 'site-1', userId: 'owner-1',
    purpose: 'operate-acquire', targetId, binding: { kind: 'connection', value: h.conn.connectionId },
    expiresAtMs: h.clock.now() + 300_000, acr: passkeyFreshAcr, amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(h.clock.now() / 1000), meshId: 'remote-preprod', tenantId: 'sentropic',
  });
  h.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire', acquireChallengeId: chal.acquireChallengeId });
  await new Promise((r) => setTimeout(r, 20));
  const trunkCh = h.trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  h.trunk.receive({ t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1', state: 'granted', epoch: 1 });
  return trunkCh;
}

test('SAT-16: a kill landing during the audit wait forwards zero bytes and records refused/revoked-during-audit-wait', async () => {
  const h = makeSat16Harness();
  await acquireGranted(h);
  const trunkCh = h.trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  const before = h.trunkFrames.filter((f) => f.t === 'term.in').length;

  // term.in submitted; its intent commit is held by the deferred sink.
  h.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: Buffer.from('ls\n').toString('base64'),
  });
  await h.waitGate();
  // Kill while the intent is still in flight.
  await h.controlState.restrict('killed', { reason: 'owner-kill' });
  h.broker.killAll();
  h.releaseGate();
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, before, 'zero bytes forwarded');
  // The kill ended the browser socket, so the durable outcome row is the
  // record of the refusal (the UI is gone with the socket).
  const ack = h.frames.findLast((f) => f.t === 'term.in.ack' && f.inSeq === 1);
  if (ack && 'reason' in ack) assert.equal(ack.reason, 'revoked-during-audit-wait');
  const outcome = h.auditRows.findLast((r) => r.phase === 'outcome' && (r as { reason?: string }).reason === 'revoked-during-audit-wait');
  assert.ok(outcome, 'outcome row refused with revoked-during-audit-wait');
  assert.equal((outcome as { outcome?: string }).outcome, 'refused');
  await h.broker.drain();
  h.clock.advance(5_000);
});

test('SAT-19: term.closed opt-out closes the browser subscription and revokes the lease at once; stale incarnation is refused', async () => {
  const h = makeSat16Harness();
  const trunkCh = await acquireGranted(h);

  // A CLI restarted under the same sid (new incarnation) is not shared.
  h.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 2, incarnation: 'inc-2', action: 'acquire' });
  const stale = h.frames.findLast((f) => f.t === 'err');
  assert.equal(stale?.t, 'err');
  assert.equal(stale && 'code' in stale ? stale.code : undefined, 'stale-incarnation');

  // h2a remote off: term.closed { reason: 'opt-out' } on the live channel. The workstation has
  // retired that channel and its lease: the site ends both at once, and sends nothing back (FL7).
  const sent = h.trunkFrames.length;
  h.trunk.receive({ t: 'term.closed', ch: trunkCh, sid: 'sess-1', reason: 'opt-out' });
  assert.deepEqual(h.frames.filter((f) => f.t === 'term.exit').map((f) => (f as { reason?: string }).reason), ['opt-out'],
    'browser subscription closed once, with its cause');
  assert.ok(h.frames.some((f) => f.t === 'term.ctl.state' && f.state === 'released'), 'lease revoked');
  assert.deepEqual(h.trunkFrames.slice(sent).filter((f) => f.ch === trunkCh), [], 'nothing goes back to the retired channel');
  await new Promise((r) => setTimeout(r, 10)); // audit append is fire-and-forget
  assert.ok(h.auditRows.some((r) => r.event === 'share-revoked'), 'share.revoked audited');
  // The workstation follows up with a cat.delta removal: the sid is no longer
  // opted in, so a fresh term.open for it is refused (default-deny observe).
  h.trunk.receive({
    v: 1, s: 3, t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'ws-1', snapId: 's1',
    upserts: [], removes: ['sess-1'],
  }, 40);
  h.conn.receive({ t: 'term.open', ch: 3, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const refused = h.frames.findLast((f) => f.t === 'err' && f.ch === 3);
  assert.equal(refused?.t, 'err');
  assert.equal(refused && 'code' in refused ? refused.code : undefined, 'not-available');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.open' && f.ch === 3).length, 0);
  await h.broker.drain();
  h.clock.advance(5_000);
});

/** Harness holding the Nth term-ctl / resize / stop intent commit for MAJOR-4. */
function makeLateRefusalHarness(heldEvent: 'term-ctl-intent' | 'term-resize-intent' | 'term-stop-intent', holdAfterCount = 0) {
  const clock = new Clock();
  clock.advance(startMs);
  const consumed = new Set<string>();
  const jtiPool: StepUpPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (sql === 'select 1') return { rows: [{ x: 1 }], rowCount: 1 };
      const jti = values[0] as string;
      if (consumed.has(jti)) return { rows: [], rowCount: 0 };
      consumed.add(jti);
      return { rows: [{ jti }], rowCount: 1 };
    }) as StepUpPool['query'],
  };
  const jtiStore = new PgStepUpJtiStore({ pool: jtiPool, now: () => clock.now() });
  const proofs = new Map<string, unknown>();
  const proofSource: StepUpProofSource = {
    readProof: async (req) => (proofs.get(req.targetId) ?? null) as never,
  };
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const auditRows: BrokerReceipt[] = [];
  let releaseIntent: (() => void) | undefined;
  let intentHeld: Promise<void> | undefined;
  const auditSink = {
    isReady: () => true,
    append: async (receipt: BrokerReceipt) => {
      auditRows.push(receipt);
      if (receipt.event === heldEvent) {
        const seen = auditRows.filter((r) => r.event === heldEvent && r.phase === 'intent').length;
        if (seen > holdAfterCount) {
          intentHeld = new Promise<void>((resolve) => { releaseIntent = resolve; });
          await intentHeld;
        }
      }
    },
  };
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: auditSink });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate, durableAudit: true, termInBatchMs: 0, auditTimeoutMs: 60_000, v1ExpiresAtMs, controlState,
  });
  const trunkFrames: TrunkFrame[] = [];
  const trunk = broker.connectTrunk(
    { meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1', enrolmentRef: 'e', nodeId: 'ws-1' },
    { write: (f) => { trunkFrames.push(f); return true; }, flush: () => Promise.resolve(), close: () => {} },
    () => true,
  )!;
  const frames: BrowserFrame[] = [];
  const session: BrowserSession = {
    siteSessionId: 'site-1', expiresAt: startMs + 8 * 3_600_000,
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1', loginJti,
  };
  const conn = broker.connectBrowser(session, {
    write: (f) => { frames.push(f); return true; }, flush: () => Promise.resolve(), close: () => {},
  })!;
  trunk.receive({
    v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
    rows: [{ sid: 'sess-1', operable: true, generation: 1, incarnation: 'inc-1' }],
  }, 100);
  trunk.receive({
    v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
    partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 50);
  conn.receive({ t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const trunkCh = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none',
    size: { cols: 80, rows: 24 },
  });
  return {
    clock, broker, trunk, trunkFrames, frames, conn, proofs, controlState, auditRows,
    releaseGate: () => releaseIntent?.(),
    waitGate: () => new Promise<void>((r) => { const i = setInterval(() => { if (intentHeld) { clearInterval(i); r(); } }, 5); }),
  };
}

test('MAJOR-4: a resize torn down during the audit wait records refused/revoked-during-audit-wait', async () => {
  const h = makeLateRefusalHarness('term-resize-intent');
  await acquireGranted(h as unknown as ReturnType<typeof makeSat16Harness>);
  const before = h.trunkFrames.filter((f) => f.t === 'term.resize').length;
  h.conn.receive({ t: 'term.resize', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', cols: 120, rows: 40 });
  await h.waitGate();
  h.broker.killAll();
  h.controlState.restrict('killed', { reason: 'owner-kill' });
  h.releaseGate();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.resize').length, before, 'zero bytes forwarded');
  const intent = h.auditRows.findLast((r) => r.event === 'term-resize-intent' && r.phase === 'intent');
  assert.ok(intent?.opId, 'the resize intent committed');
  const outcome = h.auditRows.findLast((r) => r.phase === 'outcome' && r.opId === intent!.opId);
  assert.ok(outcome, 'the resize intent has a correlated outcome');
  assert.equal(outcome!.outcome, 'refused');
  assert.equal((outcome as { reason?: string }).reason, 'revoked-during-audit-wait');
  await h.broker.drain();
  h.clock.advance(5_000);
});

test('MAJOR-4: an acquire torn down during the audit wait records refused/revoked-during-audit-wait', async () => {
  const h = makeLateRefusalHarness('term-ctl-intent', 1);
  await acquireGranted(h as unknown as ReturnType<typeof makeSat16Harness>);
  // Release and re-acquire: the second acquire holds a grant, so it goes
  // straight to the term-ctl-intent commit (the held second intent).
  const trunkCh = h.trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  h.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'release', epoch: 1 });
  h.trunk.receive({ t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1', state: 'released' });
  const before = h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length;
  h.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await h.waitGate();
  h.broker.killAll();
  h.controlState.restrict('killed', { reason: 'owner-kill' });
  h.releaseGate();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, before, 'zero bytes forwarded');
  const intent = h.auditRows.findLast((r) => r.event === 'term-ctl-intent' && r.phase === 'intent');
  assert.ok(intent?.opId, 'the ctl intent committed');
  const outcome = h.auditRows.findLast((r) => r.event === 'term-ctl-outcome' && r.phase === 'outcome' && r.opId === intent!.opId);
  assert.ok(outcome, 'the ctl intent has a correlated outcome');
  assert.equal(outcome!.outcome, 'refused');
  assert.equal((outcome as { reason?: string }).reason, 'revoked-during-audit-wait');
  await h.broker.drain();
  h.clock.advance(5_000);
});
