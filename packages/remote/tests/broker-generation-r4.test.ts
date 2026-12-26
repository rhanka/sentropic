import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  brokerAdvanceWatermarkSql,
  brokerAuthBootCapMs,
  brokerAuthGuardMs,
  brokerClaimSql, predecessorSql,
  brokerHeartbeatSql,
  brokerLeaseTtlMs,
  createBrokerGeneration,
  predecessorBarrierMs,
} from '../src/server/broker-generation.ts';
import type { BrokerGenerationPool } from '../src/server/broker-generation.ts';
import type { QualifiedClockSample } from '../src/server/qualified-clock.ts';
import { Clock } from './fixtures/broker/scenario.ts';

const startMs = Date.parse('2026-12-07T12:00:00.000Z');
const v1ExpiresAtMs = Date.parse('2026-12-21T00:00:00.000Z');

function controllableClock(initial: QualifiedClockSample | null | (() => QualifiedClockSample | null)) {
  let current: QualifiedClockSample | null | (() => QualifiedClockSample | null) = initial;
  return {
    sample: () => (typeof current === 'function' ? current() : current),
    set(sample: QualifiedClockSample | null | (() => QualifiedClockSample | null)) { current = sample; },
  };
}

const sample = (bootTimeMs: number, utcMs: number, bound = 100): QualifiedClockSample =>
  ({ bootTimeMs, utcMs, utcErrorBoundMs: bound });

interface GenRow {
  broker_generation: number;
  boot_id: string | null;
  killed: boolean;
  quarantined: boolean;
  recovery_required: boolean;
  overlap_observed: boolean;
  revoked_node_fingerprints: string[];
  state_generation: number;
  fenced_through_generation: number;
  run_state: 'running' | 'clean';
}

function createPool() {
  const row: GenRow = {
    broker_generation: 0, boot_id: null, killed: false, quarantined: false,
    recovery_required: false, overlap_observed: false, revoked_node_fingerprints: [],
    state_generation: 0, fenced_through_generation: 0, run_state: 'clean',
  };
  const queries: { sql: string; values: unknown[] }[] = [];
  let fail = false;
  let heartbeatRows = 1;
  /** When set, heartbeat queries wait for this resolver before answering. */
  let holdHeartbeat: (() => void) | undefined;
  const pool: BrokerGenerationPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      queries.push({ sql, values });
      if (fail) throw new Error('pg down');
      if (sql === predecessorSql) return { rows: [{ broker_generation: row.broker_generation }] };
      if (sql === brokerClaimSql) {
        row.broker_generation += 1;
        row.boot_id = values[0] as string;
        row.recovery_required = false;
        row.run_state = 'running';
        row.state_generation += 1;
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql === brokerHeartbeatSql) {
        if (holdHeartbeat) await new Promise<void>((r) => { const prev = holdHeartbeat; holdHeartbeat = () => { prev?.(); r(); }; });
        if (heartbeatRows === 0 || row.broker_generation !== Number(values[0]) || row.boot_id !== values[1]) {
          return { rows: [], rowCount: 0 };
        }
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql === brokerAdvanceWatermarkSql) {
        if (row.broker_generation === Number(values[0]) && row.boot_id === values[1] && row.run_state === 'running') {
          row.fenced_through_generation = Math.max(row.fenced_through_generation, Number(values[2]) - 1);
          return { rows: [{ ...row }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as BrokerGenerationPool['query'],
  };
  return {
    pool, row, queries,
    setFail: (v: boolean) => { fail = v; },
    setHeartbeatRows: (v: number) => { heartbeatRows = v; },
    holdNextHeartbeat: () => { holdHeartbeat = () => {}; },
    releaseHeartbeat: () => { const h = holdHeartbeat; holdHeartbeat = undefined; h?.(); },
  };
}

test('r4 §4.3.9: the claim installs a request-anchored authority window (6 s minus guard, boot cap 5 900 ms)', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000, barrierMs: predecessorBarrierMs,
  });
  const claim = await gen.claim();
  assert.equal(claim.kind, 'claimed');
  const expected = Math.floor(startMs - 100 + brokerLeaseTtlMs - brokerAuthGuardMs);
  const st = gen.state();
  assert.equal(st.authorityExpiresAtMs, Math.min(v1ExpiresAtMs, expected));
  assert.equal(st.authorityBootDeadline, 1_000 + brokerAuthBootCapMs);
  assert.equal(st.barrierPending, true, 'the data plane stays closed during the barrier');
  assert.equal(gen.barrierComplete(), false);
  assert.equal(gen.authorityValid(), true);
  await gen.close();
});

