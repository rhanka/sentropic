import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { Hono } from 'hono';
import { BrokerAudit } from '../src/audit/broker.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { RemoteBroker } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, BrokerSocket, TrunkFrame } from '../src/broker/protocol.ts';
import { buildOperateAcquireTargetId, buildRecoveryTargetId, passkeyFreshAcr } from '../src/ports/remote.ts';
import type { StepUpConsumeRequest } from '../src/ports/remote.ts';
import { createStubStepUpCeremonyBackend } from '../src/auth/auth-hono-adapter.ts';
import { mountControlRoutes } from '../src/server/control-routes.ts';
import { computeKeyFingerprint, InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import { createSiteLoginAdapter } from '../src/server/site-login-adapter.ts';
import { createStepUpGate, PgStepUpJtiStore, stepUpJtiConsumeSql } from '../src/server/step-up.ts';
import type { StepUpPool, StepUpProof, StepUpProofSource } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';

/**
 * Security Acceptance Test suite covering SAT-01..SAT-12 (broker & HTTP server
 * controls runnable without `@sentropic/auth-hono@0.19.0` or Docker).
 */
const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const validCookie = `${cookieName}=owner-token`;
const keys = generateKeyPairSync('ed25519');
const keyFingerprint = computeKeyFingerprint(keys.publicKey);
const startMs = Date.parse('2026-12-07T12:00:00.000Z');
const v1ExpiresAtMs = Date.parse('2026-12-21T00:00:00.000Z');
const loginJti = '99999999-8888-4777-8666-555555555555';
const jti1 = '11111111-2222-4333-8444-555555555551';
const jti2 = '11111111-2222-4333-8444-555555555552';
const jti3 = '11111111-2222-4333-8444-555555555553';

function createFakeJtiStore(clock: Clock) {
  const consumed = new Set<string>();
  const pool: StepUpPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql === stepUpJtiConsumeSql) {
        const jti = values[0] as string;
        if (consumed.has(jti)) return { rows: [], rowCount: 0 };
        consumed.add(jti);
        return { rows: [{ jti }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }) as StepUpPool['query'],
  };
  return new PgStepUpJtiStore({ pool, now: () => clock.now() });
}

class MemoryProofSource implements StepUpProofSource {
  #byTarget = new Map<string, StepUpProof>();

  put(proof: StepUpProof): void {
    this.#byTarget.set(proof.targetId, proof);
  }

  clear(): void {
    this.#byTarget.clear();
  }

  async readProof(request: StepUpConsumeRequest): Promise<StepUpProof | null> {
    return this.#byTarget.get(request.targetId) ?? [...this.#byTarget.values()][0] ?? null;
  }
}

function makeBrokerHarness(options: {
  readonly beforeAppend?: (row: BrokerReceipt) => Promise<void>;
  readonly auditTimeoutMs?: number;
  readonly sessionExpiresAtMs?: number;
  readonly pinnedKeyFingerprint?: string;
} = {}) {
  const clock = new Clock();
  clock.advance(startMs);
  const jtiStore = createFakeJtiStore(clock);
  const proofSource = new MemoryProofSource();
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({ now: () => clock.now() });
  const auditRows: BrokerReceipt[] = [];
  let auditMode: 'ok' | 'throw' | 'hang' = 'ok';
  let auditUnavailableCallbacks = 0;

  const auditSink = {
    isReady: () => auditMode === 'ok',
    append: async (receipt: BrokerReceipt) => {
      if (auditMode === 'throw') throw new Error('pg audit writer unreachable');
      if (auditMode === 'hang') return new Promise<void>(() => {});
      if (options.beforeAppend) await options.beforeAppend(receipt);
      auditRows.push(receipt);
    },
  };
  const audit = new BrokerAudit({ log: () => {}, metric: () => {}, audit: auditSink });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate,
    durableAudit: true,
    termInBatchMs: 0,
    auditTimeoutMs: options.auditTimeoutMs ?? 40,
    v1ExpiresAtMs,
    controlState,
    onAuditUnavailable: () => { auditUnavailableCallbacks += 1; },
    ...(options.pinnedKeyFingerprint === undefined ? {} : { pinnedKeyFingerprint: options.pinnedKeyFingerprint }),
  });

  const trunkFrames: TrunkFrame[] = [];
  let trunkClosed: string | undefined;
  const trunkSocket: BrokerSocket<TrunkFrame> = {
    write: (frame) => { trunkFrames.push(frame); return true; },
    flush: () => Promise.resolve(),
    close: (reason) => { trunkClosed = reason; },
  };
  const attachment = {
    meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-1',
    enrolmentRef: 'remote-pinned-node', nodeId: 'ws-1',
  };
  const trunk = broker.connectTrunk(attachment, trunkSocket, () => clock.now() < v1ExpiresAtMs && controlState.isOperational())!;

  let cataloguePublished = false;
  function ensureCataloguePublished() {
    if (cataloguePublished) return;
    cataloguePublished = true;
    // Publish one opted-in operable session `sess-1` (while `S_priv` is absent/not opted in).
    trunk.receive({
      v: 1, s: 1, t: 'cat.snapshot.part', ch: 1, catSeq: 1, nodeId: 'ws-1', snapId: 's1', part: 0,
      rows: [{
        sid: 'sess-1', name: 'main', workspaceLabel: 'repo', cliHost: 'claude',
        workStatus: 'idle', terminalHost: 'h2a', updatedAt: '2026-12-07T12:00:00.000Z', operable: true, generation: 1, incarnation: 'inc-1',
      }],
    }, 260);
    trunk.receive({
      v: 1, s: 2, t: 'cat.snapshot.end', ch: 1, catSeq: 2, nodeId: 'ws-1', snapId: 's1',
      partCount: 1, totalRows: 1, truncatedRows: 0,
    }, 140);
  }

  const session: BrowserSession = {
    siteSessionId: 'site-1',
    expiresAt: options.sessionExpiresAtMs ?? startMs + 8 * 3_600_000,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    userId: 'owner-1',
    loginJti,
  };

  function connectBrowser(customSession = session) {
    const frames: BrowserFrame[] = [];
    let closed: string | undefined;
    const socket: BrokerSocket<BrowserFrame> = {
      write: (frame) => { frames.push(frame); return true; },
      flush: () => Promise.resolve(),
      close: (reason) => { closed = reason; },
    };
    const conn = broker.connectBrowser(customSession, socket)!;
    ensureCataloguePublished();
    return { conn, frames, getClosed: () => closed };
  }

  function openChannel(conn: NonNullable<ReturnType<RemoteBroker['connectBrowser']>>, ch = 2, sid = 'sess-1') {
    conn.receive({
      t: 'term.open', ch, sid, nodeId: 'ws-1', mode: 'observe',
      afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
    });
    const openFrame = trunkFrames.findLast((f) => f.t === 'term.open' && f.sid === sid);
    if (!openFrame) return undefined;
    trunk.receive({
      t: 'term.opened', ch: openFrame.ch, sid, generation: 1, incarnation: 'inc-1',
      status: 'running', latestSeq: 0, gap: false, modePrefix: '',
      controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 },
    });
    return openFrame.ch;
  }

  async function acquireWithStepUp(
    client: ReturnType<typeof connectBrowser>,
    trunkCh: number,
    jti: string,
    epoch: number,
  ) {
    client.conn.receive({
      t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire',
    });
    const chal = client.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
    assert.ok(chal && chal.t === 'term.ctl.state' && chal.state === 'refused-step-up-required' && chal.acquireChallengeId);
    proofSource.put({
      jti,
      siteSessionId: session.siteSessionId,
      userId: session.userId,
      purpose: 'operate-acquire',
      targetId: buildOperateAcquireTargetId('remote-preprod', client.conn.connectionId, chal.acquireChallengeId!),
      binding: { kind: 'connection', value: client.conn.connectionId },
      expiresAtMs: clock.now() + 300_000,
      authorizationExpiresAtMs: session.expiresAt,
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: Math.floor(clock.now() / 1000),
      issuedAtMs: clock.now(),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
    });
    client.conn.receive({
      t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
    });
    await new Promise((r) => setTimeout(r, 15));
    trunk.receive({
      t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      state: 'granted', epoch,
    });
    return chal;
  }

  return {
    clock, broker, trunk, trunkFrames, getTrunkClosed: () => trunkClosed,
    proofSource, stepUpGate, controlState, auditRows, session,
    setAuditMode: (m: 'ok' | 'throw' | 'hang') => { auditMode = m; },
    getAuditUnavailableCallbacks: () => auditUnavailableCallbacks,
    connectBrowser, openChannel, acquireWithStepUp,
  };
}

