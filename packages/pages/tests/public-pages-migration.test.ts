import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { checkSql, installSql, ownDomainMigration } from '../server/v1/migrations/deploy.ts';
import { createDeployDatabase } from './fixtures/v0/deploy-database.ts';

const live = { skip: !process.env.DATABASE_URL && 'Run test-pages-db' };
const files = ['0010_public_pages.sql', '0011_public_checks.sql'];

test('the migration keeps every action allowed before, and reads no row while it locks the table', () => {
  const sql = (name: string) => readFileSync(new URL('../server/v1/migrations/' + name, import.meta.url), 'utf8');
  const actions = (text: string) => [.../CHECK \(action IN\s*\(([^)]*)\)/.exec(text)![1].matchAll(/'(\w+)'/g)].map(([, action]) => action);
  const known = ['0006_sharing_reader.sql', ...files].map((name) => actions(sql(name)));
  assert.deepEqual(known.map(({ length }) => length), [6, 11, 15]);
  for (const [i, name] of files.entries()) {
    assert.deepEqual(known[i].filter((action) => !known[i + 1].includes(action)), [], name);
    assert.match(sql(name), /ADD CONSTRAINT access_audit_action_check CHECK [^;]* NOT VALID;/);
    assert.doesNotMatch(sql(name), /VALIDATE/);
  }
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
  for (const action of ['invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw', 'public', 'neutral', 'private', 'block', 'unblock',
    'accept', 'refuse', 'suspend', 'lift']) await audit(action);
  await assert.rejects(audit('other'), { code: '23514' });
  const count = async (from: string) => (await owner.query(`SELECT count(*)::integer AS n FROM ${from}`)).rows[0].n;
  assert.equal(await count(`pages_app.schema_migrations WHERE package='pages_app' AND filename LIKE '%_public_%'`), 2);
  assert.equal(await count('pages_app.access_audit'), 16);
  assert.equal(await count('pages_app.public_pages'), 0);
  for (const right of ['DELETE ON pages_app.public_pages', 'INSERT ON pages_app.public_checks', 'UPDATE ON pages_app.public_checks']) {
    await owner.query(`REVOKE ${right} FROM pages_runtime`);
    await assert.rejects(server.query(checkSql), { code: '42501' });
    await owner.query(installSql);
    await server.query(checkSql);
  }
});

test('the Pages migration installs the published domain store and the runtime can move a claim', live, async (t) => {
  const { createDomainRegister, createPostgresDomainsStore } = await import('@sentropic/cluster-mesh/domains');
  const { owner, server } = await createDeployDatabase(t, 'pages_domain_migration');
  const migration = ownDomainMigration();
  await owner.query(migration.installSql);
  await owner.query(migration.installSql);
  await server.query(migration.checkSql);
  const store = createPostgresDomainsStore({ schema: 'pages_app', executor: { execute: ({ text, values }) =>
    server.query(text, [...values]) } });
  const name = 'www.example.com';
  let label = '', now = Date.now();
  const register = createDomainRegister({ store, scope: 'pages-test', refused: [], clock: () => new Date(now),
    dns: { look: async () => ({ status: 'answered', address: 'right', labels: [label],
      ipv6Elsewhere: false, certificateAllowed: true, seen: [] }) } });
  const [first, second] = await Promise.all([register.ask({ accountId: 'first', target: 'page:1', name }),
    register.ask({ accountId: 'second', target: 'page:2', name })]);
  assert.notEqual(first.domain.label, second.domain.label);
  assert.deepEqual(await register.held(), []);
  now += 21_000;
  label = first.domain.label;
  assert.equal((await register.check(first.domain.id))?.state, 'waiting_certificate');
  label = second.domain.label;
  assert.equal((await register.check(second.domain.id))?.state, 'waiting_certificate');
  assert.equal((await register.list('first'))[0]?.endReason, 'moved');
  assert.deepEqual((await register.held()).map((domain) => domain.target), ['page:2']);
});
