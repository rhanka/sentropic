import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import {
  computeKeyFingerprint,
  controlStateRestrictSql,
  controlStateSchemaCheckSql,
  controlStateSelectSql,
  InMemoryControlStateStore,
  PgControlStateStore,
  selectStop,
} from '../src/server/control-state-store.ts';
import type { ControlStatePool, ControlStateRow } from '../src/server/control-state-store.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import type { StepUpPool } from '../src/server/step-up.ts';

/**
 * §4.3.8 fake pool: the latch row plus the exact statement shapes the store
 * issues (select, restrict, permissive CAS). Anything else throws, so the test
 * fails if the store ever issues a statement outside the frozen contract.
 */
function createFakeControlPool() {
  let tableExists = false;
  let dbDown = false;
  let row: ControlStateRow = {
    killed: false,
    quarantined: false,
    overlap_observed: false,
    revoked_node_fingerprints: [],
    state_generation: 0,
    broker_generation: 1,
    fenced_through_generation: 1,
    boot_id: 'boot-1',
    run_state: 'running',
    heartbeat_at_ms: null,
    updated_at_ms: 1_700_000_000_000,
  };
  const pool: ControlStatePool = {
    query: (async (sql: string, values: unknown[] = []) => {
      if (dbDown) throw new Error('db down');
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }], rowCount: 1 };
      if (sql === controlStateSchemaCheckSql) return { rows: [{ exists: tableExists }], rowCount: 1 };
      if (sql === controlStateSelectSql) {
        if (!tableExists) throw new Error('relation does not exist');
        return { rows: [{ ...row, revoked_node_fingerprints: [...(row.revoked_node_fingerprints ?? [])] }], rowCount: 1 };
      }
      if (sql === controlStateRestrictSql) {
        if (!tableExists) throw new Error('relation does not exist');
        const [kill, quarantine, orderId, overlap, revoked, updatedAt] = values as [
          boolean, boolean, string, boolean, string[], string,
        ];
        row = {
          ...row,
          killed: row.killed || kill,
          quarantined: row.quarantined || quarantine,
          control_orders: { ...row.control_orders, [orderId]: {
            operation: kill ? 'killed' : 'quarantined', generation: String(Number(row.state_generation) + 1),
            outcome: 'applied', revoked,
          } },
          last_stop: values[6] ?? row.last_stop,
          overlap_observed: row.overlap_observed || overlap,
          // Array union: a fingerprint is only ever added, never removed.
          revoked_node_fingerprints: [...new Set([...(row.revoked_node_fingerprints ?? []), ...revoked])].sort(),
          state_generation: Number(row.state_generation) + 1,
          updated_at_ms: Date.parse(updatedAt),
        };
        // BLOCKER-4: the shipped statement returns the durable generation and
        // the store adopts it — the fake emulates that exact shape.
        return { rows: [{ ...row }], rowCount: 1 };
      }
      if (sql.startsWith('update remote.v1_control_state set ') && sql.includes('= false')) {
        if (!tableExists) throw new Error('relation does not exist');
        // r4 permissive CAS: $1 expected state generation, $2 caller broker
        // generation, $3 caller boot id, $4 pinned fingerprint, $5 updated_at.
        // Every predicate of controlStatePermitSql is enforced here.
        const [expectedGeneration, callerGeneration, callerBootId, pinnedKey] = values as [
          number, number, string, string,
        ];
        const latch = (sql.match(/set (\w+) = false/u)?.[1] ?? '') as 'killed' | 'quarantined';
        const keyRevoked = (row.revoked_node_fingerprints ?? []).includes(pinnedKey);
        if (Number(row.state_generation) === expectedGeneration &&
            Number(row.broker_generation) === callerGeneration &&
            row.boot_id === callerBootId &&
            row.run_state === 'running' &&
            Number(row.fenced_through_generation) >= callerGeneration - 1 &&
            row[latch] === true &&
            !keyRevoked) {
          row = { ...row, [latch]: false, state_generation: Number(row.state_generation) + 1 };
          // The release receipt, keyed by $6 as in controlStatePermitSql.
          row.control_orders = { ...row.control_orders, [String(values[5])]: {
            operation: latch === 'killed' ? 'reactivate' : 'unquarantine', generation: String(row.state_generation), outcome: 'applied' } };
          return { rows: [{ state_generation: row.state_generation }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error('Unexpected SQL: ' + sql);
    }) as ControlStatePool['query'],
  };
  return {
    pool,
    setTableExists: (v: boolean) => { tableExists = v; },
    setDbDown: (v: boolean) => { dbDown = v; },
    getRow: () => row,
  };
}

test('should fail schemaCompatible when remote.step_up_jti is absent and pass once created', async () => {
  let exists = false;
  const pool: StepUpPool = {
    query: (async (sql: string) => {
      if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists }], rowCount: 1 };
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as StepUpPool['query'],
  };
  const store = new PgStepUpJtiStore({ pool });
  assert.equal(await store.schemaCompatible(), false);
  exists = true;
  assert.equal(await store.schemaCompatible(), true);
});