test('SAT-01 & SAT-03: single-use challenge & jti, loginJti reuse, auth_time/acr/amr bounds', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;

  // Request challenge once.
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const chal = a.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.ok(chal && chal.t === 'term.ctl.state' && chal.state === 'refused-step-up-required' && chal.acquireChallengeId);

  // SAT-03: bad acr, missing hwk in amr, stale auth_time (>300s), pre-issued auth_time, and loginJti reuse all fail!
  const targetId = buildOperateAcquireTargetId('remote-preprod', a.conn.connectionId, chal.acquireChallengeId);
  const nowSec = Math.floor(h.clock.now() / 1000);
  const baseReq: StepUpConsumeRequest = {
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId,
    binding: { kind: 'connection', value: a.conn.connectionId },
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    loginJti,
  };

  for (const [label, badProof, expectedReason] of [
    ['loginJti reuse', { jti: loginJti }, 'step-up-already-consumed'],
    ['wrong acr', { jti: jti1, acr: 'password' }, 'step-up-target-mismatch'],
    ['bare acr nickname is refused (SAT-03)', { jti: jti1, acr: 'passkey-fresh' }, 'step-up-target-mismatch'],
    ['missing acr', { jti: jti1, acr: undefined }, 'step-up-target-mismatch'],
    ['missing hwk in amr', { jti: jti1, amr: ['user', 'mfa'] }, 'step-up-target-mismatch'],
    ['missing amr', { jti: jti1, amr: undefined }, 'step-up-target-mismatch'],
    ['missing auth_time', { jti: jti1, authTime: undefined }, 'step-up-target-mismatch'],
    ['missing tenant', { jti: jti1, tenantId: undefined }, 'step-up-target-mismatch'],
    ['missing mesh', { jti: jti1, meshId: undefined }, 'step-up-target-mismatch'],
    ['auth_time older than 5 min', { jti: jti1, authTime: nowSec - 301 }, 'step-up-expired'],
    ['auth_time before step-up issued', { jti: jti1, issuedAtMs: h.clock.now(), authTime: nowSec - 10 }, 'step-up-expired'],
  ] as const) {
    h.proofSource.clear();
    h.proofSource.put({
      jti: jti1,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'operate-acquire',
      targetId,
      binding: { kind: 'connection', value: a.conn.connectionId },
      expiresAtMs: h.clock.now() + 300_000,
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: nowSec,
      issuedAtMs: h.clock.now(),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      ...badProof,
    });
    const res = await h.stepUpGate.consumeStepUpProof(baseReq);
    assert.deepEqual(res, { ok: false, reason: expectedReason }, label);
  }

  // SAT-01: replaying the same acquireChallengeId succeeds once and rejects replay with step-up-already-consumed.
  h.proofSource.clear();
  h.proofSource.put({
    jti: jti1,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'operate-acquire',
    targetId,
    binding: { kind: 'connection', value: a.conn.connectionId },
    expiresAtMs: h.clock.now() + 300_000,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: nowSec,
    issuedAtMs: h.clock.now(),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
  });
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  // Immediate second attempt with the SAME acquireChallengeId before first finishes -> refused!
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1);
  assert.ok(trunkCh >= 2);
  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('SAT-02 & SAT-12: stolen-cookie connection isolation and release/kill vs term.stop separation', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const b = h.connectBrowser(); // Same siteSessionId cookie!
  const trunkChA = h.openChannel(a.conn)!;
  h.openChannel(b.conn);

  await h.acquireWithStepUp(a, trunkChA, jti1, 1);

  // Stolen-cookie connection B cannot type, resize, or stop.
  b.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: Buffer.from('id\n').toString('base64'),
  });
  assert.equal(b.frames.findLast((f) => f.t === 'term.in.ack')?.reason, 'stale-epoch');

  b.conn.receive({ t: 'term.stop', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1' });
  assert.equal(b.frames.findLast((f) => f.t === 'err')?.code, 'not-controller');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.stop').length, 0);

  // SAT-12: Release control NEVER emits term.stop (local CLI stays running).
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'release', epoch: 1 });
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'release').length, 1);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.stop').length, 0);

  // Re-acquiring on A (no second step-up) and invoking explicit term.stop forwards exact (sid, generation, incarnation).
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await new Promise((r) => setTimeout(r, 15));
  h.trunk.receive({
    t: 'term.ctl.state', ch: trunkChA, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 2,
  });
  // §4.3.7: term.stop also needs the explicit confirmation flag.
  a.conn.receive({ t: 'term.stop', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', confirm: 'terminate-cli' });
  await new Promise((r) => setTimeout(r, 15));
  const stopFrame = h.trunkFrames.findLast((f) => f.t === 'term.stop');
  assert.ok(stopFrame && stopFrame.t === 'term.stop');
  assert.deepEqual(
    { sid: stopFrame.sid, generation: stopFrame.generation, incarnation: stopFrame.incarnation },
    { sid: 'sess-1', generation: '1', incarnation: 'inc-1' },
  );
  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('SAT-04: active-connection and input timebox expiry (REMOTE_V1_EXPIRES_AT and 8 h session expiry)', async () => {
  // Part 1: 8 h session.expiresAt mid-lease releases lease and closes browser socket within <= 1 s.
  const h1 = makeBrokerHarness();
  const a1 = h1.connectBrowser();
  const ch1 = h1.openChannel(a1.conn)!;
  await h1.acquireWithStepUp(a1, ch1, jti1, 1);
  h1.clock.advance(8 * 3_600_000);
  assert.equal(a1.getClosed(), 'session-ended');
  assert.equal(h1.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'release').length, 1);
  await h1.broker.drain();

  // Part 2: REMOTE_V1_EXPIRES_AT mid-lease refuses term.in, releases lease, and closes the browser hop.
  // The session outlives the v1 timebox so the v1 deadline is the one that fires.
  // The trunk hop is not closed by the broker: the trunk adapter owns that
  // single close path (notice, then 1008) — a broker-side drop here raced it
  // and closed the socket with 1000 and no notice (R2 defect).
  const h2 = makeBrokerHarness({ sessionExpiresAtMs: v1ExpiresAtMs + 60_000 });
  h2.clock.advance(v1ExpiresAtMs - startMs - 60_000);
  const a2 = h2.connectBrowser();
  const ch2 = h2.openChannel(a2.conn)!;
  await h2.acquireWithStepUp(a2, ch2, jti2, 1);
  h2.clock.advance(60_000);
  assert.equal(a2.getClosed(), 'session-ended');
  assert.equal(h2.getTrunkClosed(), undefined, 'the broker must not close the trunk socket at hard expiry');
  assert.equal(h2.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'release').length, 1);
  await h2.broker.drain();
});

test('SAT-05: default-deny unshared sid, OSC 52 / terminal-reply allowlist & 10/s rate limit, 4 KiB paste cap', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;

  // Forged term.open targeting unshared `S_priv` is refused server-side.
  a.conn.receive({
    t: 'term.open', ch: 3, sid: 'S_priv', nodeId: 'ws-1', mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24,
  });
  assert.equal(a.frames.findLast((f) => f.t === 'err' && f.ch === 3)?.code, 'not-available');

  await h.acquireWithStepUp(a, trunkCh, jti1, 1);

  // OSC 52 and arbitrary text on origin: 'terminal-reply' are refused server-side.
  const osc52 = Buffer.from('\x1b]52;c;c2VjcmV0\x07').toString('base64');
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'terminal-reply', dataB64: osc52,
  });
  assert.equal(a.frames.findLast((f) => f.t === 'term.in.ack')?.reason, 'disallowed-terminal-reply');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 0);

  // Valid CPR terminal-reply is allowed up to burst 20, then rate-limited on the 21st.
  const cpr = Buffer.from('\x1b[12;34R').toString('base64');
  for (let seq = 1; seq <= 20; seq++) {
    a.conn.receive({
      t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      epoch: 1, inSeq: seq, ackThrough: Math.max(0, seq - 1), origin: 'terminal-reply', dataB64: cpr,
    });
    await new Promise((r) => setTimeout(r, 5));
    h.trunk.receive({ t: 'term.in.ack', ch: trunkCh, inSeq: seq, result: 'applied' });
  }
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 20);
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 21, ackThrough: 20, origin: 'terminal-reply', dataB64: cpr,
  });
  assert.equal(a.frames.findLast((f) => f.t === 'term.in.ack')?.reason, 'rate-limited');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 20);

  // Oversize (> 4096 B) paste fails closed and drops connection with zero bytes forwarded.
  const huge = Buffer.alloc(4097, 65).toString('base64');
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 21, ackThrough: 20, origin: 'user', dataB64: huge,
  });
  assert.equal(a.getClosed(), 'protocol-error');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 20);
  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('SAT-06: write-ahead audit outage fails mutating ops closed, releases lease, keeps release open, zero secrets', async () => {
  const h = makeBrokerHarness({ auditTimeoutMs: 30 });
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;
  await h.acquireWithStepUp(a, trunkCh, jti1, 1);

  // 1. Healthy term.in commits correlated intent -> forwards -> outcome with zero raw secret bytes.
  const secretText = 'SUPER_SECRET_PASSWORD_12345\n';
  const secretB64 = Buffer.from(secretText).toString('base64');
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: secretB64,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 1);
  h.trunk.receive({ t: 'term.in.ack', ch: trunkCh, inSeq: 1, result: 'applied' });
  await new Promise((r) => setTimeout(r, 10));

  const intentRow = h.auditRows.find((r) => r.event === 'term-in-intent' && r.inSeq === 1);
  const outcomeRow = h.auditRows.find((r) => r.event === 'term-in-outcome' && r.opId === intentRow?.opId);
  assert.ok(intentRow?.opId);
  assert.equal(outcomeRow?.outcome, 'applied');
  assert.equal(intentRow.byteCount, secretText.length);
  const serializedAudit = JSON.stringify(h.auditRows);
  assert.equal(serializedAudit.includes(secretText), false);
  assert.equal(serializedAudit.includes(secretB64), false);

  // 2. Audit outage (throw): term.in is refused audit-unavailable, zero frames forwarded, lease released!
  h.setAuditMode('throw');
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 2, ackThrough: 1, origin: 'user', dataB64: secretB64,
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, 1, 'no unaudited term.in may reach trunk');
  assert.equal(a.frames.findLast((f) => f.t === 'term.in.ack')?.reason, 'audit-unavailable');
  assert.equal(h.broker.isAuditHealthy(), false);
  assert.ok(h.getAuditUnavailableCallbacks() >= 1);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'release').length, 1);

  // 3. Audit outage (hang > timeoutMs): acquire also fails closed audit-unavailable.
  h.setAuditMode('hang');
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await new Promise((r) => setTimeout(r, 60));
  const acquireRefusal = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
  assert.ok(acquireRefusal && acquireRefusal.t === 'term.ctl.state' && acquireRefusal.reason === 'audit-unavailable');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1);

  // 4. Audit recovers -> r4 §4.3.5 M8: the outage TRANSITION invalidated the
  // connection grant and audit recovery does not restore it, so a re-acquire
  // mints a FRESH ceremony (nothing is forwarded until a new proof is consumed),
  // then resize fails closed when audit breaks again -> release still works.
  h.setAuditMode('ok');
  assert.equal(await h.broker.probeAudit(), true);
  const acquireForwardsBefore = h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length;
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  await new Promise((r) => setTimeout(r, 15));
  const freshChal = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
  assert.ok(freshChal && freshChal.t === 'term.ctl.state' && freshChal.acquireChallengeId, 'a fresh ceremony is issued');
  assert.notEqual(freshChal.acquireChallengeId, undefined);
  assert.equal(
    h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length,
    acquireForwardsBefore,
    'the invalidated grant is not resurrected: zero new acquire forwarded',
  );
  await h.acquireWithStepUp(a, trunkCh, jti2, 2);
  h.setAuditMode('throw');
  a.conn.receive({ t: 'term.resize', ch: 2, sid: 'sess-1', cols: 120, rows: 40 });
  await new Promise((r) => setTimeout(r, 15));
  const denied = a.frames.findLast((f) => f.t === 'err');
  assert.deepEqual([denied?.code, denied?.retryable, denied?.resuming], ['audit-unavailable', true, true]);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.resize').length, 0);

  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

