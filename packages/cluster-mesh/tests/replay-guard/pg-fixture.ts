// Each test environment owns its schema and pool, so late queries or cleanup
// from a timed-out test cannot touch another test's ledger or clock.
// Replicas use independent pools over their environment's schema.
// Without CM_PG_URL the PG specs self-skip (`describe.skipIf(!pgEnabled)`,
// like the other PostgreSQL suites); this factory still refuses loudly.

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { afterAll } from 'vitest';
import {
  createPostgresReplayGuard,
  type PgReplayClient,
  type ReplayGuard,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';
import type { ReplayGuardClockReading } from '../../src/replay-guard/postgres.js';
import { createPostgresReplayGuardForTest } from '../../src/replay-guard/postgres-test.js';
import { REPLAY_LEDGER_DDL } from '../../src/replay-guard/schema.js';

export interface ReplayPgPool {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null; command?: string }>;
  connect(): Promise<PgReplayClient>;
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

const openEnvironments = new Set<() => Promise<void>>();
afterAll(async () => {
  await Promise.allSettled([...openEnvironments].map((teardown) => teardown()));
});

export const makeReplayEnv = async (
  options: { readonly dbNowMs?: number } = {},
): Promise<ReplayTestEnv> => {
  const controlled = options.dbNowMs !== undefined;
  let now = options.dbNowMs ?? Date.now();
  let referenceNowMs = now;
  const testClock = (): ReplayGuardClockReading => ({ nowMs: now, referenceNowMs });
  const schema = `rg_${randomBytes(6).toString('hex')}`;
  const pool = newPgPool();
  try {
    const seed = controlled ? `'${new Date(now).toISOString()}'` : "date_trunc('milliseconds', clock_timestamp())";
    // One transaction keeps schema and clock provisioning atomic in the fixture.
    await pool.query(
      `CREATE SCHEMA "${schema}"; SET LOCAL search_path = "${schema}";
       ${REPLAY_LEDGER_DDL}
       INSERT INTO cm_replay_clock_state (id, high_water_at) VALUES (1, ${seed});`,
    );
  } catch (error) {
    await pool.end();
    throw error;
  }
  // Every replica pool opened through this environment is tracked here, so
  // teardown closes replicas a timed-out or failed test never closed itself.
  const replicaCloses = new Set<() => Promise<void>>();
  let cleanup: Promise<void> | undefined;
  const teardown = (): Promise<void> => cleanup ??= (async () => {
    try {
      await Promise.allSettled([...replicaCloses].map((close) => close()));
      await pool.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      openEnvironments.delete(teardown);
      await pool.end();
    }
  })();
  openEnvironments.add(teardown);
  const guard = controlled
    ? createPostgresReplayGuardForTest({ pool, schema, testClock })
    : createPostgresReplayGuard({ pool, schema });
  const env: ReplayTestEnv = {
    pool,
    schema,
    guard,
    dbNowMs: () => (controlled ? now : Date.now()),
    setDbNow: (ms) => {
      referenceNowMs = ms;
      now = ms;
    },
    /** Move the database clock without advancing the independent reference. */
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
      let closePromise: Promise<void> | undefined;
      const close = (): Promise<void> => closePromise ??= (async () => {
        replicaCloses.delete(close);
        try {
          await replicaPool.end();
        } catch {
          // Already ended (directly by a test, or by an earlier cleanup
          // path): repeated closes stay harmless instead of surfacing
          // pg's double-end error during teardown.
        }
      })();
      replicaCloses.add(close);
      return { pool: replicaPool, guard: replicaGuard, close };
    },
    teardown,
  };
  return env;
};