test('should fence in 0 ms during a DB outage, persist on recovery, CAS per latch, and never un-revoke a fingerprint', async (t) => {
  const fake = createFakeControlPool();
  let now = 1_700_000_000_000;
  const keyA = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const keyB = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.notEqual(keyA, keyB);
  assert.match(keyA, /^[0-9a-f]{64}$/u);

  const store = new PgControlStateStore({ pool: fake.pool, now: () => now, retryMs: 25 });
  t.after(() => store.close());
  // r4: the permissive CAS is armed with the caller's (generation, boot) pair.
  const caller = { brokerGeneration: 1, bootId: 'boot-1' };

  // Schema missing -> fails closed.
  assert.equal(await store.schemaCompatible(), false);
  assert.equal(store.isOperational(), false);

  // Schema present -> loads the active row.
  fake.setTableExists(true);
  assert.equal(await store.load(), true);
  assert.equal(await store.schemaCompatible(), true);
  assert.equal(store.isOperational(), true);
  assert.equal(store.snapshot().mode, 'active');
  const gen0 = store.snapshot().stateGeneration;

  // DB outage during kill: the local fence is 0 ms, persistence is pending, and
  // BLOCKER-4: the snapshot generation stays at the last durable value — it is
  // never invented locally while the transition is unpersisted.
  fake.setDbDown(true);
  const restricted = await store.restrict('killed', { reason: 'emergency', revokeKeyFingerprint: keyA });
  assert.deepEqual(restricted, { fenced: true, persisted: false, stateGeneration: gen0 });
  assert.equal(store.snapshot().stateGeneration, gen0);
  assert.equal(store.isOperational(), false);
  assert.equal(store.snapshot().mode, 'killed');
  assert.equal(store.snapshot().persisted, false);
  assert.equal(store.pendingRestrictive(), true);
  assert.equal(store.isKeyRevoked(keyA), true);
  // A permissive transition is refused while the restrictive one is unpersisted.
  assert.deepEqual(await store.permit('reactivate', gen0, keyB, caller), { ok: false, reason: 'recovery-unavailable' });

  // DB recovers: the background retry commits the latch and the revocation.
  fake.setDbDown(false);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(fake.getRow().killed, true);
  assert.deepEqual(fake.getRow().revoked_node_fingerprints, [keyA]);
  assert.equal(store.pendingRestrictive(), false);
  assert.equal(store.snapshot().persisted, true);

  // Simulated restart: the persisted latch and revoked key load from the row.
  const restarted = new PgControlStateStore({ pool: fake.pool, now: () => now });
  t.after(() => restarted.close());
  assert.equal(await restarted.load(), true);
  assert.equal(restarted.isOperational(), false);
  assert.equal(restarted.snapshot().mode, 'killed');
  assert.equal(restarted.isKeyRevoked(keyA), true);
  const gen1 = restarted.snapshot().stateGeneration;

  // CAS: a stale generation is refused; the revoked key is refused; the right
  // generation with a fresh key clears exactly the killed latch.
  assert.deepEqual(await restarted.permit('reactivate', gen1 - 1, keyB, caller), { ok: false, reason: 'refused-state-changed' });
  assert.deepEqual(await restarted.permit('reactivate', gen1, keyA, caller), { ok: false, reason: 'public-key-revoked' });
  assert.deepEqual(await restarted.permit('reactivate', gen1, keyB, caller), { ok: true, stateGeneration: gen1 + 1 });
  // r4: the CAS is generation-conditional — a wrong caller generation or boot
  // identity matches no row even with the right state generation and latch.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const genSt = restarted.snapshot().stateGeneration;
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 99, bootId: 'boot-1' }),
    { ok: false, reason: 'refused-state-changed' }, 'a superseded caller generation is refused');
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 1, bootId: 'boot-other' }),
    { ok: false, reason: 'refused-state-changed' }, 'a foreign boot identity is refused');
  assert.deepEqual(
    await restarted.permit('reactivate', genSt, keyB, { brokerGeneration: 1, bootId: 'boot-1' }),
    { ok: true, stateGeneration: genSt + 1 }, 'the current caller clears exactly the killed latch');
  // Without a caller identity the CAS cannot be armed at all.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const genNoCaller = restarted.snapshot().stateGeneration;
  assert.deepEqual(
    await restarted.permit('reactivate', genNoCaller, keyB),
    { ok: false, reason: 'recovery-unavailable' }, 'no caller identity: no permissive transition');
  await restarted.permit('reactivate', genNoCaller, keyB, caller);
  assert.equal(restarted.isOperational(), true);
  assert.equal(restarted.isKeyRevoked(keyA), true);
  // The revoked fingerprint is never removed by any transition.
  assert.deepEqual(restarted.snapshot().revokedNodeFingerprints, [keyA]);

  // Quarantine with an answered probe: overlap observed, keyB burned.
  now += 5_000;
  const quarantined = await restarted.restrict('quarantined', {
    reason: 'duplicate-overlap', overlapObserved: true, revokeKeyFingerprint: keyB,
  });
  assert.equal(quarantined.fenced, true);
  assert.equal(restarted.snapshot().mode, 'quarantined');
  assert.equal(restarted.snapshot().overlapObserved, true);
  assert.equal(restarted.isKeyRevoked(keyB), true);
  const gen2 = restarted.snapshot().stateGeneration;
  // Unquarantine on the burned key needs a rotation; on a fresh key it clears
  // exactly the quarantined latch and leaves the revoked list untouched.
  assert.deepEqual(await restarted.permit('unquarantine', gen2, keyB, caller), { ok: false, reason: 'key-rotation-required' });
  const keyC = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  assert.deepEqual(await restarted.permit('unquarantine', gen2, keyC, caller), { ok: true, stateGeneration: gen2 + 1 });
  assert.equal(restarted.isOperational(), true);
  assert.deepEqual(restarted.snapshot().revokedNodeFingerprints, [keyA, keyB].sort());
  // Clearing one latch never clears another: kill again, then unquarantine is
  // refused as invalid-state because the quarantined latch is already clear.
  await restarted.restrict('killed', { reason: 'owner-kill' });
  const gen3 = restarted.snapshot().stateGeneration;
  assert.deepEqual(await restarted.permit('unquarantine', gen3, keyC, caller), { ok: false, reason: 'invalid-state' });
});

