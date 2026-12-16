import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { buildOperateAcquireTargetId, passkeyFreshAcr } from '../src/ports/remote.ts';
import type { StepUpConsumeRequest } from '../src/ports/remote.ts';
import {
  createStepUpGate,
  createUnavailableStepUpProofSource,
  PgStepUpJtiStore,
  stepUpJtiConsumeSql,
  stepUpJtiPruneSql,
  stepUpJtiSchemaSql,
} from '../src/server/step-up.ts';
import type { StepUpPool, StepUpProof, StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';

const jtiA = '11111111-2222-4333-8444-555555555555';
const jtiB = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const loginJti = '99999999-8888-4777-8666-555555555555';

/**
 * In-memory pool emulating `remote.step_up_jti` PK uniqueness and
 * `INSERT ... ON CONFLICT (jti) DO NOTHING RETURNING jti`.
 */
function createFakePgPool(clockNow: () => number = () => Date.now()) {
  const table = new Map<string, { consumedAt: string; expiresAt: string }>();
  const queries: { sql: string; values: unknown[] }[] = [];
  let failWrites = false;
  const pool: StepUpPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values });
      if (sql === 'select 1') {
        if (failWrites) throw new Error('db down');
        return { rows: [{ '?column?': 1 }], rowCount: 1 };
      }
      if (failWrites) throw new Error('db down');
      if (sql === stepUpJtiConsumeSql) {
        const jti = values[0] as string;
        const consumedAt = values[7] as string;
        const expiresAt = values[8] as string;
        if (table.has(jti)) return { rows: [], rowCount: 0 };
        table.set(jti, { consumedAt, expiresAt });
        return { rows: [{ jti }], rowCount: 1 };
      }
      if (sql === stepUpJtiPruneSql) {
        // The restricted SECURITY DEFINER purge function: the pool only ever
        // sees the scalar call, never a table DELETE. Emulate its fixed
        // predicate (expires_at < now() - 1 hour) with the store's clock.
        const cutoff = new Date(clockNow() - 3_600_000).toISOString();
        let deleted = 0;
        for (const [jti, row] of table) {
          if (row.expiresAt <= cutoff) {
            table.delete(jti);
            deleted += 1;
          }
        }
        // A scalar select arrives as the first column of the first row.
        return { rows: [{ remote_purge_expired_stepup_jtis: deleted }], rowCount: 1 };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as StepUpPool['query'],
  };
  return { pool, table, queries, setFail: (v: boolean) => { failWrites = v; } };
}

class FakeProofSource implements StepUpProofSource {
  #proofs = new Map<string, StepUpProof>();

  put(siteSessionId: string, proof: StepUpProof): void {
    this.#proofs.set(siteSessionId, proof);
  }

  clear(siteSessionId: string): void {
    this.#proofs.delete(siteSessionId);
  }

  async readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null> {
    return this.#proofs.get(request.siteSessionId) ?? null;
  }
}

test('should declare remote.step_up_jti schema and atomic INSERT ON CONFLICT DO NOTHING RETURNING', () => {
  assert.match(stepUpJtiSchemaSql, /create table if not exists remote\.step_up_jti/i);
  assert.match(stepUpJtiSchemaSql, /jti uuid primary key/i);
  assert.match(stepUpJtiSchemaSql, /consumed_at timestamptz/i);
  assert.match(stepUpJtiSchemaSql, /expires_at timestamptz/i);
  assert.match(stepUpJtiConsumeSql, /insert into remote\.step_up_jti/i);
  assert.match(stepUpJtiConsumeSql, /on conflict \(jti\) do nothing\s+returning jti/i);
});