function assertServingAfter(frames: BrowserFrame[], sequence: number) {
  const state = frames.findLast(f => f.t === 'conn.state');
  assert.ok(state && state.s > sequence, 'the challenged socket received a new conn.state');
  assert.deepEqual([state.mode, state.latches, state.brokerFencePending], ['full', [], false]);
}

test('SAT-07, SAT-09 & SAT-11: 2FA-gated recovery over the live socket, legacy stops, quarantine recovery, CSWSH guards', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const jtiStore = createFakeJtiStore(clock);
  const proofSource = new MemoryProofSource();
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({
    now: () => clock.now(),
    initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', fencedThroughGeneration: 1 },
  });
  const auditRows: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {},
    metric: () => {},
    audit: { isReady: () => true, append: async (r) => { auditRows.push(r); } },
  });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate,
    durableAudit: true,
    termInBatchMs: 0,
    v1ExpiresAtMs,
    controlState,
    isGenerationConfirmed: () => true,
  });

  const app = new Hono();
  const siteLogin = createSiteLoginAdapter({
    backend: {
      isAvailable: () => true,
      mount(root, routes) {
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (req) =>
        req.headers.get('cookie') === validCookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: startMs + 8 * 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: 'owner-1',
              loginJti,
            }
          : null,
    },
    origin,
    cookieName,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    ownerUserId: 'owner-1',
    audit,
    kill: async ({ revokeKey }) => {
      // §4.3.8: restrictive, in memory first (0 ms), persisted in background.
      const restricted = await controlState.restrict('killed', {
        reason: 'owner-kill',
        ...(revokeKey ? { revokeKeyFingerprint: keyFingerprint } : {}),
      });
      return {
        fenced: true,
        persisted: restricted.persisted,
        ...(revokeKey && { workstationAcked: false }),
        stateGeneration: String(restricted.stateGeneration),
      };
    },
  });
  siteLogin.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  mountControlRoutes(app, {
    origin,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    keyFingerprint,
    uiDistDir: '/nonexistent',
    csp: "default-src 'self'; script-src 'self'",
    audit,
    controlState,
    stepUpGate,
    stepUpCeremony: createStubStepUpCeremonyBackend(),
    recovery: {
      reserveRecoveryChallenge: (id) => broker.reserveRecoveryChallenge(id),
      releaseRecoveryChallenge: (id) => broker.releaseRecoveryChallenge(id),
      completeRecoveryChallenge: (id, outcome) => broker.completeRecoveryChallenge(id, outcome),
      isRecoveryChallengeContended: (id) => broker.isRecoveryChallengeContended(id),
      authorizationFence: () => broker.authorizationFence(),
      refreshConnState: () => broker.refreshConnState(),
      isConnectionLive: (connectionId, siteSessionId) => broker.isConnectionLive(connectionId, siteSessionId),
      redeemStartTicket: (ticket) => broker.redeemStartTicket(ticket),
    },
    isGenerationConfirmed: () => true,
    barrierComplete: () => true,
    brokerCaller: () => ({ brokerGeneration: 1, bootId: 'boot-test' }),
    verifyOwnerSession: (req) => siteLogin.verifyOwnerSession(req),
    clock,
  });

  function connectWs() {
    const frames: BrowserFrame[] = [];
    const socket: BrokerSocket<BrowserFrame> = {
      write: (frame) => { frames.push(frame); return true; },
      flush: () => Promise.resolve(),
      close: () => {},
    };
    const conn = broker.connectBrowser({
      siteSessionId: 'site-1',
      expiresAt: startMs + 8 * 3_600_000,
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      userId: 'owner-1',
      loginJti,
    }, socket)!;
    return { conn, frames };
  }

  /** §2.4 frozen recovery contract: challenge over the live socket, execute over HTTP. */
  async function requestRecoveryChallenge(op: 'reactivate' | 'unquarantine') {
    const ws = connectWs();
    ws.conn.receive({ t: 'ctl.recover', ch: 0, op });
    const chal = ws.frames.findLast((f) => f.t === 'ctl.recover.state');
    assert.ok(chal && chal.t === 'ctl.recover.state' && chal.state === 'step-up-required' && chal.recoveryChallengeId);
    assert.match(String(chal.startTicket), /^[A-Za-z0-9_-]{22}$/u);
    return { ws, chal };
  }

  async function executeRecovery(
    op: 'reactivate' | 'unquarantine',
    ws: ReturnType<typeof connectWs>,
    chal: Extract<BrowserFrame, { t: 'ctl.recover.state' }>,
    jti: string,
    path: '/api/v1/reactivate' | '/api/v1/quarantine/recover',
  ) {
    proofSource.put({
      jti,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'anomaly-step-up',
      targetId: buildRecoveryTargetId('remote-preprod', op, ws.conn.connectionId, chal.recoveryChallengeId!, chal.stateGeneration!),
      binding: { kind: 'connection', value: ws.conn.connectionId },
      expiresAtMs: clock.now() + 300_000,
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: Math.floor(clock.now() / 1000),
      issuedAtMs: clock.now(),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
    });
    return app.fetch(new Request(origin + path, {
      method: 'POST',
      headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ recoveryChallengeId: chal.recoveryChallengeId }),
    }));
  }

  // SAT-11: CSWSH origin & duplicate cookie checks on every POST control route.
  // `POST /auth/step-up/start` answers the single generic 400 for every failure
  // (§2.4: the route is not an oracle), so its origin/cookie failures are 400.
  for (const path of ['/api/v1/kill', '/api/v1/reactivate', '/api/v1/quarantine/recover']) {
    const noOrigin = await app.fetch(new Request(origin + path, { method: 'POST', headers: { cookie: validCookie } }));
    assert.equal(noOrigin.status, 403, path + ' missing origin');
    const siblingOrigin = await app.fetch(new Request(origin + path, {
      method: 'POST',
      headers: { origin: 'https://remote.sent-tech.ca', cookie: validCookie },
    }));
    assert.equal(siblingOrigin.status, 403, path + ' sibling origin');
    const dupCookie = await app.fetch(new Request(origin + path, {
      method: 'POST',
      headers: { origin, cookie: `${validCookie}; ${cookieName}=evil` },
    }));
    assert.equal(dupCookie.status, 401, path + ' duplicate cookie');
  }
  for (const headers of [
    { cookie: validCookie },
    { origin: 'https://remote.sent-tech.ca', cookie: validCookie },
    { origin, cookie: `${validCookie}; ${cookieName}=evil` },
  ]) {
    const startRes = await app.fetch(new Request(origin + '/auth/step-up/start', { method: 'POST', headers }));
    assert.equal(startRes.status, 400);
    assert.equal((await startRes.json() as { code: string }).code, 'step-up-start-refused');
  }
  // ADDENDUM 12:05: the library route is disabled under `stepUpInitiation: 'programmatic'`.
  const libRoute = await app.fetch(new Request(origin + '/auth/step-up', {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ purpose: 'operate-acquire', targetId: 'mesh:conn:chal' }),
  }));
  assert.equal(libRoute.status, 404);
  assert.equal((await libRoute.json() as { code: string }).code, 'step_up_route_disabled');

  // SAT-07 part A: plain stop, then 2FA reactivation.
  const killRes = await app.fetch(new Request(origin + '/api/v1/kill', {
    method: 'POST', headers: { origin, cookie: validCookie },
  }));
  assert.equal(killRes.status, 200);
  const killBody = await killRes.json();
  assert.equal(killBody.fenced, true);
  assert.equal(killBody.workstationAcked, false);
  assert.equal(auditRows.some(row => row.event === 'revoke-request-ignored'), false);
  assert.equal(typeof killBody.stateGeneration, 'string');
  assert.equal(controlState.snapshot().mode, 'killed');

  const react = await requestRecoveryChallenge('reactivate');
  const reactivateOk = await executeRecovery('reactivate', react.ws, react.chal, jti1, '/api/v1/reactivate');
  assert.equal(reactivateOk.status, 200);
  assertServingAfter(react.ws.frames, react.chal.s);
  assert.equal(controlState.isOperational(), true);

  // SAT-09 part A: an unquarantine challenge cannot be executed via /api/v1/reactivate...
  await controlState.restrict('quarantined', { reason: 'duplicate-connection' });
  const wrong = await requestRecoveryChallenge('unquarantine');
  const wrongEndpointRes = await app.fetch(new Request(origin + '/api/v1/reactivate', {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ recoveryChallengeId: wrong.chal.recoveryChallengeId }),
  }));
  // MAJOR-5: the frozen recovery contract has no 403 — a challenge presented
  // to the wrong endpoint answers 409 `refused-state-changed`, so the polling
  // client re-mints instead of branching on codes outside the frozen table.
  assert.equal(wrongEndpointRes.status, 409);
  assert.equal((await wrongEndpointRes.json() as { code: string }).code, 'refused-state-changed');
  assert.equal(controlState.snapshot().mode, 'quarantined');

  // ...and recovers cleanly via /api/v1/quarantine/recover after 2FA.
  const q = await requestRecoveryChallenge('unquarantine');
  const qRecoverOk = await executeRecovery('unquarantine', q.ws, q.chal, jti2, '/api/v1/quarantine/recover');
  assert.equal(qRecoverOk.status, 200);
  assertServingAfter(q.ws.frames, q.chal.s);
  assert.equal(controlState.isOperational(), true);

  // SAT-07 part B: the old checkbox cannot prevent reactivation on the same key.
  const legacy = await app.fetch(new Request(origin + '/api/v1/kill', {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ revokeKey: true }),
  }));
  assert.equal(legacy.status, 200);
  const stop = await legacy.json();
  assert.deepEqual([stop.fenced, stop.persisted, stop.workstationAcked], [true, true, false]);
  assert.equal(controlState.snapshot().killed, true);
  assert.deepEqual(controlState.snapshot().revokedNodeFingerprints, []);
  assert.match(stop.orderId, /^[A-Za-z0-9_-]{22}$/u);
  assert.deepEqual(auditRows.filter(row => row.event === 'revoke-request-ignored').map(row => row.orderId), [stop.orderId]);

  const reopen = await requestRecoveryChallenge('reactivate');
  assert.equal((await executeRecovery('reactivate', reopen.ws, reopen.chal, jti3, '/api/v1/reactivate')).status, 200);
  assertServingAfter(reopen.ws.frames, reopen.chal.s);
  assert.equal(controlState.isOperational(), true);

  // A separately recorded ban still blocks reactivation, even with a fresh proof.
  await controlState.restrict('killed', { revokeKeyFingerprint: keyFingerprint });
  const rev = await requestRecoveryChallenge('reactivate');
  const jti4 = '11111111-2222-4333-8444-555555555554';
  const revBlocked = await executeRecovery('reactivate', rev.ws, rev.chal, jti4, '/api/v1/reactivate');
  assert.equal(revBlocked.status, 409);
  assert.equal((await revBlocked.json() as { code: string }).code, 'key-rotation-required');
  assert.equal(controlState.isOperational(), false);
  assert.equal(controlState.isKeyRevoked(keyFingerprint), true);
  await broker.drain();
  clock.advance(5_000);
});