test('BLOCKER-3: a stale heartbeat row never clears a persisted kill', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  const gen0 = store.snapshot().stateGeneration;

  // A heartbeat response read BEFORE the kill commits, processed after the
  // flush below cleared the pending bitmap — the exact interleaving that
  // used to erase the latch until the next heartbeat re-merged it.
  const preKillRow = { ...fake.getRow() };
  assert.equal(preKillRow.killed, false);
  const restricted = await store.restrict('killed', { reason: 'owner-kill' });
  assert.equal(restricted.persisted, true);
  assert.equal(store.snapshot().killed, true);
  store.mergeRow(preKillRow);
  assert.equal(store.snapshot().killed, true, 'stale row keeps the live latch');
  assert.equal(store.snapshot().mode, 'killed');
  assert.equal(store.snapshot().stateGeneration, gen0 + 1);

  // The merged pre-kill row is strictly older: a refresh converges on the
  // durable truth instead of downgrading to it.
  assert.equal(await store.refresh(), true);
  assert.equal(store.snapshot().killed, true);
});

test('BLOCKER-3: a stale row never resurrects a latch cleared by permit', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  const caller = { brokerGeneration: 1, bootId: 'boot-1' };
  const killedRow = { ...fake.getRow(), killed: true, state_generation: 0 };

  await store.restrict('killed', { reason: 'owner-kill' });
  const gen = store.snapshot().stateGeneration;
  assert.deepEqual(await store.permit('reactivate', gen, key, caller), { ok: true, stateGeneration: gen + 1 });
  assert.equal(store.snapshot().killed, false);
  // A delayed row from before the CAS, still showing the latch set.
  store.mergeRow(killedRow);
  assert.equal(store.snapshot().killed, false, 'stale row cannot resurrect a cleared latch');
});