test('should consume a bound step-up proof once and refuse replays, mismatches, loginJti, expiry, and outages', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const pg = createFakePgPool(() => clock.now());
  const store = new PgStepUpJtiStore({ pool: pg.pool, now: () => clock.now() });
  const proofSource = new FakeProofSource();
  const gate = createStepUpGate({ proofSource, jtiStore: store, clock });
  const targetA = buildOperateAcquireTargetId('remote-preprod', 'conn_a', 'chal_1');
  const req: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti,
  };

  // 1. Missing proof -> step-up-required.
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-required' });

  // 2. Reusing initial loginJti -> rejected without consuming.
  proofSource.put('site-1', {
    jti: loginJti,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    acr: passkeyFreshAcr,
    expiresAtMs: clock.now() + 60_000,
  });
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-already-consumed' });
  assert.equal(pg.table.size, 0);

  // 3. Mismatched targetId, binding, purpose, userId, or siteSessionId -> step-up-target-mismatch.
  for (const bad of [
    { targetId: buildOperateAcquireTargetId('remote-preprod', 'conn_b', 'chal_1') },
    { binding: { kind: 'connection' as const, value: 'conn_b' } },
    { purpose: 'enrol-approve' },
    { userId: 'other-user' },
    { siteSessionId: 'other-site' },
  ]) {
    proofSource.put('site-1', {
      jti: jtiA,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'operate-acquire',
      targetId: targetA,
      binding: { kind: 'connection', value: 'conn_a' },
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: Math.floor(clock.now() / 1000),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      expiresAtMs: clock.now() + 60_000,
      ...bad,
    });
    assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-target-mismatch' });
  }
  assert.equal(pg.table.size, 0);

  // 3b. SAT-03 / MAJOR-6: any acr other than the exact wire value is refused —
  // including the bare prose nickname `passkey-fresh` — and absence of acr,
  // amr, auth_time, tenant, mesh or binding-scope is a refusal with the same
  // terminal code, never a pending poll. Nothing is consumed.
  for (const bad of [
    { acr: 'passkey-fresh' },
    { acr: 'urn:sentropic:loa:passkey-Fresh' },
    { acr: '' },
    { acr: undefined },
    { amr: undefined },
    { amr: ['user', 'mfa'] },
    { authTime: undefined },
    { tenantId: undefined },
    { meshId: undefined },
  ]) {
    proofSource.put('site-1', {
      jti: jtiA,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'operate-acquire',
      targetId: targetA,
      binding: { kind: 'connection', value: 'conn_a' },
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: Math.floor(clock.now() / 1000),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      expiresAtMs: clock.now() + 60_000,
      ...bad,
    });
    assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-target-mismatch' });
  }
  assert.equal(pg.table.size, 0);

  // 4. Expired proof -> step-up-expired.
  proofSource.put('site-1', {
    jti: jtiA,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: clock.now(),
  });
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-expired' });
  assert.equal(pg.table.size, 0);

  // 5. Valid bound proof -> ok on first consume returning binding + authorization, already-consumed on replay.
  proofSource.put('site-1', {
    jti: jtiA,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: clock.now() + 120_000,
  });
  const ok = await gate.consumeStepUpProof(req);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.jti, jtiA);
    assert.deepEqual(ok.binding, { kind: 'connection', value: 'conn_a' });
    assert.equal(ok.expiresAtMs, clock.now() + 120_000);
  }
  assert.equal(pg.table.size, 1);
  assert.deepEqual(await gate.consumeStepUpProof(req), { ok: false, reason: 'step-up-already-consumed' });

  // 6. Concurrent consume of the same jti admits at most one caller.
  const targetB = buildOperateAcquireTargetId('remote-preprod', 'conn_b', 'chal_2');
  proofSource.put('site-2', {
    jti: jtiB,
    siteSessionId: 'site-2',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetB,
    binding: { kind: 'connection', value: 'conn_b' },
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: clock.now() + 120_000,
  });
  const req2: StepUpConsumeRequest = {
    ...req,
    siteSessionId: 'site-2',
    targetId: targetB,
    binding: { kind: 'connection', value: 'conn_b' },
  };
  const [first, second] = await Promise.all([
    gate.consumeStepUpProof(req2),
    gate.consumeStepUpProof(req2),
  ]);
  assert.equal([first, second].filter((r) => r.ok).length, 1);
  assert.equal([first, second].filter((r) => !r.ok && r.reason === 'step-up-already-consumed').length, 1);

  // 7. Store outage returns step-up-store-unavailable and invalidates readiness.
  assert.equal(await store.isReady(), true);
  pg.setFail(true);
  assert.deepEqual(await gate.consumeStepUpProof(req2), { ok: false, reason: 'step-up-store-unavailable' });
  assert.equal(await store.isReady(), false);
  pg.setFail(false);
  assert.equal(await store.isReady(), true);

  // 8. Prune goes through the restricted function and removes only rows past
  // its own 1-hour retention window; recently expired rows stay readable.
  clock.advance(120_001);
  assert.equal(await store.pruneExpired(), 0);
  assert.equal(pg.table.size, 2);
  clock.advance(3_600_000);
  assert.equal(await store.pruneExpired(), 2);
  assert.equal(pg.table.size, 0);

  // 9. Unavailable proof source reports isAvailable() === false and fails closed.
  const unavailableSource = createUnavailableStepUpProofSource();
  assert.equal(unavailableSource.isAvailable?.(), false);
  const unavailable = createStepUpGate({ proofSource: unavailableSource, jtiStore: store, clock });
  assert.equal(unavailable.isAvailable?.(), false);
  assert.deepEqual(await unavailable.consumeStepUpProof(req), { ok: false, reason: 'step-up-required' });
});

