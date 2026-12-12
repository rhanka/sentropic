// RG3 (R24): freshness, purge and operational controls. Expiry derives
// from the signed acceptance deadline (signedAt + window + margin), not
// a fixed TTL from consumption; future-dated proofs are retained for
// their full signed horizon; purge never evicts unexpired entries.

import { describe, expect, it } from 'vitest';
import { ReplayGuardConfigError, createPostgresReplayGuard, evaluateReplayFreshness } from '../../src/replay-guard/index.js';
import { makeReplayEnv, type ReplayPgPool } from './pg-fixture.js';
import { pgEnabled } from '../storage/pg-driver.js';

const T0 = Date.parse('2026-12-11T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

describe('RG3 replay-guard freshness boundary', () => {
  it('pins the ±window freshness boundary', () => {
    const windowMs = 300_000;
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 + windowMs, windowMs })).toBe('fresh');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 + windowMs + 1, windowMs })).toBe('expired');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 - windowMs, windowMs })).toBe('fresh');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 - windowMs - 1, windowMs })).toBe('future');
  });
});

describe.skipIf(!pgEnabled)('RG3 replay-guard freshness and purge', () => {
  it('retains a future-dated proof until its signed deadline plus margin', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      // Signed 300s in the future: fresh at the boundary, but its expiry
      // must reach signedAt + 300s + 30s margin = T0 + 630s, not T0 + 305s.
      const proof = env.signedProof({ signedAtIso: iso(T0 + 300_000) });
      const decision = await env.guard.consume(proof);
      expect(decision.outcome).toBe('accepted');
      expect(decision.expiresAtIso).toBe(iso(T0 + 630_000));
      // 400s after consumption a fixed 305s TTL would have purged it; the
      // signed-horizon retention still refuses the duplicate.
      env.setDbNow(T0 + 400_000);
      // Purge at +400s must delete nothing: expiry is T0+630s.
      expect(await env.guard.purgeExpired()).toBe(0);
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
    } finally {
      await env.teardown();
    }
  });

  it('refuses expired and over-future proofs without storing them', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect((await env.guard.consume(env.signedProof({ signedAtIso: iso(T0 - 301_000) }))).outcome).toBe('expired');
      expect((await env.guard.consume(env.signedProof({ signedAtIso: iso(T0 + 301_000), nonceId: 'n-future' }))).outcome).toBe('invalid');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('is safe under clock regression: purge deletes nothing and live proofs stay refused', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      env.setDbNow(T0 - 3_600_000);
      await expect(env.guard.purgeExpired()).rejects.toThrow('clock regression');
      const regressed = await env.guard.snapshot();
      expect(regressed.liveEntries).toBe(1);
      expect(regressed.ready).toBe(false);
      expect((await env.guard.consume(proof)).outcome).toBe('unavailable');
      env.setDbNow(T0 + 331_000);
      expect(await env.guard.purgeExpired()).toBe(1);
      // Post-purge regression: the purged proof would be fresh again at T0,
      // but the persisted high-water mark (T0+331s) refuses it explicitly.
      env.setDbNow(T0);
      expect((await env.guard.consume(proof)).outcome).toBe('unavailable');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'regressed-fresh' }))).outcome).toBe('unavailable');
      await expect(env.guard.purgeExpired()).rejects.toThrow('clock regression');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('keeps freshness and purge consistent at the exact expiry boundary', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      env.setDbNow(T0 + 330_000);
      expect(await env.guard.purgeExpired()).toBe(0);
      expect((await env.guard.consume(proof)).outcome).toBe('expired');
      env.setDbNow(T0 + 330_001);
      expect(await env.guard.purgeExpired()).toBe(1);
    } finally {
      await env.teardown();
    }
  });

  it('rejects non-canonical timestamps and a zero safety margin', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect(() => env.guard.registerPolicy({ domain: 'zero-margin', safetyMarginSec: 0 })).toThrow(ReplayGuardConfigError);
      const nonCanonical = ['2026-12-11T12:00:00+00:00', '2026-12-11 12:00:00.000Z', '2026-12-11T12:00:00', '2026-12-11'];
      for (const [index, signedAtIso] of nonCanonical.entries()) {
        expect((await env.guard.consume(env.signedProof({ signedAtIso, nonceId: `bad-${index}` }))).outcome).toBe('invalid');
      }
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('refuses consumption when the database clock reading is not finite', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect((await env.guard.consume(env.signedProof({ nonceId: 'before-nan' }))).outcome).toBe('accepted');
      env.setDbNow(Number.NaN);
      const proof = env.signedProof({ signedAtIso: iso(T0), nonceId: 'nan-1' });
      expect((await env.guard.consume(proof)).outcome).toBe('unavailable');
      env.setDbNow(T0);
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
    } finally {
      await env.teardown();
    }
  });

  it('refuses new admissions at saturation without evicting live entries', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status', maxLiveEntriesPerPrincipal: 2 });
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n1' }))).outcome).toBe('accepted');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n2' }))).outcome).toBe('accepted');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n3' }))).outcome).toBe('unavailable');
      // Another principal has its own quota; live entries were not evicted.
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n3', principalId: 'principal-2' }))).outcome).toBe('accepted');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(3);
      env.setDbNow(T0 + 331_000);
      expect(await env.guard.purgeExpired()).toBe(3);
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n3' }))).outcome).toBe('accepted');
    } finally {
      await env.teardown();
    }
  });

  it('purges in bounded batches, never unexpired rows, and expired replays stay expired', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      // Two already-expired rows plus the live one.
      for (const nonce of ['old-1', 'old-2']) {
        await env.pool.query(
          `INSERT INTO "${env.schema}".cm_replay_ledger (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at) VALUES ('tenant-1','mesh-1','r22-status','p','${nonce}', $1)`,
          [iso(T0 - 1000)],
        );
      }
      expect(await env.guard.purgeExpired({ batchSize: 1 })).toBe(1);
      expect((await env.guard.snapshot()).liveEntries).toBe(1);
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      expect(await env.guard.purgeExpired()).toBe(1);
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      // After the live row itself expires and is purged, the same proof is
      // expired by freshness — purge never resurrects it as accepted.
      env.setDbNow(T0 + 331_000);
      expect(await env.guard.purgeExpired()).toBe(1);
      expect((await env.guard.consume(proof)).outcome).toBe('expired');
    } finally {
      await env.teardown();
    }
  });

  it('reports decision metrics without identifiers and tracks purge lag', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof();
      await env.guard.consume(proof);
      await env.guard.consume(proof);
      const before = await env.guard.snapshot();
      expect(before.ready).toBe(true);
      expect(before.liveEntries).toBe(1);
      expect(before.decisions['r22-status:accepted']).toBe(1);
      expect(before.decisions['r22-status:replay']).toBe(1);
      expect(JSON.stringify(before.decisions)).not.toContain('principal-1');
      expect(JSON.stringify(before.decisions)).not.toContain('nonce-1');
      env.setDbNow(T0 + 400_000);
      const lagging = await env.guard.snapshot();
      expect(lagging.liveEntries).toBe(0);
      expect(lagging.purgeLagSeconds).toBeGreaterThan(0);
    } finally {
      await env.teardown();
    }
  });

  it('serializes per-principal quota across replica pools under concurrency', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    const replica = await env.replica();
    try {
      env.guard.registerPolicy({ domain: 'r22-status', maxLiveEntriesPerPrincipal: 3 });
      replica.guard.registerPolicy({ domain: 'r22-status', maxLiveEntriesPerPrincipal: 3 });
      const proofs = Array.from({ length: 10 }, (_, i) => env.signedProof({ nonceId: `race-${i}` }));
      const attempts = await Promise.all(
        proofs.map((proof, i) => (i % 2 === 0 ? env.guard : replica.guard).consume(proof)),
      );
      expect(attempts.filter((d) => d.outcome === 'accepted')).toHaveLength(3);
      expect(attempts.filter((d) => d.outcome === 'unavailable')).toHaveLength(7);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(3);
    } finally {
      await replica.close();
      await env.teardown();
    }
  });

  it('enforces global live-entry capacity across principals', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status', maxLiveEntriesGlobal: 2 });
      expect((await env.guard.consume(env.signedProof({ nonceId: 'g1', principalId: 'principal-1' }))).outcome).toBe('accepted');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'g2', principalId: 'principal-2' }))).outcome).toBe('accepted');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'g3', principalId: 'principal-3' }))).outcome).toBe('unavailable');
    } finally {
      await env.teardown();
    }
  });

  it('bounds metric domains and counts accepted only after commit', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      await env.guard.consume(env.signedProof({ domain: 'not-registered', nonceId: 'x1' }));
      await env.guard.consume(env.signedProof({ domain: 'not-registered', nonceId: 'x2' }));
      const proof = env.signedProof({ nonceId: 'tx-1' });
      await expect(
        env.guard.withTransaction(async (tx) => {
          expect((await env.guard.consumeInTransaction(tx, proof)).outcome).toBe('accepted');
          throw new Error('rollback metrics');
        }),
      ).rejects.toThrow('rollback metrics');
      const snap = await env.guard.snapshot();
      expect(Object.keys(snap.decisions).some((k) => k.includes('not-registered'))).toBe(false);
      expect(snap.decisions['unregistered:invalid']).toBe(2);
      expect(snap.decisions['r22-status:accepted'] ?? 0).toBe(0);
      await env.guard.withTransaction((tx) => env.guard.consumeInTransaction(tx, proof));
      expect((await env.guard.snapshot()).decisions['r22-status:accepted']).toBe(1);
    } finally {
      await env.teardown();
    }
  });

  it('runs periodic purge and records decision durations', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    let handle: { stop(): void } | undefined;
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect((await env.guard.consume(env.signedProof())).outcome).toBe('accepted');
      handle = env.guard.startPeriodicPurge({ intervalMs: 100, batchSize: 10 });
      env.setDbNow(T0 + 331_000);
      let purged = false;
      for (let attempt = 0; attempt < 100 && !purged; attempt += 1) {
        const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
        purged = Number(rows[0]?.c) === 0 && (await env.guard.snapshot()).purgeRuns >= 1;
        if (!purged) await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(purged).toBe(true);
      const snap = await env.guard.snapshot();
      expect(snap.purgeRuns).toBeGreaterThanOrEqual(1);
      const bucketTotal = Object.values(snap.durationBucketsMs ?? {}).reduce((a, b) => a + b, 0);
      expect(bucketTotal).toBeGreaterThanOrEqual(1);
    } finally {
      handle?.stop();
      await env.teardown();
    }
  });

  it('fails closed when the clock state is missing and never re-initialises it', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect((await env.guard.consume(env.signedProof({ nonceId: 'before-missing' }))).outcome).toBe('accepted');
      await env.pool.query(`DELETE FROM "${env.schema}".cm_replay_clock_state`);
      // Clock state is created only by the explicit applySchema(); consumption
      // must refuse rather than silently open a fresh window.
      expect((await env.guard.consume(env.signedProof({ nonceId: 'missing-1' }))).outcome).toBe('unavailable');
      await expect(env.guard.assertReady()).rejects.toThrow(/clock state/);
      expect((await env.guard.snapshot()).ready).toBe(false);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_clock_state`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('refuses a forward clock discontinuity without poisoning the high-water mark', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof({ nonceId: 'disc-1' });
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      const before = await env.pool.query(
        `SELECT high_water_at FROM "${env.schema}".cm_replay_clock_state WHERE id = 1`,
      );
      // The clock jumps a day while the process monotonic counter does not.
      env.setClockOnly(T0 + 86_400_000);
      expect((await env.guard.consume(env.signedProof({ nonceId: 'disc-2' }))).outcome).toBe('unavailable');
      const after = await env.pool.query(
        `SELECT high_water_at FROM "${env.schema}".cm_replay_clock_state WHERE id = 1`,
      );
      expect(new Date(String(after.rows[0]?.high_water_at)).getTime()).toBe(
        new Date(String(before.rows[0]?.high_water_at)).getTime(),
      );
      // The refused jump left the ledger usable and the duplicate still refused.
      env.setClockOnly(T0 + 1000);
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
    } finally {
      await env.teardown();
    }
  });

  it('bounds the periodic purge and keeps a single run in flight', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      expect(() => env.guard.startPeriodicPurge({ intervalMs: 10 })).toThrow(ReplayGuardConfigError);
      expect(() => env.guard.startPeriodicPurge({ intervalMs: 86_400_001 })).toThrow(ReplayGuardConfigError);
      expect(() => env.guard.startPeriodicPurge({ intervalMs: 1000, batchSize: 0 })).toThrow(ReplayGuardConfigError);
      // Hold the clock row so every purge blocks in the lock queue. A scheduler
      // that starts a run per interval piles up waiters behind it.
      const blocker = await env.pool.connect();
      let handle: { stop(): void } | undefined;
      let secondHandle: { stop(): void } | undefined;
      try {
        await blocker.query('BEGIN');
        await blocker.query(`SELECT high_water_at FROM "${env.schema}".cm_replay_clock_state WHERE id = 1 FOR UPDATE`);
        handle = env.guard.startPeriodicPurge({ intervalMs: 100, batchSize: 10 });
        secondHandle = env.guard.startPeriodicPurge({ intervalMs: 100, batchSize: 10 });
        await new Promise((resolve) => setTimeout(resolve, 600));
        const { rows } = await env.pool.query(
          "SELECT count(*) AS c FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
          [`%${env.schema}%cm_replay_clock_state%`],
        );
        expect(Number(rows[0]?.c)).toBe(1);
      } finally {
        handle?.stop();
        secondHandle?.stop();
        await blocker.query('ROLLBACK').catch(() => undefined);
        blocker.release();
      }
      // A failing purge is counted, never swallowed.
      env.setDbNow(T0 - 3_600_000);
      handle = env.guard.startPeriodicPurge({ intervalMs: 100, batchSize: 10 });
      let failures = 0;
      for (let attempt = 0; attempt < 60 && failures === 0; attempt += 1) {
        failures = (await env.guard.snapshot()).purgeFailures;
        if (failures === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      handle.stop();
      expect(failures).toBeGreaterThanOrEqual(1);
    } finally {
      await env.teardown();
    }
  });

  it('keeps purge durations out of the consumption histogram', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      env.setDbNow(T0 + 331_000);
      expect(await env.guard.purgeExpired()).toBe(0);
      const snap = await env.guard.snapshot();
      const total = (buckets: Readonly<Record<string, number>>): number =>
        Object.values(buckets).reduce((left, right) => left + right, 0);
      expect(total(snap.durationBucketsMs)).toBe(0);
      expect(total(snap.purgeDurationBucketsMs)).toBeGreaterThanOrEqual(1);
      // A consumption then lands in the consumption histogram only.
      env.setDbNow(T0 + 331_500);
      expect((await env.guard.consume(env.signedProof({ nonceId: 'hist-1' }))).outcome).toBe('accepted');
      const after = await env.guard.snapshot();
      expect(total(after.durationBucketsMs)).toBe(1);
      expect(total(after.purgeDurationBucketsMs)).toBeGreaterThanOrEqual(1);
    } finally {
      await env.teardown();
    }
  });

  it('advances the persisted high-water mark with every observation', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy({ domain: 'r22-status' });
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      // A purge that is *not* the first observation must still persist its
      // reading, otherwise the mark stays behind and the window can re-open.
      env.setDbNow(T0 + 331_000);
      expect(await env.guard.purgeExpired()).toBe(1);
      const { rows } = await env.pool.query(
        `SELECT high_water_at FROM "${env.schema}".cm_replay_clock_state WHERE id = 1`,
      );
      expect(new Date(String(rows[0]?.high_water_at)).getTime()).toBe(T0 + 331_000);
    } finally {
      await env.teardown();
    }
  });

  it('qualifies the first clock sample on a reconstructed guard before reporting ready or purging', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    const original = await env.replica();
    const policy = { domain: 'r22-status' };
    const proof = env.signedProof();
    original.guard.registerPolicy(policy);
    try {
      expect((await original.guard.consume(proof)).outcome).toBe('accepted');
    } finally {
      await original.close();
    }
    env.setClockOnly(T0 + 331_000);
    const reconstructed = await env.replica();
    reconstructed.guard.registerPolicy(policy);
    try {
      await expect(reconstructed.guard.assertReady()).rejects.toThrow(/discontinuity/);
      expect((await reconstructed.guard.snapshot()).ready).toBe(false);
      await expect(reconstructed.guard.purgeExpired()).rejects.toThrow(/discontinuity/);
      expect((await reconstructed.guard.snapshot()).purgeFailures).toBe(1);
      env.setClockOnly(T0);
      expect((await reconstructed.guard.consume(proof)).outcome).toBe('replay');
      env.setDbNow(T0 + 331_000);
      expect(await reconstructed.guard.purgeExpired()).toBe(1);
      await reconstructed.close();
      const afterPurge = await env.replica();
      afterPurge.guard.registerPolicy(policy);
      try {
        expect((await afterPurge.guard.consume(proof)).outcome).toBe('expired');
      } finally {
        await afterPurge.close();
      }
    } finally {
      await reconstructed.close().catch(() => undefined);
      await env.teardown();
    }
  });

  it('does not provision missing clock state in an existing schema', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      await env.pool.query(`DELETE FROM "${env.schema}".cm_replay_clock_state`);
      await expect(env.guard.applySchema()).rejects.toThrow(/clock state missing/);
    } finally {
      await env.teardown();
    }
  });

  it('persists the single database timestamp sampled for purge', async () => {
    const env = await makeReplayEnv();
    let sampled: unknown;
    const samplesPerStatement: number[] = [];
    const pool: ReplayPgPool = {
      query: (text, values) => env.pool.query(text, values),
      end: () => env.pool.end(),
      connect: async () => {
        const client = await env.pool.connect();
        return {
          release: (error) => client.release(error),
          query: async (statement, values) => {
            const text = typeof statement === 'string' ? statement : statement.text;
            const occurrences = text.match(/clock_timestamp\(\)/g)?.length ?? 0;
            const result = await client.query(statement, values);
            if (text.includes('cm_replay_clock_state') && occurrences > 0) {
              samplesPerStatement.push(occurrences);
              sampled = result.rows[0]?.db_now;
            }
            return result;
          },
        };
      },
    };
    try {
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      expect(await guard.purgeExpired()).toBe(0);
      const { rows } = await env.pool.query(`SELECT high_water_at FROM "${env.schema}".cm_replay_clock_state`);
      expect(samplesPerStatement).toEqual([1]);
      expect(sampled).toBeInstanceOf(Date);
      expect(rows[0]?.high_water_at).toEqual(sampled);
    } finally {
      await env.teardown();
    }
  });

  it('keeps purged old-policy proofs expired after the widened acceptance horizon', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    const policy = { domain: 'r22-status' };
    const original = await env.replica();
    const oldProof = env.signedProof({ signedAtIso: iso(T0 + 300_000) });
    try {
      original.guard.registerPolicy(policy);
      expect((await original.guard.consume(oldProof)).outcome).toBe('accepted');
      env.setDbNow(T0 + 630_001);
      expect(await original.guard.purgeExpired()).toBe(1);
    } finally {
      await original.close();
    }
    // Issuance stopped at T0. Include the maximum future skew and leave the
    // entire new inclusive freshness window behind before the policy edit.
    try {
      env.setDbNow(T0 + 900_001);
      await env.pool.query(`UPDATE "${env.schema}".cm_replay_policy SET window_ms = 600000 WHERE domain = $1`, [policy.domain]);
      const widened = await env.replica();
      try {
        widened.guard.registerPolicy({ ...policy, windowSec: 600 });
        await expect(widened.guard.assertReady()).resolves.toBeUndefined();
        expect((await widened.guard.consume(oldProof)).outcome).toBe('expired');
        expect((await widened.guard.consume(env.signedProof())).outcome).toBe('accepted');
      } finally {
        await widened.close();
      }
    } finally {
      await env.teardown();
    }
  });

  it('teardown closes tracked replicas that were never closed explicitly', async () => {
    const env = await makeReplayEnv();
    const replica = await env.replica();
    try {
      replica.guard.registerPolicy({ domain: 'r22-status' });
      expect((await replica.guard.consume(env.signedProof())).outcome).toBe('accepted');
      // No replica.close() here: env teardown must close the tracked pool.
      await env.teardown();
      expect((await replica.guard.consume(env.signedProof())).outcome).toBe('unavailable');
      // Closing afterwards stays idempotent instead of surfacing pg's
      // double-end error, however many times cleanup paths retry it.
      await expect(replica.close()).resolves.toBeUndefined();
      await expect(replica.close()).resolves.toBeUndefined();
    } finally {
      await env.teardown();
    }
  });

  it('isolates concurrent fixture environments and their teardown', async () => {
    const first = await makeReplayEnv({ dbNowMs: T0 });
    const second = await makeReplayEnv({ dbNowMs: T0 });
    const policy = { domain: 'r22-status' };
    try {
      second.guard.registerPolicy(policy);
      const proof = second.signedProof();
      expect((await second.guard.consume(proof)).outcome).toBe('accepted');
      await first.teardown();
      expect((await second.guard.consume(proof)).outcome).toBe('replay');
    } finally {
      await first.teardown();
      await second.teardown();
    }
  });
});
