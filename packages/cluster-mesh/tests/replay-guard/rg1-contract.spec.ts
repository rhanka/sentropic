// RG1 (R24): capability contract, schema and assembly on real PostgreSQL.
// Missing guard refuses startup or protected access; duplicate consumption
// is refused; namespaces isolate by tenant, mesh, domain and principal.

import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import {
  ReplayGuardConfigError,
  ReplayGuardUnavailableError,
  assertReplayGuardConfigured,
  createPostgresReplayGuard,
} from '../../src/replay-guard/index.js';
import { makeReplayEnv, newPgPool, type ReplayPgPool } from './pg-fixture.js';
import { pgEnabled } from '../storage/pg-driver.js';

const POLICY = { domain: 'r22-status' } as const;
const T0 = Date.parse('2026-12-11T12:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

describe.skipIf(!pgEnabled)('RG1 replay-guard contract', () => {
  it('refuses startup without a guard and protected access without a policy', async () => {
    expect(() => assertReplayGuardConfigured(undefined)).toThrow(ReplayGuardConfigError);
    expect(() => assertReplayGuardConfigured(null)).toThrow(ReplayGuardConfigError);
    expect(() => createPostgresReplayGuard({ schema: 'x' } as never)).toThrow(ReplayGuardConfigError);
    const env = await makeReplayEnv();
    try {
      // No policy registered: protected access fails closed, consuming nothing.
      expect((await env.guard.consume(env.signedProof())).outcome).toBe('invalid');
      env.guard.registerPolicy(POLICY);
      await env.guard.assertReady();
      expect((await env.guard.consume(env.signedProof())).outcome).toBe('accepted');
    } finally {
      await env.teardown();
    }
  });

  it('refuses a clock override on the production constructor', async () => {
    const pool = newPgPool();
    try {
      // The production entry point has no clock seam: the database clock is the
      // only authoritative time source, so any override is a configuration error.
      expect(() =>
        createPostgresReplayGuard({ pool, schema: 'rg_clock', testNowMs: () => T0 } as never),
      ).toThrow(ReplayGuardConfigError);
      expect(() =>
        createPostgresReplayGuard({ pool, schema: 'rg_clock', nowMs: () => T0 } as never),
      ).toThrow(ReplayGuardConfigError);
    } finally {
      await pool.end();
    }
  });

  it('refuses readiness until the ledger schema is applied', async () => {
    const pool = newPgPool();
    const schema = `rg_${randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      const guard = createPostgresReplayGuard({ pool, schema });
      await expect(guard.assertReady()).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      await guard.applySchema();
      await expect(guard.assertReady()).resolves.toBeUndefined();
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it('refuses duplicate consumption of the same proof', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      const proof = env.signedProof();
      expect((await env.guard.consume(proof)).outcome).toBe('accepted');
      expect((await env.guard.consume(proof)).outcome).toBe('replay');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'nonce-2' }))).outcome).toBe('accepted');
    } finally {
      await env.teardown();
    }
  });

  it('isolates consumption by tenant, mesh, domain and principal', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      env.guard.registerPolicy({ domain: 'ceremony-poll' });
      const base = env.signedProof();
      expect((await env.guard.consume(base)).outcome).toBe('accepted');
      expect((await env.guard.consume({ ...base, tenantId: 'tenant-2' })).outcome).toBe('accepted');
      expect((await env.guard.consume({ ...base, meshId: 'mesh-2' })).outcome).toBe('accepted');
      expect((await env.guard.consume({ ...base, domain: 'ceremony-poll' })).outcome).toBe('accepted');
      expect((await env.guard.consume({ ...base, principalId: 'principal-2' })).outcome).toBe('accepted');
      expect((await env.guard.consume(base)).outcome).toBe('replay');
    } finally {
      await env.teardown();
    }
  });

  it('refuses invalid proofs and stores digests, never raw identifiers', async () => {
    const env = await makeReplayEnv();
    try {
      env.guard.registerPolicy(POLICY);
      expect((await env.guard.consume(env.signedProof({ nonceId: '' }))).outcome).toBe('invalid');
      expect((await env.guard.consume(env.signedProof({ principalId: '' }))).outcome).toBe('invalid');
      expect((await env.guard.consume(env.signedProof({ signedAtIso: 'not-a-date' }))).outcome).toBe('invalid');
      expect((await env.guard.consume(env.signedProof({ nonceId: 'n'.repeat(513) }))).outcome).toBe('invalid');
      expect((await env.guard.consume(env.signedProof())).outcome).toBe('accepted');
      const { rows } = await env.pool.query(
        `SELECT principal_digest, nonce_digest, consumed_at, expires_at FROM "${env.schema}".cm_replay_ledger`,
      );
      expect(rows).toHaveLength(1);
      const row = rows[0] as Record<string, unknown>;
      expect(String(row.principal_digest)).toMatch(/^[0-9a-f]{64}$/);
      expect(String(row.nonce_digest)).toMatch(/^[0-9a-f]{64}$/);
      expect(String(row.principal_digest)).not.toContain('principal-1');
      expect(String(row.nonce_digest)).not.toContain('nonce-1');
      expect(Date.parse(String(row.expires_at))).toBeGreaterThan(Date.parse(String(row.consumed_at)));
    } finally {
      await env.teardown();
    }
  });

  it('refuses readiness when an existing ledger lacks the required schema', async () => {
    const pool = newPgPool();
    const schema = `rg_${randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      await pool.query(`CREATE TABLE "${schema}".cm_replay_ledger (tenant_id TEXT NOT NULL)`);
      const guard = createPostgresReplayGuard({ pool, schema });
      // Applying the schema may refuse the incompatible table; readiness must refuse regardless.
      await guard.applySchema().catch(() => undefined);
      await expect(guard.assertReady()).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it('enforces the database-stored namespace policy identically on every replica', async () => {
    const env = await makeReplayEnv({ dbNowMs: T0 });
    const divergent = await env.replica();
    const aligned = await env.replica();
    try {
      env.guard.registerPolicy(POLICY);
      expect((await env.guard.consume(env.signedProof({ nonceId: 'seed-1' }))).outcome).toBe('accepted');
      divergent.guard.registerPolicy({ domain: 'r22-status', windowSec: 600 });
      aligned.guard.registerPolicy(POLICY);
      const stale = env.signedProof({ signedAtIso: iso(T0 - 400_000), nonceId: 'stale-1' });
      expect((await divergent.guard.consume(stale)).outcome).toBe('unavailable');
      expect((await aligned.guard.consume(stale)).outcome).toBe('expired');
      // Readiness must agree with consumption: a replica carrying incompatible
      // policy rules may not report ready while it refuses every valid proof.
      expect((await divergent.guard.snapshot()).ready).toBe(false);
      expect((await aligned.guard.snapshot()).ready).toBe(true);
    } finally {
      await divergent.close();
      await aligned.close();
      await env.teardown();
    }
  });

  it.each([
    'read-only ledger',
    'missing consumed_at INSERT privilege',
  ] as const)('refuses readiness with %s', async (permissions) => {
    const env = await makeReplayEnv();
    const role = `rg_ro_${randomBytes(4).toString('hex')}`;
    let restrictedPool: ReplayPgPool | undefined;
    try {
      env.guard.registerPolicy(POLICY);
      const db = await env.pool.query('SELECT current_database() AS db');
      const database = String(db.rows[0]?.db);
      // Permit reads and supporting table writes to isolate ledger privileges.
      await env.pool.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'probe-only'`);
      await env.pool.query(`GRANT CONNECT ON DATABASE "${database}" TO "${role}"`);
      await env.pool.query(`GRANT USAGE ON SCHEMA "${env.schema}" TO "${role}"`);
      await env.pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA "${env.schema}" TO "${role}"`);
      await env.pool.query(
        `GRANT INSERT, UPDATE ON "${env.schema}".cm_replay_policy, "${env.schema}".cm_replay_clock_state TO "${role}"`,
      );
      // information_schema.table_constraints only exposes a table's constraints
      // to roles holding a privilege other than SELECT on it, so a SELECT-only
      // role cannot verify the schema at all. REFERENCES keeps every table
      // read-only for writes while letting readiness reach the write probe this
      // test is about.
      await env.pool.query(`GRANT REFERENCES ON ALL TABLES IN SCHEMA "${env.schema}" TO "${role}"`);
      if (permissions === 'missing consumed_at INSERT privilege') {
        const ledger = `"${env.schema}".cm_replay_ledger`;
        await env.pool.query(`GRANT INSERT (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest, expires_at),
          DELETE ON ${ledger} TO "${role}"`);
      }
      const url = new URL(String(process.env.CM_PG_URL));
      url.username = role;
      url.password = 'probe-only';
      const pg = createRequire(import.meta.url)('pg') as { Pool: new (options: unknown) => ReplayPgPool };
      restrictedPool = new pg.Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 5000 });
      const restricted = createPostgresReplayGuard({ pool: restrictedPool, schema: env.schema });
      restricted.registerPolicy(POLICY);
      await expect(restricted.assertReady()).rejects.toThrow(/not writable/);
    } finally {
      if (restrictedPool) await restrictedPool.end().catch(() => undefined);
      await env.pool.query(`DROP OWNED BY "${role}"`).catch(() => undefined);
      await env.pool.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
      await env.teardown();
    }
  });

  it.each(['INSERT', 'DELETE'] as const)('refuses readiness when a trigger suppresses the probe %s', async (command) => {
    const env = await makeReplayEnv();
    const schema = `"${env.schema}"`;
    try {
      await env.pool.query(`CREATE FUNCTION ${schema}.suppress_probe_write() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NULL; END; $$;
        CREATE TRIGGER suppress_probe_write BEFORE ${command} ON ${schema}.cm_replay_ledger
        FOR EACH ROW EXECUTE FUNCTION ${schema}.suppress_probe_write()`);
      await expect(env.guard.assertReady()).rejects.toThrow(/not writable/);
      const { rows } = await env.pool.query(`SELECT count(*) AS count FROM ${schema}.cm_replay_ledger`);
      expect(Number(rows[0]?.count)).toBe(0);
    } finally {
      await env.teardown();
    }
  });

  it('refuses readiness when a supporting table lost its primary key', async () => {
    const pool = newPgPool();
    const schema = `rg_${randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      await createPostgresReplayGuard({ pool, schema }).applySchema();
      await pool.query(`ALTER TABLE "${schema}".cm_replay_meta DROP CONSTRAINT cm_replay_meta_pkey`);
      const guard = createPostgresReplayGuard({ pool, schema });
      await expect(guard.assertReady()).rejects.toThrow(/primary key of cm_replay_meta/);
      expect((await guard.snapshot()).ready).toBe(false);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it('refuses readiness when a required column is nullable', async () => {
    const pool = newPgPool();
    const schema = `rg_${randomBytes(6).toString('hex')}`;
    await pool.query(`CREATE SCHEMA "${schema}"`);
    try {
      await createPostgresReplayGuard({ pool, schema }).applySchema();
      await pool.query(`ALTER TABLE "${schema}".cm_replay_ledger ALTER COLUMN expires_at DROP NOT NULL`);
      const guard = createPostgresReplayGuard({ pool, schema });
      await expect(guard.assertReady()).rejects.toThrow(/schema mismatch at cm_replay_ledger.expires_at/);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });

  it.each(['deferrable', 'unlogged'] as const)('refuses a %s replay ledger', async (mode) => {
    const env = await makeReplayEnv();
    const table = `"${env.schema}".cm_replay_ledger`;
    try {
      if (mode === 'deferrable') {
        await env.pool.query(`ALTER TABLE ${table} DROP CONSTRAINT cm_replay_ledger_pkey,
          ADD PRIMARY KEY (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest) DEFERRABLE`);
      } else {
        await env.pool.query(`ALTER TABLE ${table} SET UNLOGGED`);
      }
      await expect(env.guard.assertReady()).rejects.toBeInstanceOf(ReplayGuardUnavailableError);
      expect((await env.guard.snapshot()).ready).toBe(false);
    } finally {
      if (mode === 'deferrable') {
        await env.pool.query(`ALTER TABLE ${table} DROP CONSTRAINT cm_replay_ledger_pkey,
          ADD PRIMARY KEY (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest)`);
      } else {
        await env.pool.query(`ALTER TABLE ${table} SET LOGGED`);
      }
      await env.teardown();
    }
  });
});
