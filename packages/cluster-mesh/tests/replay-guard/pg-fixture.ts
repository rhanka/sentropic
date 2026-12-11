// Shared real-PostgreSQL fixture for the replay-guard lots. One fresh
// schema per environment; replicas are independent pools and guard
// instances over the same schema, like separate pods on one tenant DB.
// Without CM_PG_URL the PG specs fail loudly in setup instead of skipping.

import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import {
  createPostgresReplayGuard,
  type ReplayGuard,
  type VerifiedReplayProof,
} from '../../src/replay-guard/index.js';

export interface ReplayPgPool {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  connect(): Promise<{
    query(
      text: string,
      values?: readonly unknown[],
    ): Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
    release(): void;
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
  signedProof(over?: Partial<VerifiedReplayProof>): VerifiedReplayProof;
  replica(): Promise<ReplayReplica>;
  teardown(): Promise<void>;
}

export const makeReplayEnv = async (
  options: { readonly dbNowMs?: number } = {},
): Promise<ReplayTestEnv> => {
  const pool = newPgPool();
  const schema = `rg_${randomBytes(6).toString('hex')}`;
  await pool.query(`CREATE SCHEMA "${schema}"`);
  const controlled = options.dbNowMs !== undefined;
  let now = options.dbNowMs ?? Date.now();
  const dbNowMs = controlled ? () => now : undefined;
  const guard = createPostgresReplayGuard({ pool, schema, ...(dbNowMs ? { dbNowMs } : {}) });
  await guard.applySchema();
  const env: ReplayTestEnv = {
    pool,
    schema,
    guard,
    dbNowMs: () => (controlled ? now : Date.now()),
    setDbNow: (ms) => {
      now = ms;
    },
    signedProof: (over = {}) => ({
      tenantId: 'tenant-1',
      meshId: 'mesh-1',
      domain: 'r22-status',
      principalId: 'principal-1',
      nonceId: 'nonce-1',
      signedAtIso: new Date(controlled ? now : Date.now()).toISOString(),
      ...over,
    }),
    replica: async () => {
      const replicaPool = newPgPool();
      const replicaGuard = createPostgresReplayGuard({
        pool: replicaPool,
        schema,
        ...(dbNowMs ? { dbNowMs } : {}),
      });
      return { pool: replicaPool, guard: replicaGuard, close: () => replicaPool.end() };
    },
    teardown: async () => {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    },
  };
  return env;
};