test('SAT-08 & SAT-10 (broker side): clean drain/restart drops grants to observe-only and taken-back fences stale epochs', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;
  await h.acquireWithStepUp(a, trunkCh, jti1, 1);

  // SAT-10 (broker side): workstation takes back control -> subsequent browser term.in on old epoch is fenced!
  h.trunk.receive({
    t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'taken-back', epoch: 1,
  });
  assert.equal(a.frames.findLast((f) => f.t === 'term.ctl.state')?.state, 'taken-back');
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: Buffer.from('ls\n').toString('base64'),
  });
  assert.equal(a.frames.findLast((f) => f.t === 'term.in.ack')?.reason, 'stale-epoch');

  // SAT-08: draining broker releases leases & closes sockets; fresh broker instance starts observe-only requiring step-up.
  await h.broker.drain();
  assert.equal(h.broker.isAccepting(), false);
  assert.equal(a.getClosed(), 'draining');

  // Reconnecting to a restarted broker starts with zero grants -> requires step-up before control.
  const hNext = makeBrokerHarness();
  const aNext = hNext.connectBrowser();
  hNext.openChannel(aNext.conn);
  aNext.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const nextRefusal = aNext.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.equal(nextRefusal?.t, 'term.ctl.state');
  assert.equal(nextRefusal.state, 'refused-step-up-required');
  await hNext.broker.drain();
});

test('r4 §2.4 frozen recovery HTTP contract: challenge refused before the barrier, 202 pending retains it, 503 re-check, 409 on stale state, 200 decimal-string result', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const jtiStore = createFakeJtiStore(clock);
  const proofSource = new MemoryProofSource();
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({
    now: () => clock.now(),
    initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', fencedThroughGeneration: 1 },
  });
  const auditRows: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {}, metric: () => {},
    audit: { isReady: () => true, append: async (r) => { auditRows.push(r); } },
  });
  let barrier = true;
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate,
    durableAudit: true,
    termInBatchMs: 0,
    auditTimeoutMs: 40,
    v1ExpiresAtMs,
    controlState,
    isGenerationConfirmed: () => true,
    barrierComplete: () => barrier,
  });
  // Reactivation follows a stop ordered by the owner.
  await controlState.restrict('killed', { reason: 'owner-kill' });

  const app = new Hono();
  const siteLogin = createSiteLoginAdapter({
    backend: {
      isAvailable: () => true,
      mount(root, routes) {
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (req) =>
        req.headers.get('cookie') === validCookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: startMs + 8 * 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: 'owner-1',
              loginJti,
            }
          : null,
    },
    origin,
    cookieName,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    ownerUserId: 'owner-1',
    audit,
    kill: async () => ({ fenced: true, persisted: true, workstationAcked: false, stateGeneration: String(controlState.snapshot().stateGeneration) }),
  });
  siteLogin.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  mountControlRoutes(app, {
    origin,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    keyFingerprint,
    uiDistDir: '/nonexistent',
    csp: "default-src 'self'; script-src 'self'",
    audit,
    controlState,
    stepUpGate,
    stepUpCeremony: createStubStepUpCeremonyBackend(),
    recovery: {
      reserveRecoveryChallenge: (id) => broker.reserveRecoveryChallenge(id),
      releaseRecoveryChallenge: (id) => broker.releaseRecoveryChallenge(id),
      completeRecoveryChallenge: (id, outcome) => broker.completeRecoveryChallenge(id, outcome),
      isRecoveryChallengeContended: (id) => broker.isRecoveryChallengeContended(id),
      authorizationFence: () => broker.authorizationFence(),
      refreshConnState: () => broker.refreshConnState(),
      isConnectionLive: (connectionId, siteSessionId) => broker.isConnectionLive(connectionId, siteSessionId),
      redeemStartTicket: (ticket) => broker.redeemStartTicket(ticket),
    },
    isGenerationConfirmed: () => true,
    barrierComplete: () => barrier,
    brokerCaller: () => ({ brokerGeneration: 1, bootId: 'boot-test' }),
    verifyOwnerSession: (req) => siteLogin.verifyOwnerSession(req),
    clock,
  });

  function connectWs() {
    const frames: BrowserFrame[] = [];
    const socket: BrokerSocket<BrowserFrame> = {
      write: (frame) => { frames.push(frame); return true; },
      flush: () => Promise.resolve(),
      close: () => {},
    };
    const conn = broker.connectBrowser({
      siteSessionId: 'site-1',
      expiresAt: startMs + 8 * 3_600_000,
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      userId: 'owner-1',
      loginJti,
    }, socket)!;
    return { conn, frames };
  }

  function mint(op: 'reactivate') {
    const ws = connectWs();
    const state = ws.frames.find(f => f.t === 'conn.state');
    const { updatedAtMs } = controlState.snapshot();
    const code = 'killed';
    assert.equal(state?.reason, code);
    assert.deepEqual(state?.lastStop, { reason: 'owner-kill', at: updatedAtMs });
    ws.conn.receive({ t: 'term.open', ch: 2, sid: 's1', nodeId: 'node', mode: 'observe', afterSeq: null,
      receivedSegBytes: 0, cols: 80, rows: 24 });
    assert.deepEqual(ws.frames.at(-1), { v: 1, s: 2, t: 'err', ch: 2, code, retryable: false });
    ws.conn.receive({ t: 'ctl.recover', ch: 0, op });
    const chal = ws.frames.findLast((f) => f.t === 'ctl.recover.state');
    assert.ok(chal && chal.t === 'ctl.recover.state' && chal.state === 'step-up-required' && chal.recoveryChallengeId);
    return { ws, chal };
  }

  const post = (path: string, id: string) => app.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ recoveryChallengeId: id }),
  }));

  // Phase 1 gate: while the predecessor barrier is incomplete, NO challenge is
  // issued at all — recovery answers refused/recovery-unavailable.
  barrier = false;
  const earlyWs = connectWs();
  earlyWs.conn.receive({ t: 'ctl.recover', ch: 0, op: 'reactivate' });
  const early = earlyWs.frames.findLast((f) => f.t === 'ctl.recover.state');
  assert.ok(early && early.t === 'ctl.recover.state');
  assert.equal(early.state, 'refused');
  assert.equal(early.reason, 'recovery-unavailable');

  // Mint a challenge with the barrier complete, then fence again before execution:
  // the route re-evaluates recover-init and answers 503 without spending anything.
  barrier = true;
  const c1 = mint('reactivate');
  barrier = false;
  const fenced = await post('/api/v1/reactivate', c1.chal.recoveryChallengeId!);
  assert.equal(fenced.status, 503);
  assert.equal((await fenced.json() as { code: string }).code, 'recovery-unavailable');

  // Barrier back: the same challenge is still live. Without a proof the execution
  // is 202 step-up-pending, the challenge is NOT consumed, and polling may repeat.
  barrier = true;
  const pending1 = await post('/api/v1/reactivate', c1.chal.recoveryChallengeId!);
  assert.equal(pending1.status, 202);
  const pendingBody = await pending1.json() as { code: string; retryAfterMs: number };
  assert.equal(pendingBody.code, 'step-up-pending');
  assert.equal(pendingBody.retryAfterMs, 2_000);
  const pending2 = await post('/api/v1/reactivate', c1.chal.recoveryChallengeId!);
  assert.equal(pending2.status, 202, 'the retained challenge answers pending again, still unconsumed');

  assert.deepEqual(auditRows.filter(r => r.event === 'step-up-consume-outcome' && r.reason === 'step-up-pending').map(r => r.outcome), ['pending', 'pending']);
  // Matching proof: 200 with { control, latches, stateGeneration } — decimal string.
  proofSource.put({
    jti: jti1,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'anomaly-step-up',
    targetId: buildRecoveryTargetId('remote-preprod', 'reactivate', c1.ws.conn.connectionId, c1.chal.recoveryChallengeId!, c1.chal.stateGeneration!),
    binding: { kind: 'connection', value: c1.ws.conn.connectionId },
    expiresAtMs: clock.now() + 300_000,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    issuedAtMs: clock.now(),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
  });
  const okRes = await post('/api/v1/reactivate', c1.chal.recoveryChallengeId!);
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as { control: string; latches: string[]; stateGeneration: string };
  assert.equal(okBody.control, 'active');
  assert.deepEqual(okBody.latches, []);
  assert.equal(typeof okBody.stateGeneration, 'string', 'stateGeneration is a decimal string, never a JSON number');
  assert.equal(controlState.snapshot().killed, false, 'the targeted latch is cleared');
  // BLOCKER-2: the recovery intent and its outcome carry the claimed generation and boot identity.
  const reactivateIntent = auditRows.find((r) => r.event === 'site-reactivate' && r.phase === 'intent');
  assert.equal(reactivateIntent?.brokerGeneration, '1', 'MINOR-3: decimal text in the payload');
  assert.equal(reactivateIntent?.bootId, 'boot-test');
  const reactivateOutcome = auditRows.find(
    (r) => r.event === 'site-reactivate' && r.phase === 'outcome' && r.opId === reactivateIntent?.opId,
  );
  assert.equal(reactivateOutcome?.brokerGeneration, '1', 'MINOR-3: decimal text in the payload');
  assert.equal(reactivateOutcome?.bootId, 'boot-test');

  // Stale state: a fresh challenge is captured, then a kill lands before execution.
  // The proof is spent, the answer is 409 refused-state-changed, and the kill stands.
  await controlState.restrict('killed', { reason: 'owner-kill' });
  const c2 = mint('reactivate');
  proofSource.clear();
  proofSource.put({
    jti: jti2,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'anomaly-step-up',
    targetId: buildRecoveryTargetId('remote-preprod', 'reactivate', c2.ws.conn.connectionId, c2.chal.recoveryChallengeId!, c2.chal.stateGeneration!),
    binding: { kind: 'connection', value: c2.ws.conn.connectionId },
    expiresAtMs: clock.now() + 300_000,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    issuedAtMs: clock.now(),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
  });
  await controlState.restrict('killed', { reason: 'owner-kill' });
  const stale = await post('/api/v1/reactivate', c2.chal.recoveryChallengeId!);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json() as { code: string }).code, 'refused-state-changed');
  assert.equal(controlState.snapshot().killed, true, 'the newer restriction is never cleared by the stale CAS');

  // MINOR-1: the ceremony start order — Sec-Fetch-Site, initiation gate, burn once.
  const postStart = (startTicket: unknown, headers: Record<string, string> = {}) =>
    app.fetch(new Request(origin + '/auth/step-up/start', {
      method: 'POST',
      headers: { origin, cookie: validCookie, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ startTicket }),
    }));
  const c3 = mint('reactivate');
  const crossSite = await postStart(c3.chal.startTicket, { 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.status, 400, 'cross-site fetch metadata refuses the start');
  // The cross-site refusal happens before the burn: the same ticket starts same-origin.
  const started = await postStart(c3.chal.startTicket, { 'sec-fetch-site': 'same-origin' });
  assert.equal(started.status, 503, 'stub beginStepUp forwards its 503 only after a successful redeem');
  const replay = await postStart(c3.chal.startTicket, { 'sec-fetch-site': 'same-origin' });
  assert.equal(replay.status, 400, 'the ticket burns on first redeem');

  // MAJOR-5: a concurrent execution holding the challenge answers 202 pending,
  // not 403 — the double-click race stays retryable.
  const c4 = mint('reactivate');
  assert.ok(broker.reserveRecoveryChallenge(c4.chal.recoveryChallengeId!));
  const raced = await post('/api/v1/reactivate', c4.chal.recoveryChallengeId!);
  assert.equal(raced.status, 202);
  assert.equal((await raced.json() as { code: string }).code, 'step-up-pending');
  broker.releaseRecoveryChallenge(c4.chal.recoveryChallengeId!);

  // MAJOR-5: an invalidation landing between reservation and CAS is a 409.
  // The proof consumption is held mid-flight so the fence moves after the
  // reserve succeeded; the step-7 recheck then fires even though the snapshot
  // generation still matches.
  const c5 = mint('reactivate');
  const jti4 = '44444444-4444-4444-8444-555555555554';
  proofSource.put({
    jti: jti4,
    siteSessionId: 'site-1',
    userId: 'owner-1',
    purpose: 'anomaly-step-up',
    targetId: buildRecoveryTargetId('remote-preprod', 'reactivate', c5.ws.conn.connectionId, c5.chal.recoveryChallengeId!, c5.chal.stateGeneration!),
    binding: { kind: 'connection', value: c5.ws.conn.connectionId },
    expiresAtMs: clock.now() + 300_000,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(clock.now() / 1000),
    issuedAtMs: clock.now(),
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
  });
  let releaseProof!: () => void;
  const proofHeld = new Promise<void>((resolve) => { releaseProof = resolve; });
  const readProof = proofSource.readProof.bind(proofSource);
  proofSource.readProof = (async (request: StepUpConsumeRequest) => {
    await proofHeld;
    return readProof(request);
  }) as typeof proofSource.readProof;
  const fencedFlight = post('/api/v1/reactivate', c5.chal.recoveryChallengeId!);
  await new Promise((r) => setTimeout(r, 10));
  broker.invalidateAuthorizations('probe-fence');
  releaseProof();
  const fencedRace = await fencedFlight;
  proofSource.readProof = readProof;
  assert.equal(fencedRace.status, 409);
  assert.equal((await fencedRace.json() as { code: string }).code, 'refused-state-changed');

  await broker.drain();
  clock.advance(5_000);
});

