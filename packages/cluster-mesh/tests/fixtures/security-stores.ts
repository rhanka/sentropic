import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe } from 'vitest';
import type { SecurityStore } from '../../src/security/contract.js';
import { createMemorySecurityStore } from '../../src/security/memory.js';
import { createPostgresSecurityStore, type SecurityPgExecutor } from '../../src/security/postgres.js';
import { createSecurity, type Security } from '../../src/security/security.js';
import { resolveSecuritySettings, type ActionRules } from '../../src/security/settings.js';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const START = Date.parse('2026-12-29T10:00:00.000Z');

const rule = (value: number) => ({ default: value, min: 1, max: 5000 });
const ACTIONS: ActionRules = {
  publish: { perMinute: rule(10), perDay: rule(200) },
  open: { perMinute: rule(5), perDay: rule(20) },
  lookup: { perHour: rule(3), perDay: rule(8) },
};

export interface SecurityWorld {
  readonly store: SecurityStore;
  /** Advances the store clock. */
  wait(milliseconds: number): Promise<void>;
}

export const securityOn = ({ store }: SecurityWorld, input?: unknown, app = 'pages') =>
  createSecurity({ app, store, settings: resolveSecuritySettings(input, ACTIONS) });

export const permitFor = async (security: Security) => {
  const entry = await security.admit('open', 'alice');
  if (!entry.ok) throw new Error(`expected admission, got ${entry.refusal.code}`);
  return entry.permit;
};

export const memoryWorld = (): SecurityWorld => {
  let now = START;
  return { store: createMemorySecurityStore({ now: () => new Date(now) }), wait: async (milliseconds) => { now += milliseconds; } };
};

interface TestPool {
  query(text: string, values?: readonly unknown[]): ReturnType<SecurityPgExecutor['execute']>;
  end(): Promise<void>;
}

const poolOf = (max: number): TestPool => {
  const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => TestPool };
  return new Pool({ connectionString: process.env.CM_PG_URL, max, connectionTimeoutMillis: 2000, statement_timeout: 2000 });
};
const storeOf = (pool: TestPool, schema: string): SecurityStore =>
  createPostgresSecurityStore({ schema, executor: { execute: ({ text, values }) => pool.query(text, values) } });

/** Runs a suite on PostgreSQL, given by CM_PG_URL, with a new schema for each test. `twin` is the same store on a connection of its own. */
export const onPostgres = (title: string, suite: (open: () => SecurityWorld & { readonly twin: SecurityStore }) => void): void => {
  describe.skipIf(!process.env.CM_PG_URL)(`${title} (postgres)`, () => {
    let pools: readonly TestPool[] = [];
    let schema: string;
    beforeEach(async () => {
      if (pools.length === 0) pools = [poolOf(10), poolOf(1)];
      schema = `security_${randomUUID().replaceAll('-', '')}`;
      const tables = readFileSync(new URL('../../assets/storage/postgres/security/001-security.sql', import.meta.url), 'utf8');
      await pools[0]!.query(`CREATE SCHEMA ${schema}; ${tables.replaceAll('__SECURITY_SCHEMA__', schema)}`);
      await pools[0]!.query(`
        CREATE TABLE ${schema}.test_clock (now_at timestamptz NOT NULL);
        INSERT INTO ${schema}.test_clock VALUES ('${new Date(START).toISOString()}');
        CREATE OR REPLACE FUNCTION ${schema}.security_now()
        RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT now_at FROM ${schema}.test_clock'`);
    });
    afterEach(async () => { await pools[0]?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); });
    afterAll(async () => { await Promise.all(pools.map((pool) => pool.end())); });

    suite(() => ({
      store: storeOf(pools[0]!, schema), twin: storeOf(pools[1]!, schema),
      wait: async (milliseconds) => {
        await pools[0]!.query(`UPDATE ${schema}.test_clock SET now_at = now_at + $1 * interval '1 millisecond'`, [milliseconds]);
      },
    }));
  });
};

/** Runs the same suite on both stores. */
export const onEachStore = (title: string, suite: (open: () => SecurityWorld) => void): void => {
  describe(`${title} (memory)`, () => suite(memoryWorld));
  onPostgres(title, suite);
};
