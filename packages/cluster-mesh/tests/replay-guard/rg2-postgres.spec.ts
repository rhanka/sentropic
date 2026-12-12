// RG2 (R24): PostgreSQL concurrency and transaction integration on real
// PostgreSQL — two independent replicas, concurrent consumption, process
// restart (new pool + guard), rollback, database outage, ambiguous commit.

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  ReplayGuardConfigError,
  ReplayGuardUnavailableError,
  createPostgresReplayGuard,
  digestReplayIdentifier,
  type ReplaySqlSession,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';
import { makeReplayEnv, newPgPool, type ReplayPgPool } from './pg-fixture.js';
import { pgEnabled } from '../storage/pg-driver.js';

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

const resetEffects = async (env: ReplayEnv): Promise<string> => {
  const table = `"${env.schema}".rg_effects`;
  await env.pool.query(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY)`);
  await env.pool.query(`TRUNCATE ${table}`);
  return table;
};

const effectIds = async (env: ReplayEnv): Promise<string[]> => {
  const { rows } = await env.pool.query(`SELECT id FROM "${env.schema}".rg_effects ORDER BY id`);
  return rows.map((r) => String(r.id));
};

type PgClient = Awaited<ReturnType<ReplayPgPool['connect']>>;
type CommitInterceptor = (
  client: PgClient,
) => Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }>;

const interceptCommitPool = (
  realPool: ReplayPgPool,
  onCommit: CommitInterceptor,
  onRelease?: (error: unknown) => void,
): ReplayPgPool => ({
  query: (text, values) => realPool.query(text, values),
  end: () => realPool.end(),
  connect: async () => {
    const client = await realPool.connect();
    return {
      release: (error?: unknown) => {
        onRelease?.(error);
        client.release(error);
      },
      query: async (text, values) =>
        text === 'COMMIT' ? onCommit(client) : client.query(text, values),
    };
  },
});

describe.skipIf(!pgEnabled)('RG2 replay-guard on PostgreSQL', () => {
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
      // Distinct proofs are all accepted: the guard refuses duplicates only.
      const distinct = await Promise.all(
        Array.from({ length: 6 }, (_, i) => replica.guard.consume(env.signedProof({ nonceId: `nonce-d${i}` }))),
      );
      expect(distinct.every((d) => d.outcome === 'accepted')).toBe(true);
    } finally {
      await replica.close();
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

  it('rolls back transactional consumption and commits it atomically with domain writes', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const proof = env.signedProof({ nonceId: 'atomic-1' });
      await expect(
        env.guard.withTransaction(async (tx) => {
          expect((await env.guard.consumeInTransaction(tx, proof)).outcome).toBe('accepted');
          await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['rolled-back']);
          throw new Error('rollback please');
        }),
      ).rejects.toThrow('rollback please');
      expect(await effectIds(env)).toEqual([]);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
      // Rolled back: the same proof may be attempted again, exactly once.
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      // Committed transactional consumption and domain write land together.
      const proof2 = env.signedProof({ nonceId: 'atomic-2' });
      const committed = await env.guard.withTransaction(async (tx) => {
        const decision = await env.guard.consumeInTransaction(tx, proof2);
        await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['committed']);
        return decision;
      });
      expect(committed.outcome).toBe('accepted');
      expect(await effectIds(env)).toEqual(['committed']);
      expect((await env.guard.consume(proof2)).outcome).toBe('replay');
    } finally {
      await env.teardown();
    }
  });

  it('rejects consumption outside a transaction issued by this guard', async () => {
    const env = await makeReplayEnv();
    const replica = await env.replica();
    try {
      env.guard.registerPolicy(POLICY);
      replica.guard.registerPolicy(POLICY);
      const toPgPlaceholders = (sql: string): string => {
        let index = 0;
        return sql.replace(/\?/g, () => `$${(index += 1)}`);
      };
      const autocommitTx: ReplaySqlSession = {
        all: async (sql, params = []) => (await env.pool.query(toPgPlaceholders(sql), params)).rows,
        run: async (sql, params = []) => ({ changes: (await env.pool.query(toPgPlaceholders(sql), params)).rowCount ?? 0 }),
      };
      const proof = env.signedProof({ nonceId: 'brand-1' });
      await expect(env.guard.consumeInTransaction(autocommitTx, proof)).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      let captured: ReplaySqlSession | undefined;
      await env.guard.withTransaction(async (tx) => {
        captured = tx;
      });
      await expect(env.guard.consumeInTransaction(captured as ReplaySqlSession, proof)).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      await replica.guard.withTransaction(async (tx) => {
        await expect(env.guard.consumeInTransaction(tx, proof)).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      });
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await replica.close();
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

  it('verifies the COMMIT command tag: a ROLLBACK tag is a failure', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const pool = interceptCommitPool(realPool, async (client) => {
        await client.query('ROLLBACK');
        return { rows: [], rowCount: 0, command: 'ROLLBACK' };
      });
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      guard.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'tag-1' });
      await expect(
        guard.withTransaction(async (tx) => {
          expect((await guard.consumeInTransaction(tx, proof)).outcome).toBe('accepted');
          await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['tag-rollback']);
        }),
      ).rejects.toThrow(/commit/i);
      expect(await effectIds(env)).toEqual([]);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

  it('handles ambiguous commit when landed: consumption and domain write replay safely', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const pool = interceptCommitPool(realPool, async (client) => {
        await client.query('COMMIT');
        throw new Error('connection lost after commit');
      });
      const ambiguous = createPostgresReplayGuard({ pool, schema: env.schema });
      ambiguous.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'ambig-landed-1' });
      await expect(
        ambiguous.withTransaction(async (tx) => {
          await ambiguous.consumeInTransaction(tx, proof);
          await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['ambig-committed']);
        }),
      ).rejects.toThrow('connection lost after commit');
      expect(await effectIds(env)).toEqual(['ambig-committed']);
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      const proof2 = env.signedProof({ nonceId: 'ambig-landed-2' });
      expect((await ambiguous.consume(proof2)).outcome).toBe('unavailable');
      expect((await env.guard.consume(proof2)).outcome).toBe('replay');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'nonce-fresh' }))).outcome).toBe('accepted');
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

  it('handles ambiguous commit when not landed: nothing is consumed and retry proceeds once', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const pool = interceptCommitPool(realPool, async (client) => {
        await client.query('ROLLBACK');
        throw new Error('connection lost before commit');
      });
      const ambiguous = createPostgresReplayGuard({ pool, schema: env.schema });
      ambiguous.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'ambig-lost-1' });
      await expect(
        ambiguous.withTransaction(async (tx) => {
          await ambiguous.consumeInTransaction(tx, proof);
          await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['ambig-rolled-back']);
        }),
      ).rejects.toThrow('connection lost before commit');
      expect(await effectIds(env)).toEqual([]);
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      const proof2 = env.signedProof({ nonceId: 'ambig-lost-2' });
      expect((await ambiguous.consume(proof2)).outcome).toBe('unavailable');
      expect((await env.guard.consume(proof2)).outcome).toBe('accepted');
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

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
      } catch (error) {
        await competitor.query('ROLLBACK').catch(() => undefined);
        competitor.release();
        throw error;
      }
      competitor.release();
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
      } catch (error) {
        await competitor.query('ROLLBACK').catch(() => undefined);
        competitor.release();
        throw error;
      }
      competitor.release();
      expect((await pending).outcome).toBe('expired');
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('prevents callers from terminating the transaction and rejects released sessions', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      let captured: ReplaySqlSession | undefined;
      await env.guard.withTransaction(async (tx) => {
        captured = tx;
        // Caller-controlled transaction termination is refused at the boundary,
        // including when it is smuggled into a multi-statement or commented SQL.
        await expect(tx.run('COMMIT')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.run('ROLLBACK')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.run('BEGIN')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.run('SELECT 1; COMMIT')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.run('  -- comment\n  commit')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.run('SELECT 1; SELECT 2')).rejects.toBeInstanceOf(ReplayGuardConfigError);
        await expect(tx.all("/* outer /* inner */ comment */ SELECT 'literal; -- ?' AS value;"))
          .resolves.toEqual([{ value: 'literal; -- ?' }]);
        await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['still-open']);
        // The rejected statements left the transaction owned by the guard, so
        // transactional consumption still works and commits with the write.
        expect((await env.guard.consumeInTransaction(tx, env.signedProof({ nonceId: 'owned-1' }))).outcome).toBe(
          'accepted',
        );
      });
      expect(await effectIds(env)).toEqual(['still-open']);
      // Captured session methods die with the transaction, never autocommit.
      await expect((captured as ReplaySqlSession).run('SELECT 1')).rejects.toBeInstanceOf(
        ReplayGuardUnavailableError,
      );
      await expect((captured as ReplaySqlSession).all('SELECT 1')).rejects.toBeInstanceOf(
        ReplayGuardUnavailableError,
      );
      await expect(
        env.guard.consumeInTransaction(captured as ReplaySqlSession, env.signedProof()),
      ).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
    } finally {
      await env.teardown();
    }
  });

  it('refuses to commit a transaction whose freshness recheck failed, even when the callback swallows it', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const proof = env.signedProof({ nonceId: 'recheck-rollback' });
      const competitor = await beginUncommittedInsert(env, proof, iso(T0 + 330_000));
      let swallowed: unknown;
      const pending = env.guard.withTransaction(async (tx) => {
        await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['before-failure']);
        try {
          await env.guard.consumeInTransaction(tx, proof);
        } catch (error) {
          // Deliberately swallowed: a swallowed application error is not a
          // PostgreSQL transaction failure, so the guard must still refuse.
          swallowed = error;
        }
      });
      pending.catch(() => undefined);
      try {
        await waitForLedgerWaiter(env);
        env.setDbNow(T0 + 301_000);
        await competitor.query('ROLLBACK');
      } catch (error) {
        await competitor.query('ROLLBACK').catch(() => undefined);
        competitor.release();
        throw error;
      }
      competitor.release();
      await expect(pending).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      expect(swallowed).toBeInstanceOf(ReplayGuardUnavailableError);
      expect(await effectIds(env)).toEqual([]);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
      expect((await env.guard.snapshot()).decisions).toEqual({ 'r22-status:unavailable': 1 });
    } finally {
      await env.teardown();
    }
  });

  it('refuses session operations after a swallowed freshness failure', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const proof = env.signedProof({ nonceId: 'recheck-session-refusal' });
      const competitor = await beginUncommittedInsert(env, proof, iso(T0 + 330_000));
      let swallowed: unknown;
      const pending = env.guard.withTransaction(async (tx) => {
        await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['before-failure']);
        try {
          await env.guard.consumeInTransaction(tx, proof);
        } catch (error) {
          swallowed = error;
        }
        // The session is rollback-only from the failure on: follow-up work
        // must be refused here, inside the callback, not only at commit.
        await expect(tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['after-failure']))
          .rejects.toBe(swallowed);
        await expect(tx.all('SELECT 1')).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
        await expect(
          env.guard.consumeInTransaction(tx, env.signedProof({ nonceId: 'after-failure' })),
        ).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      });
      pending.catch(() => undefined);
      try {
        await waitForLedgerWaiter(env);
        env.setDbNow(T0 + 301_000);
        await competitor.query('ROLLBACK');
      } catch (error) {
        await competitor.query('ROLLBACK').catch(() => undefined);
        competitor.release();
        throw error;
      }
      competitor.release();
      await expect(pending).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      expect(swallowed).toBeInstanceOf(ReplayGuardUnavailableError);
      expect(await effectIds(env)).toEqual([]);
      const { rows } = await env.pool.query(`SELECT count(*) AS c FROM "${env.schema}".cm_replay_ledger`);
      expect(Number(rows[0]?.c)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it.each([
    'withTransaction', 'assertReady', 'applySchema',
  ] as const)('refuses %s when BEGIN lacks a command tag', async (operation) => {
    const env = await makeReplayEnv();
    const statements: string[] = [];
    const releases: unknown[] = [];
    const pool: ReplayPgPool = {
      query: (text, values) => env.pool.query(text, values),
      end: () => env.pool.end(),
      connect: async () => {
        const client = await env.pool.connect();
        return {
          release: (error) => { releases.push(error); client.release(error); },
          query: async (statement, values) => {
            const text = typeof statement === 'string' ? statement : statement.text;
            statements.push(text);
            const result = await client.query(statement, values);
            return text === 'BEGIN' ? { ...result, command: undefined } : result;
          },
        };
      },
    };
    try {
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      let callbackRan = false;
      const result = operation === 'withTransaction'
        ? guard.withTransaction(async () => { callbackRan = true; })
        : guard[operation]();
      await expect(result).rejects.toThrow(/begin not confirmed/);
      expect(callbackRan).toBe(false);
      expect(statements).toEqual(['BEGIN']);
      expect(releases).toHaveLength(1);
      expect(releases[0]).toBeInstanceOf(Error);
    } finally {
      await env.teardown();
    }
  });

  it('treats a missing COMMIT command tag as a failure and discards the connection', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    const releases: unknown[] = [];
    try {
      env.guard.registerPolicy(POLICY);
      const effects = await resetEffects(env);
      const pool = interceptCommitPool(
        realPool,
        async (client) => {
          await client.query('COMMIT');
          return { rows: [], rowCount: 0 };
        },
        (error) => releases.push(error),
      );
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      guard.registerPolicy(POLICY);
      const proof = env.signedProof({ nonceId: 'tag-missing' });
      await expect(
        guard.withTransaction(async (tx) => {
          expect((await guard.consumeInTransaction(tx, proof)).outcome).toBe('accepted');
          await tx.run(`INSERT INTO ${effects} (id) VALUES (?)`, ['missing-tag']);
        }),
      ).rejects.toThrow(/commit not confirmed/);
      expect(releases).toHaveLength(1);
      expect(releases[0]).toBeInstanceOf(Error);
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

  it('accounts an ambiguous transactional commit as unavailable, never accepted', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    try {
      env.guard.registerPolicy(POLICY);
      const pool = interceptCommitPool(realPool, async (client) => {
        await client.query('COMMIT');
        throw new Error('connection lost after commit');
      });
      const ambiguous = createPostgresReplayGuard({ pool, schema: env.schema });
      ambiguous.registerPolicy(POLICY);
      await expect(
        ambiguous.withTransaction((tx) => ambiguous.consumeInTransaction(tx, env.signedProof({ nonceId: 'metric-ambig' }))),
      ).rejects.toThrow('connection lost after commit');
      const snap = await ambiguous.snapshot();
      expect(snap.decisions['r22-status:accepted'] ?? 0).toBe(0);
      expect(snap.decisions['r22-status:unavailable']).toBe(1);
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

  it('discards the connection when the transactional rollback itself fails', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    const releases: unknown[] = [];
    try {
      env.guard.registerPolicy(POLICY);
      const pool: ReplayPgPool = {
        query: (text, values) => realPool.query(text, values),
        end: () => realPool.end(),
        connect: async () => {
          const client = await realPool.connect();
          return {
            release: (error?: unknown) => {
              releases.push(error);
              client.release(error);
            },
            query: async (text, values) =>
              text === 'ROLLBACK' ? Promise.reject(new Error('rollback lost')) : client.query(text, values),
          };
        },
      };
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      guard.registerPolicy(POLICY);
      await expect(
        guard.withTransaction(async () => {
          throw new Error('operation failed');
        }),
      ).rejects.toThrow('operation failed');
      expect(releases).toHaveLength(1);
      expect(releases[0]).toBeInstanceOf(Error);
    } finally {
      await realPool.end().catch(() => undefined);
      await env.teardown();
    }
  });

  it('seals the session before asking the client to confirm commit', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    let captured: ReplaySqlSession;
    const pool = interceptCommitPool(realPool, async (client) => {
      await expect(captured.all('SELECT 1')).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      return client.query('COMMIT');
    });
    try {
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      await guard.withTransaction(async (tx) => { captured = tx; });
    } finally {
      await realPool.end();
      await env.teardown();
    }
  });

  it('rolls back when the callback returns with unsettled work', async () => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    let complete: (() => void) | undefined;
    let pending: Promise<unknown> | undefined;
    const pool: ReplayPgPool = {
      query: (text, values) => realPool.query(text, values),
      end: () => realPool.end(),
      connect: async () => {
        const client = await realPool.connect();
        return {
          release: (error) => client.release(error),
          query: async (text, values) => {
            if ((typeof text === 'string' ? text : text.text) === 'SELECT 1') {
              await new Promise<void>((resolve) => { complete = resolve; });
            }
            return client.query(text, values);
          },
        };
      },
    };
    try {
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      await expect(guard.withTransaction(async (tx) => {
        pending = tx.all('SELECT 1').catch(() => undefined);
        queueMicrotask(() => complete?.());
      })).rejects.toThrow(/unsettled/);
    } finally {
      complete?.();
      await pending;
      await realPool.end();
      await env.teardown();
    }
  });

  it.each(['transaction', 'readiness'] as const)('discards a %s connection with a missing ROLLBACK tag', async (path) => {
    const env = await makeReplayEnv();
    const realPool = newPgPool();
    const releases: unknown[] = [];
    const pool: ReplayPgPool = {
      query: (text, values) => realPool.query(text, values),
      end: () => realPool.end(),
      connect: async () => {
        const client = await realPool.connect();
        return {
          release: (error) => { releases.push(error); client.release(error); },
          query: async (text, values) => {
            const result = await client.query(text, values);
            return text === 'ROLLBACK' ? { ...result, command: undefined } : result;
          },
        };
      },
    };
    try {
      const guard = createPostgresReplayGuard({ pool, schema: env.schema });
      if (path === 'readiness') await expect(guard.assertReady()).rejects.toThrow(/rollback/i);
      else await expect(guard.withTransaction(async () => { throw new Error('callback failed'); })).rejects.toThrow('callback failed');
      expect(releases).toEqual([expect.any(Error)]);
    } finally {
      await realPool.end();
      await env.teardown();
    }
  });
});
