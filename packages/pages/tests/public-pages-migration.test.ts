import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkSql, installSql } from '../server/v1/migrations/deploy.ts';
import { createDeployDatabase } from './fixtures/v0/deploy-database.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db' };
const filename = '0010_public_pages.sql';

test('the migration keeps every action allowed before, and reads no row while it locks the table', () => {
  const sql = (name: string) => readFileSync(new URL('../server/v1/migrations/' + name, import.meta.url), 'utf8');
  const actions = (text: string) => [.../CHECK \(action IN\s*\(([^)]*)\)/.exec(text)![1].matchAll(/'(\w+)'/g)].map(([, action]) => action);
  const [before, after] = [actions(sql('0006_sharing_reader.sql')), actions(sql(filename))];
  assert.equal(before.length, 6);
  assert.deepEqual(before.filter((action) => !after.includes(action)), []);
  assert.match(sql(filename), /ADD CONSTRAINT access_audit_action_check CHECK [^;]* NOT VALID;/);
  assert.doesNotMatch(sql(filename), /VALIDATE/);
});

test('the step keeps the rows of an existing database, a second run changes nothing, and a missing right is found', live, async (t) => {
  const { owner, server } = await createDeployDatabase(t, 'pages_public_migration');
  const audit = (action: string) => server.query(`INSERT INTO pages_app.access_audit (artifact_id, actor_id, action)
    VALUES (gen_random_uuid(), 'actor', $1)`, [action]);
  await audit('invite');
  await assert.rejects(audit('neutral'), { code: '23514' });
  await assert.rejects(server.query(checkSql), { code: '42P01' });
  await assert.rejects(server.query(installSql), /expected the role pages_migration, not pages_runtime/);
  // Two runs at once, then one more.
  await Promise.all([owner.query(installSql), owner.query(installSql)]);
  await owner.query(installSql);
  await server.query(checkSql);
  for (const action of ['invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw', 'public', 'neutral', 'private', 'block', 'unblock']) await audit(action);
  await assert.rejects(audit('other'), { code: '23514' });
  const count = async (from: string) => (await owner.query(`SELECT count(*)::integer AS n FROM ${from}`)).rows[0].n;
  assert.equal(await count(`pages_app.schema_migrations WHERE package='pages_app' AND filename='${filename}'`), 1);
  assert.equal(await count('pages_app.access_audit'), 12);
  assert.equal(await count('pages_app.public_pages'), 0);
  await owner.query('REVOKE DELETE ON pages_app.public_pages FROM pages_runtime');
  await assert.rejects(server.query(checkSql), { code: '42501' });
  await owner.query(installSql);
  await server.query(checkSql);
});