test('should bind step-up strictly to connectionId and isolate concurrent sockets sharing the same cookie (S1 / SAT-02)', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const pg = createFakePgPool(() => clock.now());
  const store = new PgStepUpJtiStore({ pool: pg.pool, now: () => clock.now() });
  const proofSource = new FakeProofSource();
  const gate = createStepUpGate({ proofSource, jtiStore: store, clock });
  const auditRows: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: {
      isReady: () => true,
      append: async (receipt) => { auditRows.push(receipt); },
    },
  });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate: gate,
    durableAudit: true,
    termInBatchMs: 0,
    // BLOCKER-2: the claimed identity every broker intent/outcome must carry.
    brokerIdentity: () => ({ brokerGeneration: 7, bootId: 'boot-live-1' }),
  });

  const trunkFrames: TrunkFrame[] = [];
  const trunkSocket: BrokerSocket<TrunkFrame> = {
    write: (frame) => { trunkFrames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const attachment = {
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
    enrolmentRef: 'remote-pinned-node', nodeId: 'ws-1',
  };
  const trunk = broker.connectTrunk(attachment, trunkSocket, () => true)!;

  const session: BrowserSession = {
    siteSessionId: 'site-1',
    expiresAt: clock.now() + 3_600_000,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-1',
    loginJti,
  };

  const framesA: BrowserFrame[] = [];
  const socketA: BrokerSocket<BrowserFrame> = {
    write: (frame) => { framesA.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  const browserA = broker.connectBrowser(session, socketA)!;
  assert.match(browserA.connectionId, /^conn_[A-Za-z0-9_-]{22}$/);

  const framesB: BrowserFrame[] = [];
  const socketB: BrokerSocket<BrowserFrame> = {
    write: (frame) => { framesB.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: () => {},
  };
  // Connection B carries the EXACT SAME siteSessionId cookie (stolen-cookie scenario).
  const browserB = broker.connectBrowser(session, socketB)!;
  assert.notEqual(browserA.connectionId, browserB.connectionId);

  // Publish one operable session and open it on both connections.
  trunk.receive({
    v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
    rows: [{
      sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude',
      workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-05T19:00:00.000Z', operable: true, generation: 1, incarnation: 'inc-1',
    }],
  }, 260);
  trunk.receive({
    v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
    partCount: 1, totalRows: 1, truncatedRows: 0,
  }, 140);

  browserA.receive({
    t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  const trunkChA = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkChA, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '',
    controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });

  browserB.receive({
    t: 'term.open', ch: 2, sid: 'sess-1', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  const trunkChB = trunkFrames.findLast((f) => f.t === 'term.open')!.ch;
  trunk.receive({
    t: 'term.opened', ch: trunkChB, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    status: 'running', latestSeq: 0, gap: false, modePrefix: '',
    controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
  });

  const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 15));

  // 1. First acquire on A without challenge mints connectionId_A-bound acquireChallengeId + stepUpTargetId.
  browserA.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  const chalFrame = framesA.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(chalFrame?.t, 'term.ctl.state');
  assert.equal(chalFrame.state, 'refused-step-up-required');
  assert.equal(chalFrame.reason, 'step-up-required');
  assert.ok(chalFrame.acquireChallengeId);
  // r3 §2.4: no `stepUpTargetId` on the wire; the challenge carries the
  // single-use `startTicket`, and the targetId is derived server-side only.
  assert.equal(chalFrame.stepUpTargetId, undefined);
  assert.match(String(chalFrame.startTicket), /^[A-Za-z0-9_-]{22}$/u);
  const targetA2 = buildOperateAcquireTargetId('remote-preprod', browserA.connectionId, chalFrame.acquireChallengeId!);
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl').length, 0);

  // 2. Owner completes step-up for connectionId_A and retries with acquireChallengeId.
  proofSource.put('site-1', {
    jti: jtiA,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA2,
    binding: { kind: 'connection', value: browserA.connectionId },
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: clock.now() + 300_000,
    authorizationExpiresAtMs: session.expiresAt,
  });
  browserA.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chalFrame.acquireChallengeId,
  });
  await flushAsync();
  const forwardedCtl = trunkFrames.findLast((f) => f.t === 'term.ctl' && f.action === 'acquire');
  assert.ok(forwardedCtl);
  // acquireChallengeId must be stripped on the trunk hop!
  assert.equal('acquireChallengeId' in forwardedCtl, false);
  // §4.3.2 / §7 item 8: the forwarded acquire carries the per-lease deadline.
  assert.equal(typeof forwardedCtl.leaseExpiresAtMs, 'number');
  trunk.receive({
    t: 'term.ctl.state', ch: trunkChA, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 1,
  });

  // 3. Release on A and re-acquire on SAME connection A: ZERO second step-up ceremony needed!
  proofSource.clear('site-1');
  browserA.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'release', epoch: 1,
  });
  browserA.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  await flushAsync();
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 2);
  trunk.receive({
    t: 'term.ctl.state', ch: trunkChA, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 2,
  });
  browserA.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'release', epoch: 2,
  });

  // 4. Stolen-cookie connection B (exact same siteSessionId!) gets refused-step-up-required — NOT granted!
  browserB.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
  });
  await flushAsync();
  const refusalB = framesB.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusalB?.t, 'term.ctl.state');
  assert.equal(refusalB.state, 'refused-step-up-required');
  assert.equal(refusalB.reason, 'step-up-required');
  assert.equal(trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 2);

  // 5. Connection B trying to replay A's acquireChallengeId fails step-up-target-mismatch!
  browserB.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chalFrame.acquireChallengeId,
  });
  await flushAsync();
  const refusalB2 = framesB.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(refusalB2?.t, 'term.ctl.state');
  assert.equal(refusalB2.reason, 'step-up-target-mismatch');

  // 6. Durable step-up-consumed and correlated term-ctl intent/outcome audit rows exist.
  assert.ok(auditRows.some((r) => r.event === 'step-up-consumed' && r.jti === jtiA && r.connectionId === browserA.connectionId));
  const ctlIntent = auditRows.find((r) => r.event === 'term-ctl-intent' && r.phase === 'intent');
  const ctlOutcome = auditRows.find((r) => r.event === 'term-ctl-outcome' && r.phase === 'outcome' && r.opId === ctlIntent?.opId);
  assert.ok(ctlIntent?.opId);
  assert.ok(ctlOutcome);
  // BLOCKER-2: every broker intent/outcome carries the claimed generation and boot
  // identity. MINOR-3: the generation is the canonical decimal string of §4.3.8,
  // never a JSON number.
  for (const row of auditRows.filter((r) => r.phase === 'intent' || r.phase === 'outcome')) {
    assert.equal(row.brokerGeneration, '7', `${row.event} carries the claimed generation as decimal text`);
    assert.equal(row.bootId, 'boot-live-1', `${row.event} carries the claimed boot identity`);
  }

  await broker.drain();
});

