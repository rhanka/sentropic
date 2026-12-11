// RG3 (R24): freshness, purge and operational controls. Expiry derives
// from the signed acceptance deadline (signedAt + window + margin), not
// a fixed TTL from consumption; future-dated proofs are retained for
// their full signed horizon; purge never evicts unexpired entries.

import { describe, expect, it } from 'vitest';
import { ReplayGuardConfigError, evaluateReplayFreshness } from '../../src/replay-guard/index.js';
import { makeReplayEnv } from './pg-fixture.js';

const T0 = Date.parse('2026-12-11T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

describe('RG3 replay-guard freshness and purge', () => {
  it('pins the ±window freshness boundary', () => {
    const windowMs = 300_000;
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 + windowMs, windowMs })).toBe('fresh');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 + windowMs + 1, windowMs })).toBe('expired');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 - windowMs, windowMs })).toBe('fresh');
    expect(evaluateReplayFreshness({ signedAtMs: T0, nowMs: T0 - windowMs - 1, windowMs })).toBe('future');
  });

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
});
