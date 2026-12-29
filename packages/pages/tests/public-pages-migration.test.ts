import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import { applyPublicPagesMigration } from '../server/v1/migrations/public-pages.ts';
import { importEmptyPreprod } from './fixtures/v0/empty-import.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db' };
const filename = '0010_public_pages.sql';

test('the host image carries the migration, and a failed one drops its connection', async () => {
  const dockerfile = new URL('../../../api/Dockerfile', import.meta.url);
  let image = '';
  // The database suite mounts this package alone.
  try { image = readFileSync(dockerfile, 'utf8'); } catch { /* not in this checkout */ }
  if (image) assert.ok(image.includes(`'${filename}'`));
  const released: unknown[] = [];
  const pool = (query: () => Promise<unknown>) => ({ connect: async () => ({ query, release: (drop: unknown) => released.push(drop) }) }) as never;
  await applyPublicPagesMigration(pool(async () => ({})));
  await assert.rejects(applyPublicPagesMigration(pool(async () => { throw new Error('refused'); })), /refused/);
  assert.deepEqual(released, [false, true]);
});

test('the migration keeps every action allowed before, and reads no row while it locks the table', () => {
  const sql = (name: string) => readFileSync(new URL('../server/v1/migrations/' + name, import.meta.url), 'utf8');
  const actions = (text: string) => [.../CHECK \(action IN\s*\(([^)]*)\)/.exec(text)![1].matchAll(/'(\w+)'/g)].map(([, action]) => action);
  const [before, after] = [actions(sql('0006_sharing_reader.sql')), actions(sql(filename))];
  assert.equal(before.length, 6);
  assert.deepEqual(before.filter((action) => !after.includes(action)), []);
  assert.match(sql(filename), /ADD CONSTRAINT access_audit_action_check CHECK [^;]* NOT VALID;/);
  assert.doesNotMatch(sql(filename), /VALIDATE/);
});

test('the migration keeps the rows of an existing database, and a second start changes nothing', live, async (t) => {
  const name = 'pages_public_migration';
  const admin = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const db = new pg.Pool({ connectionString: new URL('/' + name, process.env.DATABASE_URL).href });
  t.after(() => db.end());
  await importEmptyPreprod(db);
  const audit = (action: string) => db.query(`INSERT INTO pages_app.access_audit (artifact_id, actor_id, action)
    VALUES (gen_random_uuid(), 'actor', $1)`, [action]);
  await audit('invite');
  await assert.rejects(audit('neutral'), { code: '23514' });
  // Two instances start together, then one starts again.
  await Promise.all([applyPublicPagesMigration(db), applyPublicPagesMigration(db)]);
  await applyPublicPagesMigration(db);
  for (const action of ['invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw', 'public', 'neutral', 'private', 'block', 'unblock']) await audit(action);
  await assert.rejects(audit('other'), { code: '23514' });
  const count = async (from: string) => (await db.query(`SELECT count(*)::integer AS n FROM ${from}`)).rows[0].n;
  assert.equal(await count(`pages_app.schema_migrations WHERE package='pages_app' AND filename='${filename}'`), 1);
  assert.equal(await count('pages_app.access_audit'), 12);
  assert.equal(await count('pages_app.public_pages'), 0);
});