test('MAJOR-10: a concurrent restrictive flush that fails is retried, never reported persisted', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 10 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);

  // Fail exactly the second restrict statement once (statement timeout),
  // then let the retry succeed. The first commit must not clear the binding
  // the failed statement carried.
  let restrictCalls = 0;
  const innerQuery = fake.pool.query;
  (fake.pool as { query: ControlStatePool['query'] }).query = (async (sql: string, values: unknown[] = []) => {
    if (sql === controlStateRestrictSql) {
      restrictCalls += 1;
      if (restrictCalls === 2) throw new Error('statement timeout');
    }
    return innerQuery(sql, values);
  }) as ControlStatePool['query'];

  // Kill and quarantine admitted concurrently: with single-flight the second
  // flush waits for the first instead of racing it with its own statement.
  const first = store.restrict('killed', { reason: 'owner-kill' });
  const second = store.restrict('quarantined', { reason: 'owner-quarantine' });
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.fenced, true);
  assert.equal(r2.fenced, true);
  // The failed flush stays pending and fail-closed: never reported persisted.
  assert.equal(store.pendingRestrictive(), true, 'failed quarantine stays pending');
  assert.equal(store.snapshot().persisted, false);
  assert.equal(store.snapshot().killed, true);
  assert.equal(store.snapshot().quarantined, true, 'local latch stays fenced');
  assert.equal(fake.getRow().killed, true);
  assert.equal(fake.getRow().quarantined, false, 'durable row is missing the failed transition');
  assert.equal(r1.persisted, false);
  assert.equal(r2.persisted, false);

  // The background retry re-issues exactly the missing binding and converges.
  const deadline = Date.now() + 2_000;
  while (store.pendingRestrictive() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(store.pendingRestrictive(), false, 'retry persists the missing transition');
  assert.equal(store.snapshot().persisted, true);
  assert.equal(fake.getRow().quarantined, true);
  assert.equal(restrictCalls, 3, 'no extra statements: first commit, one failure, one retry');
});

test('BLOCKER-4: two restrictive transitions during an outage converge and recovery succeeds', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  const caller = { brokerGeneration: 1, bootId: 'boot-1' };
  const gen0 = store.snapshot().stateGeneration;

  // Kill plus quarantine while PostgreSQL is down coalesce into one retry.
  fake.setDbDown(true);
  assert.deepEqual(
    await store.restrict('killed', { reason: 'owner-kill' }),
    { fenced: true, persisted: false, stateGeneration: gen0 },
  );
  assert.deepEqual(
    await store.restrict('quarantined', { reason: 'owner-quarantine' }),
    { fenced: true, persisted: false, stateGeneration: gen0 },
  );
  assert.equal(store.snapshot().stateGeneration, gen0, 'no invented generation while down');

  // The database returns: one durable increment per order, and the
  // snapshot adopts exactly it — the post-recovery CAS matches first try.
  fake.setDbDown(false);
  assert.equal(await store.flushPending(), true);
  assert.equal(fake.getRow().state_generation, gen0 + 2);
  assert.equal(store.snapshot().stateGeneration, gen0 + 2);
  assert.equal(store.pendingRestrictive(), false);
  assert.deepEqual(
    await store.permit('reactivate', gen0 + 2, key, caller),
    { ok: true, stateGeneration: gen0 + 3 },
    'post-recovery CAS succeeds with the snapshot generation',
  );
});

