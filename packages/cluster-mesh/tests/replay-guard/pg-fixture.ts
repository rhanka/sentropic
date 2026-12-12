// Shared real-PostgreSQL fixture for the replay-guard lots. One schema
// and pool per test file (worker), ledger truncated at each environment
// creation — sequential workers keep tests isolated without paying
// CREATE/DROP SCHEMA and full DDL apply per test. Replicas are
// independent pools over the same schema, like separate pods.
// Without CM_PG_URL the PG specs fail loudly in setup instead of skipping.

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import {
  createPostgresReplayGuard,
  type ReplayGuard,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';
import type { ReplayGuardClockReading } from '../../src/replay-guard/postgres.js';
import { createPostgresReplayGuardForTest } from '../../src/replay-guard/postgres-test.js';

export interface ReplayPgPool {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }>;
  connect(): Promise<{
    query(
      text: string,
      values?: readonly unknown[],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }>;
    release(error?: unknown): void;
  }>;
  end(): Promise<void>;
}

const requireModule = createRequire(import.meta.url);

export const newPgPool = (): ReplayPgPool => {
  if (!process.env.CM_PG_URL) throw new Error('replay-guard tests require real PostgreSQL via CM_PG_URL');
  const pg = requireModule('pg') as { Pool: new (options: unknown) => ReplayPgPool };
  return new pg.Pool({ connectionString: process.env.CM_PG_URL, max: 4, connectionTimeoutMillis: 2000 });
};

export interface ReplayReplica {
  readonly pool: ReplayPgPool;
  readonly guard: ReplayGuard;
  close(): Promise<void>;
}

export interface ReplayTestEnv {
  readonly pool: ReplayPgPool;
  readonly schema: string;
  readonly guard: ReplayGuard;
  dbNowMs(): number;
  setDbNow(ms: number): void;
  /** Move the clock alone, leaving the monotonic counter untouched. */
  setClockOnly(ms: number): void;
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
  replica(): Promise<ReplayReplica>;
  teardown(): Promise<void>;
}

interface SharedSchema {
  readonly pool: ReplayPgPool;
  readonly schema: string;
}

let shared: Promise<SharedSchema> | undefined;
let fixtureCleaned = false;

const cleanupReplayFixture = async (): Promise<void> => {
  if (fixtureCleaned || !shared) return;
  fixtureCleaned = true;
  try {
    const { pool, schema } = await shared;
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  } catch {
    // Best-effort file cleanup; a failed drop must not mask test results.
  }
};

afterAll(cleanupReplayFixture);

const ensureShared = (): Promise<SharedSchema> => {
  shared ??= (async () => {
    const pool = newPgPool();
    const schema = `rg_${randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    await createPostgresReplayGuard({ pool, schema }).applySchema();
    return { pool, schema };
  })();
  return shared;
};

export const makeReplayEnv = async (
  options: { readonly dbNowMs?: number } = {},
): Promise<ReplayTestEnv> => {
  const { pool, schema } = await ensureShared();
  const controlled = options.dbNowMs !== undefined;
  let now = options.dbNowMs ?? Date.now();
  let monotonic = 0;
  // The seam advances the monotonic counter in lockstep with the clock, so a
  // deliberate clock move is not a discontinuity; only `setClockOnly` is.
  const testClock = (): ReplayGuardClockReading => ({ nowMs: now, monotonicMs: monotonic });
  const resetTables = async (): Promise<void> => {
    await pool.query(`DELETE FROM "${schema}".cm_replay_ledger`);
    await pool.query(`DELETE FROM "${schema}".cm_replay_policy`);
    await pool.query(`DELETE FROM "${schema}".cm_replay_clock_state`);
    await pool.query(`INSERT INTO "${schema}".cm_replay_clock_state (id, high_water_at) VALUES (1, $1)`, [
      new Date(now).toISOString(),
    ]);
  };
  await resetTables();
  const guard = controlled
    ? createPostgresReplayGuardForTest({ pool, schema, testClock })
    : createPostgresReplayGuard({ pool, schema });
  const env: ReplayTestEnv = {
    pool,
    schema,
    guard,
    dbNowMs: () => (controlled ? now : Date.now()),
    setDbNow: (ms) => {
      monotonic += ms - now;
      now = ms;
    },
    /** Move the clock without advancing the monotonic counter: a discontinuity. */
    setClockOnly: (ms) => {
      now = ms;
    },
    signedProof: (over = {}) => ({
      tenantId: 'tenant-1',
      meshId: 'mesh-1',
      domain: 'r22-status',
      principalId: 'principal-1',
      nonceId: over.nonceId ?? `nonce-${randomBytes(8).toString('hex')}`,
      signedAtIso: over.signedAtIso ?? new Date(controlled ? now : Date.now()).toISOString(),
      ...over,
    }),
    replica: async () => {
      const replicaPool = newPgPool();
      const replicaGuard = controlled
        ? createPostgresReplayGuardForTest({ pool: replicaPool, schema, testClock })
        : createPostgresReplayGuard({ pool: replicaPool, schema });
      return { pool: replicaPool, guard: replicaGuard, close: () => replicaPool.end() };
    },
    teardown: async () => {
      await resetTables();
    },
  };
  return env;
};