test('BLOCKER-5: the gate consumes through the library so revocation is meaningful and replays fail', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const nowMs = () => clock.now();
  const targetA = buildOperateAcquireTargetId('remote-preprod', 'conn_a', 'chal_1');
  const jti = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const serverSource = new FakeProofSource();
  serverSource.put('site-1', {
    jti,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(nowMs() / 1000),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: nowMs() + 120_000,
  });
  // Minimal in-memory double of the library handle's proof lifecycle: live
  // proofs prune on consume, consumption is recorded per jti, and a
  // per-binding authorization is created for revocation. Single-use rows go
  // through the same shared set the server store would write.
  const live = new Map<string, { jti: string; purpose: string; targetId: string; expiresAt: number }>();
  live.set(jti, { jti, purpose: 'operate-acquire', targetId: targetA, expiresAt: nowMs() + 120_000 });
  const consumedRecords = new Map<string, { bindingKind: string; bindingValue: string }>();
  const authorizations = new Set<string>();
  const sharedRows = new Set<string>();
  const bindingKey = (binding: { kind: string; value: string }) => `site-1\n${binding.kind}\n${binding.value}`;
  const libraryConsume = async (request: StepUpConsumeRequest) => {
    const match = [...live.values()].find((p) => p.targetId === request.targetId && p.purpose === request.purpose);
    if (!match) {
      const replay = consumedRecords.get(jti);
      if (replay) {
        return replay.bindingKind === request.binding.kind && replay.bindingValue === request.binding.value
          ? { ok: false as const, code: 'step-up-already-consumed' as const }
          : { ok: false as const, code: 'step-up-required' as const };
      }
      return live.size > 0
        ? { ok: false as const, code: 'step-up-target-mismatch' as const }
        : { ok: false as const, code: 'step-up-required' as const };
    }
    if (consumedRecords.has(match.jti)) {
      const replay = consumedRecords.get(match.jti)!;
      return replay.bindingKind === request.binding.kind && replay.bindingValue === request.binding.value
        ? { ok: false as const, code: 'step-up-already-consumed' as const }
        : { ok: false as const, code: 'step-up-required' as const };
    }
    if (match.expiresAt <= nowMs()) {
      live.delete(match.jti);
      return { ok: false as const, code: 'step-up-expired' as const };
    }
    if (sharedRows.has(match.jti)) return { ok: false as const, code: 'step-up-already-consumed' as const };
    sharedRows.add(match.jti);
    consumedRecords.set(match.jti, { bindingKind: request.binding.kind, bindingValue: request.binding.value });
    live.delete(match.jti);
    authorizations.add(bindingKey(request.binding));
    return {
      ok: true as const,
      jti: match.jti,
      expiresAtMs: match.expiresAt,
      authorizationExpiresAtMs: match.expiresAt,
    };
  };
  const pg = createFakePgPool(() => nowMs());
  const store = new PgStepUpJtiStore({ pool: pg.pool, now: nowMs });
  const gate = createStepUpGate({ proofSource: serverSource, jtiStore: store, clock, libraryConsume });
  const req: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti,
  };
  const first = await gate.consumeStepUpProof(req);
  assert.equal(first.ok, true, 'first consume through the library succeeds');
  assert.equal(live.has(jti), false, 'the live library proof is pruned on consume');
  assert.equal(authorizations.has('site-1\nconnection\nconn_a'), true, 'a per-binding authorization exists for revocation');
  // Kill revokes the per-binding authorization (what `revokeStepUpAuthorizations` does).
  authorizations.clear();
  assert.equal(authorizations.has('site-1\nconnection\nconn_a'), false);
  // A replayed proof is refused, never pending: the library consumed record
  // (same binding) answers `already-consumed`.
  const replay = await gate.consumeStepUpProof(req);
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'step-up-already-consumed');
  // A proof minted before the kill for the cancelled target cannot authorize
  // a fresh challenge: the targets differ, so the library reports mismatch.
  const targetB = buildOperateAcquireTargetId('remote-preprod', 'conn_a', 'chal_2');
  live.set('bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', {
    jti: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
    purpose: 'operate-acquire',
    targetId: targetA,
    expiresAt: nowMs() + 120_000,
  });
  const fresh: StepUpConsumeRequest = { ...req, targetId: targetB };
  const mismatch = await gate.consumeStepUpProof(fresh);
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'step-up-target-mismatch');
});