function makeFrozenHarness(overrides: {
  readonly clockQualified?: () => boolean;
  readonly authorityValid?: () => boolean;
  readonly authorityExpiresAtMs?: () => number | null | undefined;
} = {}) {
  const clock = new Clock();
  clock.advance(startMs);
  const jtiStore = createFakeJtiStore(clock);
  const proofSource = new MemoryProofSource();
  const stepUpGate = createStepUpGate({ proofSource, jtiStore, clock });
  const controlState = new InMemoryControlStateStore({
    now: () => clock.now(),
    initial: { brokerGeneration: 1, bootId: 'boot-test', runState: 'running', fencedThroughGeneration: 1 },
  });
  const auditRows: BrokerReceipt[] = [];
  const audit = new BrokerAudit({
    log: () => {}, metric: () => {},
    audit: { isReady: () => true, append: async (r) => { auditRows.push(r); } },
  });
  const broker = new RemoteBroker(clock, audit, {
    stepUpGate,
    durableAudit: true,
    termInBatchMs: 0,
    auditTimeoutMs: 40,
    v1ExpiresAtMs,
    controlState,
    isGenerationConfirmed: () => true,
    barrierComplete: () => true,
  });
  const app = new Hono();
  const siteLogin = createSiteLoginAdapter({
    backend: {
      isAvailable: () => true,
      mount(root, routes) {
        root.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: async (req) =>
        req.headers.get('cookie') === validCookie
          ? {
              siteSessionId: 'site-1',
              expiresAt: startMs + 8 * 3_600_000,
              meshId: 'remote-preprod',
              tenantId: 'sentropic',
              userId: 'owner-1',
              loginJti,
            }
          : null,
    },
    origin,
    cookieName,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    ownerUserId: 'owner-1',
    audit,
    kill: async () => ({ fenced: true, persisted: true, workstationAcked: false, stateGeneration: String(controlState.snapshot().stateGeneration) }),
  });
  siteLogin.mount(app, { path: '/auth', stepUp: { method: 'POST', path: '/auth/step-up' } });
  mountControlRoutes(app, {
    origin,
    meshId: 'remote-preprod',
    tenantId: 'sentropic',
    keyFingerprint,
    uiDistDir: '/nonexistent',
    csp: "default-src 'self'; script-src 'self'",
    audit,
    controlState,
    stepUpGate,
    stepUpCeremony: createStubStepUpCeremonyBackend(),
    recovery: {
      reserveRecoveryChallenge: (id) => broker.reserveRecoveryChallenge(id),
      releaseRecoveryChallenge: (id) => broker.releaseRecoveryChallenge(id),
      completeRecoveryChallenge: (id, outcome) => broker.completeRecoveryChallenge(id, outcome),
      isRecoveryChallengeContended: (id) => broker.isRecoveryChallengeContended(id),
      authorizationFence: () => broker.authorizationFence(),
      refreshConnState: () => broker.refreshConnState(),
      isConnectionLive: (connectionId, siteSessionId) => broker.isConnectionLive(connectionId, siteSessionId),
      redeemStartTicket: (ticket) => broker.redeemStartTicket(ticket),
    },
    isGenerationConfirmed: () => true,
    barrierComplete: () => true,
    ...overrides,
    brokerCaller: () => ({ brokerGeneration: 1, bootId: 'boot-test' }),
    verifyOwnerSession: (req) => siteLogin.verifyOwnerSession(req),
    clock,
  });

  function connectWs() {
    const frames: BrowserFrame[] = [];
    const socket: BrokerSocket<BrowserFrame> = {
      write: (frame) => { frames.push(frame); return true; },
      flush: () => Promise.resolve(),
      close: () => {},
    };
    const conn = broker.connectBrowser({
      siteSessionId: 'site-1',
      expiresAt: startMs + 8 * 3_600_000,
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      userId: 'owner-1',
      loginJti,
    }, socket)!;
    return { conn, frames };
  }

  function mint(op: 'reactivate') {
    const ws = connectWs();
    ws.conn.receive({ t: 'ctl.recover', ch: 0, op });
    const chal = ws.frames.findLast((f) => f.t === 'ctl.recover.state');
    assert.ok(chal && chal.t === 'ctl.recover.state' && chal.state === 'step-up-required' && chal.recoveryChallengeId);
    return { ws, chal };
  }

  const post = (path: string, id: string) => app.fetch(new Request(origin + path, {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ recoveryChallengeId: id }),
  }));

  function putProof(
    jti: string,
    ws: ReturnType<typeof connectWs>,
    chal: { readonly recoveryChallengeId?: string; readonly stateGeneration?: number },
    extra: Partial<StepUpProof> = {},
  ) {
    proofSource.put({
      jti,
      siteSessionId: 'site-1',
      userId: 'owner-1',
      purpose: 'anomaly-step-up',
      targetId: buildRecoveryTargetId('remote-preprod', 'reactivate', ws.conn.connectionId, chal.recoveryChallengeId!, chal.stateGeneration!),
      binding: { kind: 'connection', value: ws.conn.connectionId },
      expiresAtMs: clock.now() + 300_000,
      acr: passkeyFreshAcr,
      amr: ['hwk', 'user', 'mfa'],
      authTime: Math.floor(clock.now() / 1000),
      issuedAtMs: clock.now(),
      meshId: 'remote-preprod',
      tenantId: 'sentropic',
      ...extra,
    });
  }

  return { clock, broker, controlState, proofSource, app, connectWs, mint, post, putProof, auditRows };
}