test('r4 §4.3.9 M3: a delayed heartbeat response cannot renew authority from its receipt time', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  // Request sample at utc startMs, boot 1_000.
  const qc = controllableClock(sample(1_000, startMs, 100));
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
  });
  await gen.claim();
  gen.start();
  clock.advance(2_000); // first heartbeat fires at +2 s
  await new Promise((r) => setTimeout(r, 10));
  const requestAnchored = Math.floor(startMs - 100 + brokerLeaseTtlMs - brokerAuthGuardMs);
  // The first heartbeat's response installs the REQUEST-anchored window.
  assert.equal(gen.state().authorityExpiresAtMs, requestAnchored);
  // Hold the NEXT heartbeat, then move both clocks far past the anchored window.
  fake.holdNextHeartbeat();
  clock.advance(2_000); // second heartbeat request submitted now, response held
  await new Promise((r) => setTimeout(r, 10));
  clock.advance(10_000);
  qc.set(sample(11_000, startMs + 16_000, 100));
  fake.setFail(true); // No fresh confirmation from the retry, only the held answer.
  fake.releaseHeartbeat();
  await new Promise((r) => setTimeout(r, 10));
  // Retire the expired window even if the response beats the watchdog.
  assert.equal(gen.state().authorityExpiresAtMs, null, 'never re-anchored at receipt time');
  assert.equal(gen.authorityValid(), false, 'the expired window is not valid');
  assert.equal(gen.isConfirmed(), false, 'a stale response cannot reopen the site');
  await gen.close();
});

test('the heartbeat budget expires on monotonic time even if UTC steps back before the timer fires', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  let elapsed = 0;
  const fake = createPool();
  const gen = createBrokerGeneration({
    pool: fake.pool, clock: Object.assign(clock, { monotonicMs: () => elapsed }),
    qualifiedClock: { sample: () => sample(elapsed, clock.now()) }, v1ExpiresAtMs,
  });
  await gen.claim();
  gen.start();
  fake.holdNextHeartbeat();
  elapsed = 2_000;
  clock.advance(2_000);
  await new Promise(r => setImmediate(r));
  // The overdue socket callback wins the event loop race with the timer.
  elapsed += 1_500;
  clock.advance(-500);
  fake.setFail(true);
  fake.releaseHeartbeat();
  await new Promise(r => setImmediate(r));
  assert.equal(fake.queries.filter(q => q.sql === brokerHeartbeatSql).length, 2);
  assert.equal(gen.isConfirmed(), false);
  await gen.close();
});

test('a query-only renewal can update status but cannot reconfirm held observations', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const rows: boolean[][] = [];
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: { sample: () => sample(clock.now() - startMs, clock.now()) },
    hooks: {
      onGenerationLost() {}, onSuperseded() {}, needsReconfirmation: () => true,
      onHeartbeatRow: (_row, locked, restored) => rows.push([locked, restored]),
    },
  });
  await gen.claim();
  gen.start();
  fake.setFail(true);
  clock.advance(2_000);
  await new Promise(r => setImmediate(r));
  assert.equal(gen.isConfirmed(), false);
  fake.setFail(false);
  clock.advance(2_000);
  await new Promise(r => setImmediate(r));
  assert.deepEqual(rows.at(-1), [false, true]);
  await gen.close();
});

test('two full heartbeat attempts fit even after a slow renewal at maximum clock uncertainty', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: { sample: () => sample(clock.now() - startMs, clock.now(), 250) },
  });
  await gen.claim();
  gen.start();
  const tick = async (ms: number) => { clock.advance(ms); await new Promise(r => setImmediate(r)); };
  const requests = () => fake.queries.filter(q => q.sql === brokerHeartbeatSql);
  fake.holdNextHeartbeat();
  await tick(2_000);
  await tick(1_499);
  fake.releaseHeartbeat();
  await tick(0);
  assert.equal(gen.state().authorityBootDeadline, 2_000 + brokerAuthBootCapMs);
  fake.holdNextHeartbeat();
  await tick(501);
  assert.equal(requests().length, 2, 'the next request starts two seconds after the last request');
  await tick(1_500);
  assert.equal(requests().length, 3);
  assert.deepEqual(requests()[2].values, requests()[1].values);
  await tick(1_499);
  assert.equal(gen.authorityValid(), true, 'the old window still holds through the second attempt');
  fake.releaseHeartbeat();
  await tick(0);
  assert.equal(gen.state().authorityBootDeadline, 5_500 + brokerAuthBootCapMs);
  await gen.close();
});