test('MAJOR-7: a step-up gate without durable audit cannot be constructed', () => {
  const clock = new Clock();
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: { isReady: () => true, append: async () => {} } });
  const gate = createStepUpGate({
    proofSource: new FakeProofSource(),
    jtiStore: new PgStepUpJtiStore({ pool: createFakePgPool(() => clock.now()).pool, now: () => clock.now() }),
    clock,
  });
  // The unguarded composition (gate but no write-ahead audit) throws instead
  // of forwarding acquires without consuming the proof.
  assert.throws(
    () => new RemoteBroker(clock, audit, { stepUpGate: gate }),
    /durableAudit/,
  );
  assert.throws(
    () => new RemoteBroker(clock, audit, { stepUpGate: gate, durableAudit: false }),
    /durableAudit/,
  );
  // Gate-less compositions still construct (unit-test scenarios carry no
  // ceremony to bypass); the production composition always sets both.
  const gateless = new RemoteBroker(clock, audit, {});
  assert.equal(gateless.isAccepting(), true);
});

test('NEW-MAJOR-1: a poll with a live proof for another target stays pending and never consumes', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const nowMs = () => clock.now();
  const targetA = buildOperateAcquireTargetId('remote-preprod', 'conn_a', 'chal_1');
  const otherJti = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  // Proof source presents no matching proof (peek missed / other target).
  const proofSource = new FakeProofSource();
  let consumeCalls = 0;
  const libraryConsume = async (request: StepUpConsumeRequest) => {
    consumeCalls += 1;
    // Library semantics: any other live proof answers mismatch.
    void request;
    return { ok: false as const, code: 'step-up-target-mismatch' as const };
  };
  const gate = createStepUpGate({
    proofSource,
    jtiStore: new PgStepUpJtiStore({ pool: createFakePgPool(nowMs).pool, now: nowMs }),
    clock,
    libraryConsume,
  });
  const req: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti,
  };
  // Pending poll: the gate must return pending, never the library mismatch,
  // and must never consume from the no-proof branch.
  const result = await gate.consumeStepUpProof(req);
  assert.deepEqual(result, { ok: false, reason: 'step-up-required' });
  assert.equal(consumeCalls, 0, 'the no-proof branch must never call libraryConsume');
  void otherJti;
});

