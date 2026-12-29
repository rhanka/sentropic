import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe } from 'vitest';
import type { DomainsStore } from '../../src/domains/contract.js';
import { createMemoryDomainsStore } from '../../src/domains/memory.js';
import { createPostgresDomainsStore, type DomainsPgExecutor } from '../../src/domains/postgres.js';

interface TestPool {
  query(text: string, values?: readonly unknown[]): ReturnType<DomainsPgExecutor['execute']>;
  end(): Promise<void>;
}

/** Runs the same suite on both stores. PostgreSQL needs CM_PG_URL and gets a new schema for each test. */
export const onEachStore = (title: string, suite: (make: () => DomainsStore) => void): void => {
  describe(`${title} (memory)`, () => suite(createMemoryDomainsStore));

  describe.skipIf(!process.env.CM_PG_URL)(`${title} (postgres)`, () => {
    let pool: TestPool | undefined;
    let schema: string;
    beforeEach(async () => {
      if (!pool) {
        const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => TestPool };
        pool = new Pool({ connectionString: process.env.CM_PG_URL, connectionTimeoutMillis: 2000, statement_timeout: 3000 });
      }
      schema = `domains_${randomUUID().replaceAll('-', '')}`;
      const table = readFileSync(new URL('../../assets/storage/postgres/domains/001-domains.sql', import.meta.url), 'utf8');
      await pool.query(`CREATE SCHEMA ${schema}; ${table.replaceAll('__DOMAINS_SCHEMA__', schema)}`);
    });
    afterEach(async () => { await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); });
    afterAll(async () => { await pool?.end(); });

    suite(() => createPostgresDomainsStore({ schema, executor: { execute: ({ text, values }) => pool!.query(text, values) } }));
  });
};