test('MAJOR-5: every execution refusal maps onto the frozen recovery codes', async () => {
  const h = makeFrozenHarness();
  await h.controlState.restrict('killed', { reason: 'owner-kill' });
  const jtiA = 'aaaaaaaa-1111-4333-8444-5555555555aa';
  const jtiB = 'bbbbbbbb-2222-4333-8444-5555555555bb';

  // No challenge id at all: 409, not 428 — the polling client re-mints.
  const missing = await h.app.fetch(new Request(origin + '/api/v1/reactivate', {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  }));
  assert.equal(missing.status, 409);
  assert.equal((await missing.json() as { code: string }).code, 'refused-state-changed');

  // Unknown challenge id: 409, not 403.
  const unknown = await h.post('/api/v1/reactivate', 'no-such-challenge');
  assert.equal(unknown.status, 409);
  assert.equal((await unknown.json() as { code: string }).code, 'refused-state-changed');

  // Matching proof executes 200; replaying the spent challenge is 409, not 403.
  const c1 = h.mint('reactivate');
  h.putProof(jtiA, c1.ws, c1.chal);
  assert.equal((await h.post('/api/v1/reactivate', c1.chal.recoveryChallengeId!)).status, 200);
  const replay = await h.post('/api/v1/reactivate', c1.chal.recoveryChallengeId!);
  assert.equal(replay.status, 409);
  assert.equal((await replay.json() as { code: string }).code, 'refused-state-changed');

  // A definitive gate refusal (stale proof) is 409, never a raw 403 code.
  await h.controlState.restrict('killed', { reason: 'owner-kill' });
  const c2 = h.mint('reactivate');
  h.putProof(jtiB, c2.ws, c2.chal, { authTime: Math.floor(h.clock.now() / 1000) - 3_600 });
  const expired = await h.post('/api/v1/reactivate', c2.chal.recoveryChallengeId!);
  assert.equal(expired.status, 409);
  assert.equal((await expired.json() as { code: string }).code, 'refused-state-changed');

  await h.broker.drain();
  h.clock.advance(5_000);
});

test('MAJOR-5: a fence move during the CAS republishes the committed state without adding a latch', async () => {
  const h = makeFrozenHarness();
  await h.controlState.restrict('killed', { reason: 'owner-kill' });
  const c = h.mint('reactivate');
  h.putProof(jti1, c.ws, c.chal);
  // Move the authorization fence while the CAS is in flight: step 7 passed,
  // but step 9 must see the move.
  const origPermit = h.controlState.permit.bind(h.controlState);
  h.controlState.permit = (async (...args: Parameters<typeof origPermit>) => {
    const pending = origPermit(...args);
    h.broker.invalidateAuthorizations('probe-fence');
    return pending;
  }) as typeof origPermit;
  const res = await h.post('/api/v1/reactivate', c.chal.recoveryChallengeId!);
  assert.equal(res.status, 200);
  assert.equal((await res.json() as { control: string }).control, 'active');
  assert.equal(h.controlState.snapshot().mode, 'active');
  assertServingAfter(c.ws.frames, c.chal.s);
  await h.broker.drain();
  h.clock.advance(5_000);
});

test('MAJOR-5: execution rechecks AUTHORITY — unqualified clock or invalid authority refuse 503', async () => {
  for (const overrides of [{ clockQualified: () => false }, { authorityValid: () => false }]) {
    const h = makeFrozenHarness(overrides);
    await h.controlState.restrict('killed', { reason: 'owner-kill' });
    const c = h.mint('reactivate');
    h.putProof(jti1, c.ws, c.chal);
    // Challenge issuance evaluates AUTHORITY in full; the execution route
    // re-checks the same terms after every await instead of only the flag.
    const res = await h.post('/api/v1/reactivate', c.chal.recoveryChallengeId!);
    assert.equal(res.status, 503);
    assert.equal((await res.json() as { code: string }).code, 'recovery-unavailable');
    await h.broker.drain();
    h.clock.advance(5_000);
  }
});

test('MINOR-1: step-up start is refused while the pinned key is revoked', async () => {
  const h = makeFrozenHarness();
  await h.controlState.restrict('killed', { reason: 'owner-kill', revokeKeyFingerprint: keyFingerprint });
  const c = h.mint('reactivate');
  const res = await h.app.fetch(new Request(origin + '/auth/step-up/start', {
    method: 'POST',
    headers: { origin, cookie: validCookie, 'content-type': 'application/json' },
    body: JSON.stringify({ startTicket: c.chal.startTicket }),
  }));
  // The ceremony never starts on a revoked key — 400 before the ticket burns.
  // Without the initiation recheck the stub would answer 503 instead.
  assert.equal(res.status, 400);
  assert.equal((await res.json() as { code: string }).code, 'step-up-start-refused');
  await h.broker.drain();
  h.clock.advance(5_000);
});

test('MINOR-2: the phase-1 predicate refuses recovery on a revoked pinned key', async () => {
  const pinned = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  // Control: with the pinned key eligible, the challenge is issued.
  const good = makeBrokerHarness({ pinnedKeyFingerprint: pinned });
  await good.controlState.restrict('killed', { reason: 'owner-kill' });
  const ga = good.connectBrowser();
  ga.conn.receive({ t: 'ctl.recover', ch: 0, op: 'reactivate' });
  const issued = ga.frames.findLast((f) => f.t === 'ctl.recover.state');
  assert.ok(issued && issued.t === 'ctl.recover.state' && issued.state === 'step-up-required' && issued.recoveryChallengeId);
  const drainedGood = good.broker.drain();
  good.clock.advance(5_000);
  await drainedGood;
  // The only delta is the revocation: the challenge is refused.
  const h = makeBrokerHarness({ pinnedKeyFingerprint: pinned });
  await h.controlState.restrict('killed', { reason: 'owner-kill', revokeKeyFingerprint: pinned });
  const a = h.connectBrowser();
  a.conn.receive({ t: 'ctl.recover', ch: 0, op: 'reactivate' });
  const refused = a.frames.findLast((f) => f.t === 'ctl.recover.state');
  assert.ok(refused && refused.t === 'ctl.recover.state');
  assert.equal(refused.state, 'refused');
  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('MAJOR-2: a workstation granted arriving after invalidation installs no lease', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;

  // Mint the challenge and arm the matching proof.
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const chal = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
  assert.ok(chal && chal.t === 'term.ctl.state' && chal.acquireChallengeId);
  const targetId = buildOperateAcquireTargetId('remote-preprod', a.conn.connectionId, chal.acquireChallengeId);
  const nowSec = Math.floor(h.clock.now() / 1000);
  h.proofSource.put({
    jti: jti1,
    siteSessionId: h.session.siteSessionId,
    userId: h.session.userId,
    purpose: 'operate-acquire',
    targetId,
    binding: { kind: 'connection', value: a.conn.connectionId },
    expiresAtMs: h.clock.now() + 300_000,
    authorizationExpiresAtMs: h.session.expiresAt,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: nowSec,
    issuedAtMs: h.clock.now(),
    meshId: h.session.meshId,
    tenantId: h.session.tenantId,
  });
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1);

  // An invalidation lands while the workstation acknowledgement is in flight
  // (grant revoked, ceremony cancelled, fence advanced).
  h.broker.invalidateAuthorizations('probe-revocation');
  h.trunk.receive({
    t: 'term.ctl.state', ch: trunkCh, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    state: 'granted', epoch: 1,
  });
  await new Promise((r) => setTimeout(r, 15));

  // No lease, no fake "in control": the browser, which has no epoch yet, is answered with one
  // refusal that names none, and the workstation epoch is released for the next legitimate acquire.
  assert.equal(a.frames.some((f) => f.t === 'term.ctl.state' && f.state === 'granted'), false);
  const loss = a.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.ok(loss && loss.t === 'term.ctl.state');
  const { reason, epoch } = loss as { reason?: string; epoch?: number };
  assert.deepEqual([loss.state, reason, epoch], ['refused-step-up-required', 'step-up-required', undefined]);
  const release = h.trunkFrames.findLast((f) => f.t === 'term.ctl' && f.action === 'release');
  assert.ok(release && release.t === 'term.ctl');
  assert.equal(release.epoch, 1);

  // The terminal receives nothing: typing is refused and zero bytes forward.
  const before = h.trunkFrames.filter((f) => f.t === 'term.in').length;
  a.conn.receive({
    t: 'term.in', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: Buffer.from('id\n').toString('base64'),
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.in').length, before);
  const ack = a.frames.findLast((f) => f.t === 'term.in.ack');
  assert.ok(ack && ack.t === 'term.in.ack');
  assert.equal(ack.result, 'refused');

  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('r4 M2 / SAT-01: polling before the callback keeps the SAME challenge pending — nothing consumed, no grant, no lease, zero forwards', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  const trunkCh = h.openChannel(a.conn)!;

  // First acquire mints the challenge (acquire-init: no grant, no lease needed).
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const chal = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
  assert.ok(chal && chal.t === 'term.ctl.state' && chal.acquireChallengeId);

  // Poll the same challenge while no proof exists: step-up-pending, SAME id,
  // and the challenge is NOT consumed — repeated polls behave identically.
  for (let i = 0; i < 3; i++) {
    a.conn.receive({
      t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
      action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
    });
    await new Promise((r) => setTimeout(r, 40));
    const pending = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'step-up-pending');
    assert.ok(pending && pending.t === 'term.ctl.state',
      'poll ' + i + ' answers step-up-pending; last frames: ' + JSON.stringify(a.frames.slice(-3)));
    assert.equal(pending.acquireChallengeId, chal.acquireChallengeId, 'the same challenge survives polling');
  }
  assert.deepEqual(h.auditRows.filter(r => r.event === 'step-up-consume-outcome' && r.reason === 'step-up-pending').map(r => r.outcome),
    ['pending', 'pending', 'pending']);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 0,
    'no acquire is forwarded while the proof is pending');
  assert.equal(a.frames.some((f) => f.t === 'term.ctl.state' && f.state === 'granted'), false, 'no grant appears');

  // The callback completes: exactly one consumption succeeds and one grant is installed.
  await h.acquireWithStepUp(a, trunkCh, jti1, 1);
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1);
  assert.equal(a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'granted')?.state, 'granted');

  // Replaying the spent challenge is refused even though the connection now holds a grant.
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  await new Promise((r) => setTimeout(r, 15));
  const replay = a.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.ok(replay && replay.t === 'term.ctl.state');
  assert.notEqual(replay.state, 'granted');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 1,
    'the spent challenge never forwards again');

  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});