test('NEW-MAJOR-1: a peek-missed matching proof with a stale auth_time is refused, not granted', async () => {
  const clock = new Clock();
  clock.advance(1_700_000_000_000);
  const nowMs = () => clock.now();
  const targetA = buildOperateAcquireTargetId('remote-preprod', 'conn_a', 'chal_1');
  const jti = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const staleAuthSec = Math.floor(nowMs() / 1000) - 600;
  // Library-proof-source double: the peek returns null (missed) while the
  // library would grant; the gate must not grant without its mandatory
  // auth_time check, and must never consume from the no-proof branch.
  const proofSource = new FakeProofSource();
  // The stale proof is only visible through the checked path (seen table),
  // not the no-proof branch. A direct stale proof through the checked path
  // is refused expired; here we assert the no-proof path also never grants.
  let consumeCalls = 0;
  const libraryConsume = async () => {
    consumeCalls += 1;
    return {
      ok: true as const,
      jti,
      expiresAtMs: nowMs() + 120_000,
      authorizationExpiresAtMs: nowMs() + 120_000,
    };
  };
  const gate = createStepUpGate({
    proofSource,
    jtiStore: new PgStepUpJtiStore({ pool: createFakePgPool(nowMs).pool, now: nowMs }),
    clock,
    libraryConsume,
  });
  const req: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    binding: { kind: 'connection', value: 'conn_a' },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti,
  };
  const missed = await gate.consumeStepUpProof(req);
  assert.deepEqual(missed, { ok: false, reason: 'step-up-required' });
  assert.equal(consumeCalls, 0, 'a peek-missed proof must never be granted via the no-proof branch');

  // The same stale proof, once presented through the checked path, is
  // refused expired (never granted) by the mandatory auth_time window.
  proofSource.put('site-1', {
    jti,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId: targetA,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: staleAuthSec,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    expiresAtMs: nowMs() + 120_000,
  });
  const stale = await gate.consumeStepUpProof(req);
  assert.deepEqual(stale, { ok: false, reason: 'step-up-expired' });
  assert.equal(consumeCalls, 0, 'a stale auth_time is refused before any library consumption');
});
