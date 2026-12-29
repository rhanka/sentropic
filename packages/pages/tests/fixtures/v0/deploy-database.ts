import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import pg from 'pg';
import { installFormerMigrations } from './reader-stack.ts';

/**
 * A database before its first release step, with the two roles of the live ones and exactly the rights that
 * packages/remote/deploy/k8s/copy/pages-roles.sql gives them: `pages_migration` owns the Pages schemas, and
 * `pages_runtime`, the role of the server, uses their rows and creates nothing.
 */
export async function createDeployDatabase(t: TestContext, name: string) {
  const { DATABASE_URL } = process.env;
  assert.ok(DATABASE_URL, 'Run test-pages-db');
  const password = randomUUID();
  const admin = new pg.Pool({ connectionString: DATABASE_URL, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name}`);
    await admin.query(`CREATE DATABASE ${name}`);
    for (const role of ['pages_migration', 'pages_runtime']) {
      const { rowCount } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
      await admin.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} LOGIN PASSWORD '${password}'`);
    }
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC;
      GRANT CONNECT ON DATABASE ${name} TO pages_migration, pages_runtime;
      GRANT CREATE ON DATABASE ${name} TO pages_migration`);
  } finally {
    await admin.end();
  }
  const connect = (role: string) => {
    const url = Object.assign(new URL('/' + name, DATABASE_URL), { username: role, password }).href;
    const pool = new pg.Pool({ connectionString: url });
    t.after(() => pool.end());
    return { url, pool };
  };
  const [owner, server] = [connect('pages_migration'), connect('pages_runtime')];
  await owner.pool.query(`ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO pages_runtime;
    ALTER DEFAULT PRIVILEGES GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO pages_runtime;
    ALTER DEFAULT PRIVILEGES GRANT USAGE, SELECT ON SEQUENCES TO pages_runtime`);
  const importEnv = await installFormerMigrations(owner.pool, owner.url);
  return { owner: owner.pool, server: server.pool, serverUrl: server.url, importEnv };
}