test('fix A: a committed permit is published before its reload, and a newer stop still wins', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  let hold: PromiseWithResolvers<void> | undefined;
  const reached = Promise.withResolvers<void>();
  let permitted = false;
  const pool: ControlStatePool = {
    query: (async (sql: string, values?: unknown[]) => {
      if (permitted && sql === controlStateSelectSql && hold) {
        permitted = false;
        reached.resolve();
        await hold.promise;
      }
      const result = await fake.pool.query(sql, values);
      if (sql.includes('= false') && sql.startsWith('update remote.v1_control_state set ')) permitted = true;
      return result;
    }) as ControlStatePool['query'],
  };
  const store = new PgControlStateStore({ pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  await store.restrict('killed', { reason: 'owner-kill' });
  const n = store.snapshot().stateGeneration;
  const seen: Array<{ source: string; killed: boolean; generation: number }> = [];
  store.observeChanges(source => {
    const snap = store.snapshot();
    seen.push({ source: source === 'local' ? 'local' : 'row', killed: snap.killed, generation: snap.stateGeneration });
  });
  hold = Promise.withResolvers<void>();
  const permit = store.permit('reactivate', n, key, { brokerGeneration: 1, bootId: 'boot-1' });
  await reached.promise;
  assert.deepEqual(seen, [{ source: 'local', killed: false, generation: n + 1 }],
    'the cleared latch and N+1 are published together before the reload completes');
  // Another broker stops the site at N+2 before the reload reads the row.
  const row = fake.getRow();
  Object.assign(row, { killed: true, state_generation: Number(row.state_generation) + 1 });
  hold.resolve();
  assert.deepEqual(await permit, { ok: true, stateGeneration: n + 1 });
  assert.equal(store.snapshot().killed, true);
  assert.equal(store.snapshot().stateGeneration, n + 2);
  assert.deepEqual(seen.at(-1), { source: 'row', killed: true, generation: n + 2 });
});

test('fix A: a zero-row permit publishes nothing, and memory permits publish like PostgreSQL', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  await store.restrict('killed', { reason: 'owner-kill' });
  const n = store.snapshot().stateGeneration;
  const local: number[] = [];
  store.observeChanges(source => { if (source === 'local') local.push(store.snapshot().stateGeneration); });
  const refused = await store.permit('reactivate', n - 1, key, { brokerGeneration: 1, bootId: 'boot-1' });
  assert.deepEqual(refused, { ok: false, reason: 'refused-state-changed' });
  assert.deepEqual(local, [], 'a zero-row CAS cannot invent a label');
  assert.equal(store.snapshot().stateGeneration, n);

  const memory = new InMemoryControlStateStore({ initial: { killed: true, stateGeneration: 4 } });
  const memorySeen: Array<[boolean, number]> = [];
  memory.observeChanges(() => memorySeen.push([memory.snapshot().killed, memory.snapshot().stateGeneration]));
  assert.deepEqual(await memory.permit('reactivate', 4, key), { ok: true, stateGeneration: 5 });
  assert.deepEqual(memorySeen, [[false, 5]]);
});

const applied = (operation: 'killed' | 'quarantined' | 'reactivate' | 'unquarantine', generation: string) =>
  ({ operation, generation, outcome: 'applied' as const });

test('§4 selection: the last release bounds the attributable stop, whatever the key order', () => {
  // Generations 9 and 10 compare as numbers, never as strings or object order.
  const orders = { z: applied('killed', '10'), a: applied('killed', '9'), m: applied('quarantined', '11'),
    q: applied('unquarantine', '12') };
  assert.deepEqual(selectStop(orders, 12), { releasedThrough: 0n, consistent: true, orderId: 'z' });
  // Two stops before one release: neither is attributable afterwards.
  const released = { ...orders, r: applied('reactivate', '13') };
  assert.deepEqual(selectStop(released, 14), { releasedThrough: 13n, consistent: true });
  // A stop after that release is.
  assert.deepEqual(selectStop({ ...released, b: applied('killed', '15') }, 15),
    { releasedThrough: 13n, consistent: true, orderId: 'b' });
  // An accepted boundary is never lowered by an older history.
  assert.deepEqual(selectStop(orders, 12, 13n), { releasedThrough: 13n, consistent: true });
  // A stop newer than the row, a duplicate or a malformed generation is not confirmed.
  for (const broken of [{ ...orders, x: applied('killed', '13') }, { ...orders, x: applied('killed', '10') },
    { ...orders, x: applied('killed', '010') }, { ...orders, x: applied('reactivate', '-1') }]) {
    assert.equal(selectStop(broken, 12).consistent, false);
    assert.equal(selectStop(broken, 12).orderId, undefined);
  }
});