test('r4 M2/M8: a proof consumption completing after the ceremony was cancelled installs no grant and forwards nothing', async () => {
  const h = makeBrokerHarness();
  const a = h.connectBrowser();
  h.openChannel(a.conn);

  // Mint the challenge, arm the matching proof, and start the consumption.
  a.conn.receive({ t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1', action: 'acquire' });
  const chal = a.frames.findLast((f) => f.t === 'term.ctl.state' && f.state === 'refused-step-up-required');
  assert.ok(chal && chal.t === 'term.ctl.state' && chal.acquireChallengeId);
  const targetId = buildOperateAcquireTargetId('remote-preprod', a.conn.connectionId, chal.acquireChallengeId);
  h.proofSource.put({
    jti: jti1,
    siteSessionId: h.session.siteSessionId,
    userId: h.session.userId,
    purpose: 'operate-acquire',
    targetId,
    binding: { kind: 'connection', value: a.conn.connectionId },
    expiresAtMs: h.clock.now() + 300_000,
    authorizationExpiresAtMs: h.session.expiresAt,
    acr: passkeyFreshAcr,
    amr: ['hwk', 'user', 'mfa'],
    authTime: Math.floor(h.clock.now() / 1000),
    issuedAtMs: h.clock.now(),
    meshId: h.session.meshId,
    tenantId: h.session.tenantId,
  });
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  // Cancel the ceremony synchronously (M8 restrictive transition) while the
  // consumption is still in flight.
  h.broker.invalidateAuthorizations('killed');
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(a.frames.some((f) => f.t === 'term.ctl.state' && f.state === 'granted'), false,
    'a cancelled ceremony never installs a grant, even when its proof was durably consumed');
  assert.equal(h.trunkFrames.filter((f) => f.t === 'term.ctl' && f.action === 'acquire').length, 0,
    'nothing is forwarded after cancellation');

  // The cancelled challenge is terminal: a retry is refused and mints a fresh one.
  a.conn.receive({
    t: 'term.ctl', ch: 2, sid: 'sess-1', generation: 1, incarnation: 'inc-1',
    action: 'acquire', acquireChallengeId: chal.acquireChallengeId,
  });
  await new Promise((r) => setTimeout(r, 15));
  const retry = a.frames.findLast((f) => f.t === 'term.ctl.state');
  assert.ok(retry && retry.t === 'term.ctl.state');
  assert.notEqual(retry.state, 'granted');
  assert.notEqual(retry.acquireChallengeId, chal.acquireChallengeId,
    'the cancelled challenge is never revived; a fresh ceremony is issued');

  const drained = h.broker.drain();
  h.clock.advance(5_000);
  await drained;
});
for (const race of ['kill', 'quarantine', 'expiry', 'takeover', 'opt-out', 'revision', 'PTY']) {
  test('chat rechecks the live controller after audit during ' + race, async () => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const h = makeBrokerHarness({
      auditTimeoutMs: 1000,
      async beforeAppend(row) {
        if (row.event === 'sx-input-intent') {
          writing.resolve();
          await release.promise;
        }
      },
    });
    const client = h.connectBrowser();
    const ch = h.openChannel(client.conn)!;
    const opened = client.frames.find(f => f.t === 'term.opened')!;
    const view = h.broker.resolveChatView(h.session, opened.chatViewRef, 'sess-1')!;
    // As the composition root does at bootstrap: the workstation has room to send the receipt.
    assert.ok(h.broker.watchChat(view, { onEvent() {}, onUnavailable() {}, onClose() {} }));
    let current = true;
    let sent = 0;
    const command = {
      payload: { t: 'sx.input' as const, inputId: '1:abcdefgh12345678', text: 'literal' },
      epoch: 1, byteCount: 105, current: () => current,
      dispatch(mapped: number, finish: (result: 'applied') => void) {
        assert.equal(mapped, ch);
        assert.equal(h.trunkFrames.some(f => f.t === 'term.in'), false);
        sent++;
        finish('applied');
        return () => assert.fail('unexpected loss');
      },
    };
    assert.equal(await h.broker.mutateChat(h.session, view, command), 403);
    await h.acquireWithStepUp(client, ch, jti1, 1);
    assert.equal(await h.broker.mutateChat(h.session, view, { ...command, epoch: 2 }), 403);
    assert.equal(await h.broker.mutateChat(h.session, view, { ...command, byteCount: 8193 }), 413);
    const pending = h.broker.mutateChat(h.session, view, command);
    await writing.promise;
    switch (race) {
      case 'kill': h.broker.killAll(); break;
      case 'quarantine': await h.controlState.restrict('quarantined'); break;
      case 'expiry': h.clock.advance(15 * 60_000); break;
      case 'takeover':
        h.trunk.receive({ t: 'term.ctl.state', ch, sid: view.sid, generation: 1,
          incarnation: 'inc-1', state: 'taken-back', epoch: 1 });
        break;
      case 'opt-out': h.broker.revokeShare(view.sid); break;
      case 'revision': current = false; break;
      case 'PTY':
        client.conn.receive({ t: 'term.in', ch: 2, sid: view.sid, generation: 1, incarnation: 'inc-1',
          epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: 'YQ==' });
        await new Promise(r => setImmediate(r));
        assert.equal(h.auditRows.some(r => r.event === 'term-in-intent'), false);
    }
    release.resolve();
    assert.equal(await pending, race === 'PTY' ? 202 : 409);
    await new Promise(r => setImmediate(r));
    assert.equal(sent, race === 'PTY' ? 1 : 0);
    assert.deepEqual(h.trunkFrames.filter(f => f.t === 'sx.input'),
      sent ? [{ ...command.payload, ch, sid: view.sid }] : []);
    assert.equal(h.trunkFrames.filter(f => f.t === 'term.in').length, sent);
    const intent = h.auditRows.find(r => r.event === 'sx-input-intent');
    assert.ok(intent?.opId);
    const result = h.auditRows.find(r => r.opId === intent.opId && r.phase === 'outcome');
    assert.equal(result?.outcome, sent ? 'applied' : 'refused');
  });
}
import { sxWireVectors, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import { mountChatCommands } from '../src/server/chat-command-routes.ts';
import { mountChatRoutes } from '../src/server/chat-routes.ts';
import { chatStream } from '../src/server/chat-stream.ts';
import { ChatViews } from '../src/chat/views.ts';
import { createCommands } from '../src/chat/commands.ts';
import { VolatileCommands } from '../src/chat/reservations.ts';
import { deliveries } from '../src/chat/delivery.ts';

async function controlledChat() {
  const h = makeBrokerHarness();
  const client = h.connectBrowser();
  const ch = h.openChannel(client.conn)!;
  const ref = client.frames.find(f => f.t === 'term.opened')!.chatViewRef;
  await h.acquireWithStepUp(client, ch, jti1, 1);
  const app = new Hono();
  const views = new ChatViews();
  const store = new VolatileCommands();
  const { broker, clock } = h;
  const common = { views, origin, verifyOwnerSession: async () => h.session,
    resolveChatView: broker.resolveChatView.bind(broker) };
  mountChatRoutes(app, {
    ...common, now: clock.now, stream: reader => chatStream(reader, clock),
    receipts: view => store.receipts(view, clock.now()),
    start(_, view, feed) {
      feed.controllerEpoch = () => broker.chatControllerEpoch(view);
      return broker.watchChat(view, { onEvent: event => feed.accept(event, clock.now()),
        onClose: () => feed.close(), onUnavailable: () => feed.unavailable('unsupported') });
    },
  });
  mountChatCommands(app, { ...common, submit: createCommands(clock, store, broker, deliveries(clock, store)) });
  return { h, clock, ch, app, ref };
}

test('the broker refuses persistent permissions even from a current controller', async () => {
  const { h, ref } = await controlledChat();
  const view = h.broker.resolveChatView(h.session, ref, 'sess-1')!;
  assert.ok(view);
  const status = await h.broker.mutateChat(h.session, view, {
    payload: { t: 'sx.permission', requestId: 'native-alias', argsDigest: 'b'.repeat(64), decision: 'allow-always' },
    epoch: 1, byteCount: 180, current: () => true, dispatch: () => assert.fail('unexpected dispatch'),
  });
  assert.equal(status, 409);
  assert.equal(h.auditRows.some(row => row.event.startsWith('sx-')), false);
  assert.equal(h.trunkFrames.some(frame => frame.t === 'sx.permission'), false);
});

test('HTTP to the controlled trunk and back through native delivery, SSE, bootstrap and audit', async () => {
  const { h, clock, ch, app, ref } = await controlledChat();
  const base = '/api/v1/chat/sessions/sess-1/';
  const headers = { origin, 'X-Remote-View': ref, 'X-Remote-Epoch': '1', 'X-Remote-Revision': '1',
    'X-Remote-Server-Tool-Approval': '1', 'Content-Type': 'application/json' };
  const post = (path: string, key: string, body: object) => app.request(path, {
    headers: { ...headers, 'Idempotency-Key': key }, body: JSON.stringify(body), method: 'POST',
  });
  const bootstrap = async () => (await app.request(base + 'bootstrap', { headers })).json();
  await bootstrap();
  let seq = 0;
  function send(payload: object) {
    const frame = { ...sxWireVectors().nodeToApp[0], ch, sid: 'sess-1', payload, s: seq, cliSeq: ++seq };
    h.trunk.receive(frame, trunkRecordJcsBytes(frame).length);
  }
  send(sxWireVectors().nodeToApp[0].payload);
  const { cursor } = await bootstrap();
  const stream = await app.request(base + 'stream', { headers: { ...headers, 'Last-Event-ID': cursor } });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const next = async () => new TextDecoder().decode((await reader.read()).value);
  assert.match(await next(), /stream_ready/);
  const inputId = '1:8ac03eba-41d1-4541-92c7-68f1cd409b35';
  const content = '  ask 🌏  ';
  assert.equal((await post(base + 'messages', inputId, { content })).status, 202);
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'sx.input'),
    [{ t: 'sx.input', ch, sid: 'sess-1', text: content, inputId }]);
  send({ turnId: 'view:receipt', sequence: 1, data: { status: 'delivery',
    metadata: { inputId, disposition: 'applied', reason: 'ok' } } });
  assert.match(await next(), /applied/);
  const argsDigest = 'b'.repeat(64);
  const request = { displayId: 'display', requestId: 'native-alias', argsDigest, toolCallId: 'call',
    toolName: 'edit', target: 'target', detail: 'file', expiresAt: clock.now() + 60_000, scope: 'file' };
  send({ turnId: 'turn', sequence: 1, data: { status: 'approval_required', metadata: request } });
  const shown = await next();
  assert.doesNotMatch(shown, /native-alias/);
  const { approvalId } = (await bootstrap()).events.at(-1).data;
  assert.match(approvalId, /^[A-Za-z0-9_-]{32}$/);
  assert.ok(shown.includes(approvalId), 'the stream gives the handle of this view');
  // The page keeps reading, as its reader loop does: the site knows the card was read.
  const reading = next();
  // A page from before the answers route posts to the older address: nothing leaves.
  const older = '/api/v1/chat/messages/turn/approvals/' + approvalId;
  assert.equal((await post(older, '1:permission-0123456789abcdef', { decision: 'allow-once', argsDigest })).status, 400);
  assert.equal(h.trunkFrames.some(f => f.t === 'sx.permission'), false);
  const answer = await post(base + 'answers', '1:permission-0123456789abcdef', { approvalId, decision: 'allow-once', argsDigest });
  assert.deepEqual([answer.status, await answer.json()], [202, { approvalId, disposition: 'pending' }]);
  // The site adds the epoch of the controller and the earlier end of its grant and lease.
  assert.deepEqual(h.trunkFrames.filter(f => f.t === 'sx.permission'), [{ t: 'sx.permission', ch, sid: 'sess-1',
    requestId: 'native-alias', argsDigest, decision: 'allow', epoch: 1, grantExpiresAtMs: startMs + 7_200_000 - 2_000 }]);
  assert.match(await reading, /"state":"approval_offers","approvalIds":\[\]/, 'the sent handle leaves the page');
  send({ turnId: 'view:answer', sequence: 1, data: { status: 'delivery',
    metadata: { requestId: 'native-alias', disposition: 'applied', reason: 'taken' } } });
  const receipt = await next();
  assert.match(receipt, /applied/);
  assert.ok(receipt.includes(approvalId) && !receipt.includes('native-alias'));
  await reader.cancel();
  assert.deepEqual(h.auditRows.filter(row => row.event.startsWith('sx-')).map(row => [row.event, row.outcome]),
    [['sx-input-intent', undefined], ['sx-input-outcome', 'applied'], ['sx-permission-intent', undefined], ['sx-permission-outcome', 'applied']]);
  assert.doesNotMatch(JSON.stringify(h.auditRows), new RegExp('native-alias|ask 🌏|bbbbbbbbbb|' + approvalId));
});

