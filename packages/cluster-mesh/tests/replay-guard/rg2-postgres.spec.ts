// RG2 (R24): PostgreSQL concurrency and transaction integration on real
// PostgreSQL — two independent replicas, concurrent consumption, process
// restart (new pool + guard), rollback, database outage, ambiguous commit.

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { createPostgresReplayGuard } from '../../src/replay-guard/index.js';
import { makeReplayEnv, newPgPool, type ReplayPgPool } from './pg-fixture.js';

const POLICY = { domain: 'r22-status' } as const;

describe('RG2 replay-guard on PostgreSQL', () => {
  it('admits exactly one of many concurrent consumptions across two replicas', async () => {
    const env = await makeReplayEnv();
    const replica = await env.replica();
    try {
      env.guard.registerPolicy(POLICY);
      replica.guard.registerPolicy(POLICY);
      const proof = env.signedProof();
      const attempts = await Promise.all([
        ...Array.from({ length: 4 }, () => env.guard.consume(proof)),
        ...Array.from({ length: 4 }, () => replica.guard.consume(proof)),
      ]);
      expect(attempts.filter((d) => d.outcome === 'accepted')).toHaveLength(1);
      expect(attempts.filter((d) => d.outcome === 'replay')).toHaveLength(7);
      const distinct = await Promise.all(
        Array.from({ length: 6 }, (_, i) => replica.guard.consume(env.signedProof({ nonceId: `nonce-d${i}` }))),
      );
      expect(distinct.every((d) => d.outcome === 'accepted')).toBe(true);
    } finally {
      await replica.close();
      await env.teardown();
    }
  });

  it('survives process restart: a fresh pool and guard still refuse the proof', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      const first = await env.replica();
      first.guard.registerPolicy(POLICY);
      expect((await first.guard.consume(proof)).outcome).toBe('replay');
      await first.close();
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