test('§4 PostgreSQL store: an unnumbered stop after a release shows neither the old order nor its time', async (t) => {
  const fake = createFakeControlPool();
  fake.setTableExists(true);
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const store = new PgControlStateStore({ pool: fake.pool, now: () => 1_700_000_000_000, retryMs: 25 });
  t.after(() => store.close());
  assert.equal(await store.load(), true);
  await store.restrict('killed', { orderId: 'order-a', reason: 'owner-kill' });
  assert.equal(store.snapshot().orderId, 'order-a');
  assert.ok(store.snapshot().lastStop);
  const stopped = store.snapshot().stateGeneration;
  assert.equal((await store.permit('reactivate', stopped, key, { brokerGeneration: 1, bootId: 'boot-1' }, 'release-a')).ok, true);
  assert.equal(store.snapshot().killed, false);
  assert.ok(store.snapshot().lastStop, 'a normal release keeps the historical time');
  // An older site sets the latch and the generation, without a receipt or a time.
  const row = fake.getRow();
  Object.assign(row, { killed: true, state_generation: Number(row.state_generation) + 2 });
  assert.equal(await store.refresh(), true);
  const legacy = store.snapshot();
  assert.equal(legacy.killed, true);
  assert.equal(legacy.persisted, true);
  assert.equal(legacy.orderId, undefined);
  assert.equal(legacy.lastStop, undefined);
  // A stale heartbeat from before the release cannot bring A back.
  store.mergeRow({ ...row, control_orders: { 'order-a': applied('killed', String(stopped)) }, state_generation: stopped });
  assert.equal(store.snapshot().orderId, undefined);
  // A numbered stop after the release is displayed with its own time.
  await store.restrict('killed', { orderId: 'order-b', reason: 'owner-kill' });
  assert.equal(store.snapshot().orderId, 'order-b');
  assert.ok(store.snapshot().lastStop);
  // A pending order overlays it, without the saved time.
  fake.setDbDown(true);
  assert.equal((await store.restrict('killed', { orderId: 'order-c', reason: 'owner-kill' })).persisted, false);
  const pending = store.snapshot();
  assert.equal(pending.orderId, 'order-c');
  assert.equal(pending.persisted, false);
  assert.equal(pending.lastStop, undefined);
  fake.setDbDown(false);
  assert.equal(await store.flushPending(), true);
  assert.equal(store.snapshot().orderId, 'order-c');
});

test('§4 memory store: releases are recorded and select the stop like PostgreSQL', async () => {
  const key = computeKeyFingerprint(generateKeyPairSync('ed25519').publicKey);
  const store = new InMemoryControlStateStore({ now: () => 1_700_000_000_000 });
  await store.restrict('killed', { orderId: 'order-a' });
  const stopped = store.snapshot().stateGeneration;
  assert.deepEqual(await store.permit('reactivate', stopped, key, undefined, 'release-a'), { ok: true, stateGeneration: stopped + 1 });
  assert.deepEqual(store.receipt('release-a'), { ...applied('reactivate', String(stopped + 1)), attributed: true });
  // An older site's stop arrives through a merged row.
  store.mergeRow({ killed: true, state_generation: stopped + 3, control_orders: {
    'order-a': applied('killed', String(stopped)), 'release-a': applied('reactivate', String(stopped + 1)) } });
  const legacy = store.snapshot();
  assert.equal(legacy.killed, true);
  assert.equal(legacy.orderId, undefined);
  assert.equal(legacy.lastStop, undefined);
  assert.deepEqual(await store.permit('reactivate', stopped + 3, key, undefined, 'release-b'), { ok: true, stateGeneration: stopped + 4 });
  assert.equal(store.receipt('release-b')?.attributed, false, 'the release of an unnumbered stop is unattributed');
});