import { mountRemote } from '../src/ui/catalogue/index.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

test('mobile UI through HTTP and the controlled broker keeps a permission on the workstation', async t => {
  const { h, app, ref, ch } = await controlledChat();
  const f = browserFixture();
  const sid = 'sess-1';
  const ui = mountRemote(f.root, { ...f, fetchImpl: async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    return app.request(String(path), { ...init, headers });
  } });
  t.after(async () => { ui.dispose(); await f.window.happyDOM.close(); });
  const paint = () => new Promise<void>(resolve => setImmediate(() => f.window.requestAnimationFrame(() => resolve())));
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 's', [{ ...work, sid }]));
  socket.emit(snapshotEnd(2, 'desk', 's'));
  button(f.root, work.name!).click();
  socket.emit({ ...opened, sid, chatViewRef: ref });
  button(f.root, 'Take control').click();
  socket.emit({ ...address, sid, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  await paint();
  const { nodeToApp } = sxWireVectors();
  let seq = 0;
  function emit(row: object) {
    const frame = { ...nodeToApp[0], ...row, ch, sid, s: seq, cliSeq: ++seq };
    h.trunk.receive(frame, trunkRecordJcsBytes(frame).length);
  }
  function status(turnId: string, sequence: number, status: string, metadata: object) {
    emit({ payload: { turnId, sequence, data: { status, metadata } } });
  }
  emit(nodeToApp[0]);
  await paint();
  const input = f.root.querySelector<HTMLTextAreaElement>('st-chat-composer textarea')!;
  const text = '  Check the build 🌐  ';
  input.value = text;
  input.dispatchEvent(new f.window.Event('input'));
  button(f.root, 'Send message').click();
  await paint();
  const writes = h.trunkFrames.filter(frame => frame.t === 'sx.input');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].text, text);
  assert.equal(input.value, text);
  status('a', 1, 'user_message', { inputId: writes[0].inputId, text, messageId: 'u' });
  for (const event of nodeToApp.slice(2, 6)) emit(event);
  // The first turns show together, after a moment of quiet.
  await new Promise(resolve => setTimeout(resolve, QUIET_MS + 20));
  await paint();
  assert.equal(input.value, '');
  assert.equal(f.root.querySelector('[data-role=user] p')?.textContent, text);
  assert.equal(f.root.querySelector('[data-role=assistant] p')?.textContent, 'é🌐');
  f.root.querySelector<HTMLButtonElement>('st-chat-thread button[aria-expanded]')!.click();
  assert.equal([...f.root.querySelectorAll('st-chat-thread pre')].at(-1)?.textContent, 'ok', 'the result of the tool opens under its line');
  const metadata = { displayId: 'card', requestId: 'native', argsDigest: 'a'.repeat(64), toolCallId: 'c',
    toolName: 'edit', target: 'README', detail: 'Update documentation', scope: 'file', expiresAt: Date.now() + 60000 };
  status('a', 6, 'approval_required', metadata);
  await paint();
  const card = f.root.querySelector('.st-chatPermission')!;
  assert.deepEqual([...card.querySelectorAll('button')].map(({ textContent }) => textContent), ['Answer in the terminal']);
  card.dispatchEvent(new f.window.CustomEvent('st-permission-choice', {
    bubbles: true, detail: { approvalId: 'any', toolCallId: 'c', value: 'allow' },
  }));
  await paint();
  assert.equal(h.trunkFrames.some(frame => frame.t === 'sx.permission'), false);
  status('a', 7, 'approval_resolved', { displayId: 'card', outcome: 'deny' });
  await paint();
  assert.ok(!f.root.querySelector('.st-chatPermission'), 'the request goes once it is answered, and says nothing of the decision');
  assert.equal(f.surfaces.length, 1);
  assert.deepEqual(h.auditRows.filter(r => r.event.startsWith('sx-')).map(r => r.outcome), [undefined, 'applied']);
});

test('mobile UI through HTTP and the controlled broker answers a command once, and only its receipt settles it', async t => {
  const { h, app, ref, ch } = await controlledChat();
  const f = browserFixture();
  // All that is drawn is in sight: a card is answered only on a screen where the person sees it.
  f.window.IntersectionObserver = class {
    observe: (target: unknown) => void;
    constructor(run: any) { this.observe = (target) => run([{ target, isIntersecting: true, intersectionRatio: 1, time: performance.now() }]); }
    unobserve() {}
    disconnect() {}
  } as any;
  const sid = 'sess-1';
  const posts: string[] = [];
  const ui = mountRemote(f.root, { ...f, fetchImpl: async (path, init) => {
    const headers = new Headers(init?.headers);
    headers.set('origin', origin);
    if (init?.method === 'POST') posts.push(String(path));
    return app.request(String(path), { ...init, headers });
  } });
  t.after(async () => { ui.dispose(); await f.window.happyDOM.close(); });
  const paint = () => new Promise<void>(resolve => setImmediate(() => f.window.requestAnimationFrame(() => resolve())));
  const quiet = async () => { await new Promise(resolve => setTimeout(resolve, QUIET_MS + 20)); await paint(); };
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 's', [{ ...work, sid }]));
  socket.emit(snapshotEnd(2, 'desk', 's'));
  button(f.root, work.name!).click();
  socket.emit({ ...opened, sid, chatViewRef: ref });
  button(f.root, 'Take control').click();
  socket.emit({ ...address, sid, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  await paint();
  const { nodeToApp } = sxWireVectors();
  let seq = 0;
  function emit(row: object) {
    const frame = { ...nodeToApp[0], ...row, ch, sid, s: seq, cliSeq: ++seq };
    h.trunk.receive(frame, trunkRecordJcsBytes(frame).length);
  }
  const status = (turnId: string, sequence: number, status: string, metadata: object) =>
    emit({ payload: { turnId, sequence, data: { status, metadata } } });
  emit(nodeToApp[0]);
  const target = JSON.stringify({ command: "printf 'once\\n' >> proof.txt", description: 'Append one line' });
  const argsDigest = 'c'.repeat(64);
  status('a', 1, 'started', {});
  status('a', 2, 'approval_required', { displayId: 'card', requestId: 'native', argsDigest, toolCallId: 'c', toolName: 'Bash',
    target, detail: 'Append one line', scope: 'printf', expiresAt: Date.now() + 60_000 });
  await quiet();
  const card = () => f.root.querySelector('.st-chatPermission')!;
  const labels = [...card().querySelectorAll('button')].map(({ textContent }) => textContent);
  assert.ok(labels.includes('Yes, this time') && labels.includes('No'), labels.join(', '));
  // A finger comes down and up once the card is no longer new: twice on Yes, then on No. One answer leaves.
  const tap = (name: string) => {
    for (const [type, detail] of [['pointerdown', 0], ['click', 1]] as const) {
      button(card(), name).dispatchEvent(new f.window.MouseEvent(type, { bubbles: true, detail }) as unknown as Event);
    }
  };
  await new Promise(resolve => setTimeout(resolve, 750));
  // Only a card on a screen where the person sees it is answered: behind the terminal, a tap sends nothing.
  tap('Yes, this time');
  await quiet();
  assert.deepEqual(posts.filter(path => path.endsWith('/answers')), []);
  button(f.root, 'Conversation').click();
  await paint();
  for (const name of ['Yes, this time', 'Yes, this time', 'No']) tap(name);
  await quiet();
  assert.deepEqual(posts.filter(path => path.endsWith('/answers')), [`/api/v1/chat/sessions/${sid}/answers`]);
  assert.deepEqual(h.trunkFrames.filter(frame => frame.t === 'sx.permission'), [{ t: 'sx.permission', ch, sid,
    requestId: 'native', argsDigest, decision: 'allow', epoch: 1, grantExpiresAtMs: startMs + 7_200_000 - 2_000 }]);
  assert.match(card().textContent!, /Sent…/);
  // A receipt for another request settles nothing; the receipt of this one does.
  status('view:other', 1, 'delivery', { requestId: 'other', disposition: 'refused', reason: 'stale-request' });
  await quiet();
  assert.match(card().textContent!, /Sent…/);
  status('view:receipt', 1, 'delivery', { requestId: 'native', disposition: 'applied', reason: 'taken' });
  await quiet();
  assert.match(card().textContent!, /Answer handed to Codex\./);
  status('a', 3, 'approval_resolved', { displayId: 'card', outcome: 'allow' });
  await quiet();
  assert.equal(h.trunkFrames.filter(frame => frame.t === 'sx.permission').length, 1);
  assert.deepEqual(h.auditRows.filter(r => r.event.startsWith('sx-permission')).map(r => r.outcome), [undefined, 'applied']);
});