test('r4 §4.3.9 M3: heartbeat RETURNING * merges a restrictive row written by another broker', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const rows: unknown[] = [];
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => {}, onGenerationLost: () => {},
      onHeartbeatRow: (row) => rows.push(row),
    },
  });
  await gen.claim();
  gen.start();
  // Another broker wrote a kill between heartbeats.
  fake.row.killed = true;
  fake.row.state_generation += 1;
  clock.advance(2_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rows.length >= 1, true);
  const last = rows.at(-1) as { killed?: boolean; state_generation?: number };
  assert.equal(last.killed, true, 'the full row carried the other broker\'s restriction');
  assert.equal(gen.state().stateGeneration, fake.row.state_generation);
  await gen.close();
});

test('r4 §4.3.9 M3: the predecessor barrier waits 7 s on the boot clock, then advances the watermark', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const events: string[] = [];
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000, barrierMs: predecessorBarrierMs,
    hooks: {
      onSuperseded: () => events.push('superseded'),
      onGenerationLost: () => events.push('lost'),
      onBarrierComplete: (w) => events.push('barrier:' + w),
    },
  });
  const claim = await gen.claim();
  assert.equal(claim.kind, 'claimed');
  const mine = claim.kind === 'claimed' ? claim.claim.brokerGeneration : 0;
  gen.start();
  const tick = async (ms: number) => { clock.advance(ms); await new Promise((r) => setTimeout(r, 10)); };
  // Lockstep qualified clock: boot and UTC advance together with the test clock.
  qc.set(() => sample(1_000 + (clock.now() - startMs), clock.now(), 100));
  // The barrier deadline was anchored at claim receipt: boot 1_000 + 7_000.
  // 6.9 s of boot time: not yet.
  await tick(6_900);
  assert.equal(gen.barrierComplete(), false);
  assert.equal(fake.queries.some((q) => q.sql === brokerAdvanceWatermarkSql), false, 'no watermark before the barrier');
  // Past 7 s of boot time: the watermark advance commits fenced_through = mine - 1.
  await tick(1_600); // cross a watchdog tick past boot 8_000
  const watermark = fake.queries.find((q) => q.sql === brokerAdvanceWatermarkSql);
  assert.ok(watermark, 'watermark advanced after the barrier');
  assert.equal(fake.row.fenced_through_generation, mine - 1);
  assert.equal(gen.barrierComplete(), true);
  assert.ok(events.includes('barrier:' + (mine - 1)), 'barrier completion announced with the watermark');
  await gen.close();
});

test('r4 §4.3.9 M5: losing clock qualification during the barrier restarts the wait, fenced throughout', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000, barrierMs: predecessorBarrierMs,
  });
  await gen.claim();
  gen.start();
  const tick = async (ms: number) => { clock.advance(ms); await new Promise((r) => setTimeout(r, 10)); };
  qc.set(sample(1_000 + 6_500, startMs + 6_500, 100));
  await tick(6_500);
  assert.equal(gen.barrierComplete(), false);
  // Qualification lost mid-wait: no completion from an uncertain sample.
  qc.set(null);
  await tick(2_000);
  assert.equal(gen.barrierComplete(), false);
  assert.equal(gen.state().clockUnqualified, true);
  assert.equal(fake.queries.some((q) => q.sql === brokerAdvanceWatermarkSql), false);
  // A fresh qualified sample restarts the conservative wait from that sample.
  qc.set(sample(20_000, startMs + 8_500, 100));
  await tick(1_600);
  assert.equal(gen.barrierComplete(), false, 'wait restarted from the new sample, not certified from the old one');
  qc.set(sample(20_000 + predecessorBarrierMs + 100, startMs + 10_200 + predecessorBarrierMs, 100));
  await tick(predecessorBarrierMs + 1_600);
  assert.equal(gen.barrierComplete(), true);
  await gen.close();
});

