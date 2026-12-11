// RG2 (R24): PostgreSQL concurrency and transaction integration on real
// PostgreSQL — two independent replicas, concurrent consumption, process
// restart (new pool + guard), rollback, database outage, ambiguous commit.

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createPostgresReplayGuard, digestReplayIdentifier, type VerifiedReplayProof } from '../../src/replay-guard/index.js';
import { makeReplayEnv, newPgPool, type ReplayPgPool } from './pg-fixture.js';

const POLICY = { domain: 'r22-status' } as const;
const T0 = Date.parse('2026-12-11T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();
type ReplayEnv = Awaited<ReturnType<typeof makeReplayEnv>>;

const waitForLedgerWaiter = async (env: ReplayEnv): Promise<void> => {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await env.pool.query(
      "SELECT count(*) AS c FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1",
      [`%${env.schema}%cm_replay_ledger%`],
    );
    if (Number(rows[0]?.c ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('consume did not reach database contention');
};

const beginUncommittedInsert = async (env: ReplayEnv, proof: VerifiedReplayProof, expiresAtIso: string) => {
  const client = await env.pool.connect();
  await client.query('BEGIN');
  await client.query(
    `INSERT INTO "${env.schema}".cm_replay_ledger (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at) VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      proof.tenantId,
      proof.meshId,
      proof.domain,
      digestReplayIdentifier('principal', proof.principalId),
      digestReplayIdentifier('nonce', proof.nonceId),
      expiresAtIso,
    ],
  );
  return client;
};

describe('RG2 replay-guard on PostgreSQL', () => {
  it('admits exactly one under deterministic contention when the competitor commits', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'race-commit' });
      const competitor = await beginUncommittedInsert(env, proof, iso(Date.now() + 600_000));
      const pending = env.guard.consume(proof);
      pending.catch(() => undefined);
      try {
        await waitForLedgerWaiter(env);
        await competitor.query('COMMIT');
      } finally {
        competitor.release();
      }
      expect((await pending).outcome).toBe('replay');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(1);
    } finally {
      await env.teardown();
    }
  });

  it('rechecks freshness after winning contention against a rolled-back competitor', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'race-rollback' });
      const competitor = await beginUncommittedInsert(env, proof, iso(T0 + 330_000));
      const pending = env.guard.consume(proof);
      pending.catch(() => undefined);
      try {
        await waitForLedgerWaiter(env);
        env.setDbNow(T0 + 301_000);
        await competitor.query('ROLLBACK');
      } finally {
        competitor.release();
      }
      expect((await pending).outcome).toBe('expired');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('survives restart after closing the original pool', async () => {
    const env = await makeReplayEnv();
    try {
      const first = await env.replica();
      first.guard.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'restart-1' });
      expect((await first.guard.consume(proof)).outcome).toBe('accepted');
      await first.close();
      expect((await first.guard.consume(proof)).outcome).toBe('unavailable');
      const second = await env.replica();
      second.guard.registerPolicy(POLICY);
      expect((await second.guard.consume(proof)).outcome).toBe('replay');
      await second.close();
    } finally {
      await env.teardown();
    }
  });

  it('rolls back transactional consumption and commits it atomically', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const proof = env.signedProof();
      await expect(
        env.guard.withTransaction(async (tx) => {
          expect((await env.guard.consumeInTransaction(tx, proof)).outcome).toBe('accepted');
          throw new Error('rollback please');
        }),
      ).rejects.toThrow('rollback please');
      // Rolled back: the same proof may be attempted again, exactly once.
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      // Committed transactional consumption is durable.
      const proof2 = env.signedProof({ nonceId: 'nonce-2' });
      const committed = await env.guard.withTransaction((tx) => env.guard.consumeInTransaction(tx, proof2));
      expect(committed.outcome).toBe('accepted');
      expect((await env.guard.consume(proof2)).outcome).toBe('replay');
    } finally {
      await env.teardown();
    }
  });

  it('fails closed as unavailable on database outage, never as accepted', async () => {
    const pg = createRequire(import.meta.url)('pg') as { Pool: new (options: unknown) => ReplayPgPool };
    const deadPool = new pg.Pool({
      connectionString: 'postgresql://postgres:qualification-only@127.0.0.1:59999/storage_test',
      connectionTimeoutMillis: 500,
      max: 1,
    });
    try {
      const dead = createPostgresReplayGuard({ pool: deadPool, schema: 'rg_dead' });
      dead.registerPolicy(POLICY);
      expect((await dead.consume({ tenantId: 't', meshId: 'm', domain: 'r22-status', principalId: 'p', nonceId: 'n', signedAtIso: new Date().toISOString() })).outcome).toBe('unavailable');
      await expect(dead.assertReady()).rejects.toThrow();
    } finally {
      await deadPool.end().catch(() => undefined);
    }
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const { pool } = await env.replica();
      const ended = createPostgresReplayGuard({ pool, schema: env.schema });
      ended.registerPolicy(POLICY);
      await pool.end();
      expect((await ended.consume(env.signedProof())).outcome).toBe('unavailable');
    } finally {
      await env.teardown();
    }
  });

  it('handles ambiguous commit safely: landed consumption replays, fresh nonce proceeds', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const realPool = newPgPool();
      // Pool wrapper whose COMMIT really commits, then reports failure:
      // the caller cannot know the outcome (ambiguous commit).
      const ambiguousPool: ReplayPgPool = {
        query: (text, values) => realPool.query(text, values),
        end: () => realPool.end(),
        connect: async () => {
          const client = await realPool.connect();
          return {
            release: () => client.release(),
            query: async (text: string, values?: readonly unknown[]) => {
              if (text === 'COMMIT') {
                await client.query(text, values);
                throw new Error('connection lost after commit');
              }
              return client.query(text, values);
            },
          };
        },
      };
      const ambiguous = createPostgresReplayGuard({ pool: ambiguousPool, schema: env.schema });
      ambiguous.registerPolicy(POLICY);
      const proof = env.signedProof();
      await expect(
        ambiguous.withTransaction((tx) => ambiguous.consumeInTransaction(tx, proof)),
      ).rejects.toThrow('connection lost after commit');
      // The commit landed: retrying the same proof is a replay (safe), and
      // guidance to use a fresh nonce still works exactly once.
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'nonce-fresh' }))).outcome).toBe('accepted');
    } finally {
      await env.teardown();
    }
  });
});