test('r4 §4.3.9: authority expiry on the boot-time cap fires onAuthorityExpired exactly once', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const events: string[] = [];
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => events.push('superseded'),
      onGenerationLost: () => events.push('lost'),
      onAuthorityExpired: () => events.push('authority-expired'),
    },
  });
  await gen.claim();
  gen.start();
  assert.equal(gen.authorityValid(), true);
  // PostgreSQL goes down: no heartbeat can renew, and the request-anchored
  // window from the claim (boot cap 1_000 + 5_900) expires on the boot clock.
  fake.setFail(true);
  qc.set(sample(1_000 + 6_000, startMs + 6_000, 100));
  clock.advance(6_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gen.authorityValid(), false);
  assert.equal(events.filter((e) => e === 'authority-expired').length, 1, 'announced exactly once');
  clock.advance(2_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(events.filter((e) => e === 'authority-expired').length, 1, 'never re-announced');
  await gen.close();
});

test('R2 fix2 B1: authority clamped to the timebox reports hardExpiry in the bound window', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const infos: ({ readonly hardExpiry: boolean } | undefined)[] = [];
  const v1 = startMs + 5_000;
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs: v1,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => {},
      onGenerationLost: () => {},
      onAuthorityExpired: (info?: { readonly hardExpiry: boolean }) => { infos.push(info); },
    },
  });
  await gen.claim();
  assert.equal(gen.state().authorityExpiresAtMs, v1, 'the window is clamped to the timebox ceiling');
  // Offset the watchdog phase by 400 ms so a tick lands exactly at v1-100,
  // strictly inside [v1-utcErrorBoundMs, v1) (m3-r2).
  clock.advance(400);
  qc.set(() => sample(1_000 + (clock.now() - startMs), clock.now(), 100));
  gen.start();
  clock.advance(4_100);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(infos, [], 'utcUpper is still before v1 at +4.5 s');
  // Watchdog tick at v1-100: utcUpper reaches v1 while the boot cap holds.
  clock.advance(400);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clock.now(), v1 - 100, 'the tick fires inside [v1-100, v1), not past v1');
  assert.deepEqual(infos, [{ hardExpiry: true, reason: 'clock' }]);
  clock.advance(3_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(infos.length, 1, 'announced exactly once');
  await gen.close();
});

test('R2 fix3 m1-r2: a heartbeat inside the bound window does not re-confirm clamped authority', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const infos: ({ readonly hardExpiry: boolean } | undefined)[] = [];
  const v1 = startMs + 5_000;
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs: v1,
    heartbeatMs: 2_450, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => {},
      onGenerationLost: () => {},
      onAuthorityExpired: (info?: { readonly hardExpiry: boolean }) => { infos.push(info); },
    },
  });
  await gen.claim();
  assert.equal(gen.state().authorityExpiresAtMs, v1, 'the window is clamped to the timebox ceiling');
  qc.set(() => sample(1_000 + (clock.now() - startMs), clock.now(), 100));
  gen.start();
  // First heartbeat at +2_450 installs normally; the second lands at
  // v1-100 (= start+4_900) inside [v1-utcErrorBoundMs, v1): its utcUpper
  // reaches the clamped expiry, so it must not re-confirm authority.
  clock.advance(2_450);
  await new Promise((r) => setTimeout(r, 10));
  clock.advance(2_450);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clock.now(), v1 - 100);
  assert.equal(gen.state().confirmed, false, 'the in-window heartbeat must not set confirmed');
  // The watchdog then announces hard expiry exactly once.
  clock.advance(1_500);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(infos, [{ hardExpiry: true, reason: 'clock' }]);
  clock.advance(3_000);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(infos.length, 1, 'announced exactly once, never re-confirmed');
  await gen.close();
});

test('MINOR-4: the heartbeat hook observes the fresh authority window', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const seen: (number | null)[] = [];
  let gen: ReturnType<typeof createBrokerGeneration>;
  gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => {},
      onGenerationLost: () => {},
      onHeartbeatRow: () => { seen.push(gen.state().authorityExpiresAtMs); },
    },
  });
  await gen.claim();
  gen.start();
  // Lockstep qualified clock: the first heartbeat's request sample is 2 s
  // after the claim's.
  qc.set(() => sample(1_000 + (clock.now() - startMs), clock.now(), 100));
  clock.advance(2_000);
  await new Promise((r) => setTimeout(r, 10));
  // The claim installed W0; the heartbeat must present W1 anchored at its own
  // request sample — not W0 lagging one beat behind.
  const w0 = Math.floor(startMs - 100 + brokerLeaseTtlMs - brokerAuthGuardMs);
  const w1 = Math.floor(startMs + 2_000 - 100 + brokerLeaseTtlMs - brokerAuthGuardMs);
  assert.ok(w1 > w0);
  assert.ok(seen.length >= 2, 'claim merge plus heartbeat merge both fired the hook');
  assert.equal(seen.at(-1), w1);
  await gen.close();
});

test('MINOR-6: an in-flight heartbeat landing after close fences silently', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  const qc = controllableClock(sample(1_000, startMs, 100));
  const events: string[] = [];
  const gen = createBrokerGeneration({
    pool: fake.pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000,
    hooks: {
      onSuperseded: () => events.push('superseded'),
      onGenerationLost: () => events.push('lost'),
    },
  });
  await gen.claim();
  gen.start();
  // The next heartbeat is submitted, then superseded on the wire while its
  // response is still in flight.
  fake.holdNextHeartbeat();
  fake.setHeartbeatRows(0);
  clock.advance(2_000);
  await new Promise((r) => setTimeout(r, 10));
  const closing = gen.close();
  fake.releaseHeartbeat();
  await closing;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(gen.state().superseded, true, 'the late completion still fences');
  assert.deepEqual(events, [], 'no superseded hook fires during an orderly stop');
});

test('MAJOR-8: a held claim anchors the predecessor barrier at receipt, not at the request', async () => {
  const clock = new Clock();
  clock.advance(startMs);
  const fake = createPool();
  // Hold the claim response: 5 s pass between the request sample (boot 1_000)
  // and the receipt.
  let releaseClaim!: () => void;
  const claimGate = new Promise<void>((resolve) => { releaseClaim = resolve; });
  const pool: BrokerGenerationPool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (sql === brokerClaimSql) await claimGate;
      return fake.pool.query(sql, values);
    }) as BrokerGenerationPool['query'],
  };
  const qc = controllableClock(sample(1_000, startMs, 100));
  const gen = createBrokerGeneration({
    pool, clock, qualifiedClock: qc, v1ExpiresAtMs,
    heartbeatMs: 2_000, leaseTtlMs: 6_000, barrierMs: predecessorBarrierMs,
  });
  const pending = gen.claim();
  await new Promise((r) => setTimeout(r, 10));
  clock.advance(5_000);
  qc.set(sample(1_000 + 5_000, startMs + 5_000, 100));
  releaseClaim();
  const claim = await pending;
  assert.equal(claim.kind, 'claimed');
  gen.start();
  const tick = async (ms: number) => { clock.advance(ms); await new Promise((r) => setTimeout(r, 10)); };
  // Lockstep qualified clock from receipt: boot 6_000 + 7_000 = 13_000.
  qc.set(() => sample(1_000 + (clock.now() - startMs), clock.now(), 100));
  // 6.9 s after receipt: not yet, even though 11.9 s elapsed since the request
  // (the old request-anchored deadline would already have fired at boot 8_000).
  await tick(6_900);
  assert.equal(gen.barrierComplete(), false);
  assert.equal(fake.queries.some((q) => q.sql === brokerAdvanceWatermarkSql), false);
  await tick(1_600);
  assert.ok(fake.queries.some((q) => q.sql === brokerAdvanceWatermarkSql), 'watermark advanced after the receipt-anchored barrier');
  assert.equal(gen.barrierComplete(), true);
  await gen.close();
});

test('generation adoption changes only the label and cannot renew expired authority', async () => {
  const clock = new Clock();
  const fake = createPool();
  let rows = 0;
  const gen = createBrokerGeneration({ pool: fake.pool, clock,
    hooks: { onHeartbeatRow: () => rows++, onGenerationLost() {}, onSuperseded() {} } });
  await gen.claim();
  rows = 0; // Claim itself publishes a row.
  const before = gen.state();
  for (const n of [2, 2, 1]) gen.adoptStateGeneration(n);
  assert.deepEqual(gen.state(), { ...before, stateGeneration: 2 });
  assert.equal(rows, 0);
  gen.start();
  clock.advance(2000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows, 1);
  assert.equal(gen.state().stateGeneration, 2);
  gen.stop();
  clock.advance(7000);
  assert.equal(gen.authorityValid(), false);
  gen.adoptStateGeneration(3);
  assert.equal(gen.authorityValid(), false);
  await gen.close();
});
