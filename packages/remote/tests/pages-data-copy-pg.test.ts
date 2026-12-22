import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

/**
 * The real copy script between two real PostgreSQL servers, on the structure
 * that the Pages installer creates. The Makefile target `test-remote-copy` starts
 * the servers `old-postgres` and `new-postgres` and a runner: the image and the
 * memory limit of the Job, a non-root user, a read-only root, and the deploy
 * directory at /copy. The runner executes the shell files that this suite writes
 * in its call directory.
 */
const calls = process.env.PAGES_COPY_CALLS;
const skip = calls ? false : 'needs two PostgreSQL servers (Makefile target test-remote-copy)';
const superuser = 'postgres-superuser-password';
// Reserved characters on purpose: the URL carries them percent-encoded.
const secrets = {
  pages_rehearsal: "Rehearsal/p@ss:%41B 'x'\\n?#",
  pages_app: 'pages-app-Password-0001',
  pages_copy_reader: 'copy-reader-Password-0001',
  pages_migration: 'pages-migration-Password-0001',
  pages_runtime: 'pages-runtime-Password-0001',
  remote_migration: 'remote-login-Password-0001',
  remote_app: 'remote-login-Password-0002',
  remote_audit_writer: 'remote-login-Password-0003',
};
const schemas = ['artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'];
const schemaList = schemas.map((name) => `'${name}'`).join(', ');
const actor = 'a'.repeat(64);
const page = '11111111-1111-4111-8111-111111111111';
const release = '22222222-2222-4222-8222-222222222222';

type Server = 'old' | 'new';
type Login = keyof typeof secrets | 'superuser';
type Result = { code: number; out: string };
type Copy = { source: string; target: string; expectedSource?: string; expectedTarget?: string; targetLogin?: string; keep?: string; work?: string; setup?: string };

function url(server: Server, database: string, login: Login = 'superuser'): string {
  const [user, password] = login === 'superuser' ? [server === 'old' ? 'app' : 'postgres', superuser] : [login, secrets[login]];
  return `postgresql://${user}:${encodeURIComponent(password)}@${server}-postgres:5432/${database}`;
}

async function connect(target: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  return client;
}

async function query(target: string, sql: string): Promise<Record<string, string>[]> {
  const client = await connect(target);
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

let sequence = 0;
/** Runs one shell file in the runner container; `code` is its exit status. */
async function shell(script: string): Promise<Result> {
  const name = join(calls!, String(++sequence));
  writeFileSync(name + '.new', script);
  renameSync(name + '.new', name + '.req');
  for (let tries = 0; !existsSync(name + '.code'); tries += 1) {
    if (tries === 1000) assert.fail('the runner container does not answer');
    await sleep(50);
  }
  return { code: Number(readFileSync(name + '.code', 'utf8')), out: readFileSync(name + '.out', 'utf8') };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** Runs a provisioning file as its header says: superuser, passwords on STDIN. */
const provision = (server: Server, database: string, file: string, passwords: Record<string, Login>, options = '') => shell(
  `{ ${Object.entries(passwords).map(([name, login]) => `printf '%s\\n' ${quote(`\\set ${name} '${secrets[login as keyof typeof secrets]}'`)}; `).join('')}cat ${file}; } | `
  + `PGPASSWORD=${superuser} psql -X -q -h ${server}-postgres -U ${server === 'old' ? 'app' : 'postgres'} -d ${database} -v ON_ERROR_STOP=1 ${options}`);
const pagesRoles = () => provision('new', 'remote', '/copy/pages-roles.sql',
  { pages_migration_password: 'pages_migration', pages_runtime_password: 'pages_runtime' });
const bootstrap = () => provision('new', 'remote', '/db/bootstrap-roles.sql', { remote_migration_password: 'remote_migration',
  remote_app_password: 'remote_app', remote_audit_writer_password: 'remote_audit_writer' });

const loginOf = (target: string) => /^\w+:\/\/([^:]*):/u.exec(target)?.[1] ?? '';
const place = (target: string) => { const { hostname, pathname } = new URL(target); return hostname + pathname; };
let works = 0;
const newWork = () => `/work/${++works}`;
/** The shell file that runs the script with the environment of one Job. */
function job(commands: string, { source, target, keep = 'yes', work = newWork(), setup = '', ...expected }: Copy): string {
  const env = { WORK: work, COPY_KEEP: keep, SOURCE_DATABASE_URL: source, TARGET_DATABASE_URL: target,
    EXPECTED_SOURCE: expected.expectedSource ?? place(source), EXPECTED_TARGET: expected.expectedTarget ?? place(target),
    EXPECTED_SOURCE_LOGIN: loginOf(source), EXPECTED_TARGET_LOGIN: expected.targetLogin ?? loginOf(target) };
  return `mkdir -p ${work}; echo $$ > ${work}/pid; ${setup}\n${Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}\n`
    // `exec`: the process that receives a signal is the script, as in the Job.
    + `exec sh /copy/base/copy.sh ${commands}\n`;
}
const run = (commands: string, copy: Copy) => shell(job(commands, copy));

/** Row data in the work directory. A finished pod keeps its volume until it is deleted. */
const kept = async (work: string) => (await shell(`ls -d ${work}/data; grep -rlaE 'example.test|Zo' ${work}`)).out
  .split('\n').filter((line) => line.startsWith(work));

const present = async (target: string) => Number((await query(target,
  `select count(*) as n from pg_namespace where nspname in (${schemaList})`))[0].n);

/** A reading of the rows that shares nothing with the script: each row as JSON. */
async function content(target: string): Promise<Record<string, string>> {
  const rows: Record<string, string> = {};
  for (const { name } of await query(target, `select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname in (${schemaList}) order by 1`)) {
    rows[name] = (await query(target, `select coalesce(string_agg(to_jsonb(r)::text, e'\\n' order by to_jsonb(r)::text), '') as rows from ${name} r`))[0].rows;
  }
  return rows;
}

let sources = 0;
/** A private copy of the seeded source, and an empty target. */
async function fixture(change = ''): Promise<Copy & { admin: string; targetAdmin: string }> {
  const database = `pages_rehearsal_${++sources}`;
  await query(url('old', 'postgres'), `create database ${database} template pages_rehearsal owner pages_rehearsal`);
  if (change) await query(url('old', database), change);
  await query(url('new', 'remote'), `drop schema if exists ${schemas.join(', ')} cascade`);
  return { source: url('old', database, 'pages_rehearsal'), admin: url('old', database),
    target: url('new', 'remote', 'pages_migration'), targetAdmin: url('new', 'remote') };
}

const session = "application_name = 'pages-data-copy' and datname = current_database()";
/** Waits until the script is blocked by a lock that the test holds. */
async function blocked(admin: string): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if ((await query(admin, `select 1 from pg_stat_activity where ${session} and wait_event_type = 'Lock'`)).length) return;
    await sleep(50);
  }
  assert.fail('the script never waited for the lock');
}

/** The installer of Pages, in its order, from its own files; then rows of every kind. */
async function installPages(): Promise<void> {
  const pages = process.env.PAGES_COPY_SOURCES!;
  const { applyPagesArtifactsMigrations } = await import(join(pages, 'server/v1/migrations/artifacts.ts'));
  const { buildInstallScript } = await import(join(pages, 'server/v1/migrations/runner.ts'));
  const { deleteConfirmationInstallScript } = await import(join(pages, 'server/v1/delete-confirmation.ts'));
  const { v0ImportInstallScript } = await import(join(pages, 'server/v1/migrations/v0-import.ts'));
  const pool = new pg.Pool({ connectionString: url('old', 'pages_rehearsal', 'pages_rehearsal') });
  try {
    await applyPagesArtifactsMigrations(pool);
    const activation = readFileSync(new URL(import.meta.resolve('@sentropic/artifacts/sql/0001_activation.sql')), 'utf8');
    const sharing = '0006_sharing_reader.sql';
    for (const script of [deleteConfirmationInstallScript(),
      buildInstallScript('artifact_host', [{ filename: '0001_activation.sql', sql: activation }]),
      buildInstallScript('pages_app', [{ filename: sharing, sql: readFileSync(join(pages, 'server/v1/migrations', sharing), 'utf8') }]),
      v0ImportInstallScript()]) await pool.query(script);
    await openComments(url('old', 'pages_rehearsal', 'pages_rehearsal'));
    await pool.query(`
      insert into artifacts.storage_scopes (id, org_id) values ('pages-preprod', 'pages-preprod');
      insert into pages_app.artifact_policy values ('pages-preprod', 'r1');
      insert into pages_app.artifact_principals (storage_scope_id, actor_id, display_name, email, verified_email_at)
        values ('pages-preprod', '${actor}', E'Zoé "O''Neil" | \\\\ \\n\\t', 'owner@example.test', '2026-10-25 01:30:00.123456+02'),
               ('pages-preprod', '${'b'.repeat(64)}', '', '', null);
      insert into artifacts.artifacts (id, storage_scope_id, owner_id, binding_name, metadata)
        values ('${page}', 'pages-preprod', '${actor}', 'home', '{"b": [1.10, null], "a": "é"}');
      insert into artifacts.releases (id, artifact_id, manifest_digest, manifest) values ('${release}', '${page}', 'd', '{"x": 1}');
      insert into artifacts.artifact_current values ('${page}', '${release}');
      insert into artifacts.artifact_access (artifact_id, principal_id, permission) values ('${page}', '${'b'.repeat(64)}', 'read');
      insert into artifacts.blobs (storage_scope_id, digest, size) select 'pages-preprod', 'sha256:' || md5(n::text), n from generate_series(1, 500) n;
      insert into artifacts.blob_bytes values ('pages-preprod', 'sha256:' || repeat('0', 64), decode('00ff5c27', 'hex'));
      insert into artifacts.reader_consent_events (consent_id, storage_scope_id, reader_account_id, artifact_id, scope_id, scope_version, action, actor, surface)
        select gen_random_uuid(), 'pages-preprod', 'r', '${page}', 's', '1', 'grant', 'r', 'screen' from generate_series(1, 3);
      insert into pages_app.access_audit (artifact_id, actor_id, action) select '${page}', '${actor}', 'invite' from generate_series(1, 7);
      delete from pages_app.access_audit where id = 7;
      insert into pages_app.v0_import_completions (storage_scope_id, manifest_digest, page_count) values ('pages-preprod', '${actor}', 1);
      insert into artifact_host.activation_namespaces values ('pages', 3);
      insert into artifact_host.activation_tickets (namespace, generation, issued_ms, payload) values ('pages', 3, 1000,
        '{"ticketId": "t", "subjectId": "s", "artifactId": "a", "releaseId": "r", "channel": "stable", "expiresAt": 2000}');
      select cluster_mesh.map_put(cluster_mesh.map_put(null, 'k1', '\\x00'), 'k2', null);
      insert into cluster_mesh.scopes values ('s', 'comments', 't', 'w', 'i', 2, 18446744073709551615, 1);
      insert into cluster_mesh.journal values ('s', 18446744073709551615, 'e', '{"n": 1e3}')`);
  } finally {
    await pool.end();
  }
}

/** What Pages runs at each start: a fingerprint or receipt that moved is refused. */
async function openComments(target: string): Promise<void> {
  const comments = join(process.env.PAGES_COPY_SOURCES!, 'server/comments');
  const { applyCommentsMigrations } = await import(join(comments, 'migrate.ts'));
  const { createCommentsPgDriver } = await import(join(comments, 'driver.ts'));
  const { driver, close } = createCommentsPgDriver(target);
  try {
    await applyCommentsMigrations(driver);
  } finally {
    await close();
  }
}

before(async () => {
  if (skip) return;
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  await query(url('old', 'postgres'), `create role pages_rehearsal login password ${literal(secrets.pages_rehearsal)}`);
  await query(url('old', 'postgres'), `create role pages_app login password ${literal(secrets.pages_app)}`);
  await query(url('old', 'postgres'), 'create database pages_rehearsal owner pages_rehearsal');
  await query(url('old', 'postgres'), 'revoke all on database pages_rehearsal from public');
  await installPages();
  await query(url('new', 'postgres'), 'create database remote');
  for (const result of [await bootstrap(), await pagesRoles()]) assert.equal(result.code, 0, result.out);
});

test('a full copy is equal, belongs to the target login and opens in Pages', { skip }, async () => {
  const copy = await fixture();
  await query(copy.targetAdmin, "create schema remote; create table remote.kept as select n, md5(n::text) as value from generate_series(1, 20) n");
  const remote = () => query(copy.targetAdmin, "select md5(string_agg(k::text, ',' order by n)) as rows, count(*) as n, (select count(*) from pg_class where relnamespace = 'remote'::regnamespace) as objects from remote.kept k");
  const remoteBefore = await remote();
  const original = await content(copy.admin);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /cannot prove/u, 'the installers of Pages create nothing that is refused');
  assert.match(out, /result: EQUAL, \d+ tables, \d+ rows, \d+ sequences, copy kept, \d+ s/u);
  assert.match(out, /any other way to reach it is not seen/u);
  assert.match(out, /archive: \d+ bytes, sha256 [0-9a-f]{64}/u);
  assert.match(out, /^rows\|artifacts\.blobs\|500\|/mu);
  // Value 7 was used and its row deleted: only the sequence remembers it.
  assert.match(out, /^sequence\|pages_app\.access_audit_id_seq\|8$/mu);
  assert.deepEqual(await content(copy.targetAdmin), original);
  assert.deepEqual(await content(copy.admin), original, 'the source is untouched');

  const owners = await query(copy.targetAdmin, `select distinct pg_get_userbyid(c.relowner) as owner from pg_class c
    join pg_namespace n on n.oid = c.relnamespace where n.nspname in (${schemaList})`);
  assert.deepEqual(owners, [{ owner: 'pages_migration' }]);
  await openComments(copy.target);
  assert.deepEqual(await content(copy.targetAdmin), original, 'Pages had nothing to repair');
  await query(copy.target, `insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'x', 'invite')`);
  assert.deepEqual(await remote(), remoteBefore, 'Remote keeps its rows after a copy');

  assert.equal((await run('copy compare', { ...await fixture(), keep: 'no' })).code, 0);
  assert.deepEqual(await remote(), remoteBefore, 'after a removal');
  const failing = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', failing)).code, 0);
  await query(failing.targetAdmin, 'delete from pages_app.access_audit');
  assert.equal((await run('compare', failing)).code, 1);
  assert.deepEqual(await remote(), remoteBefore, 'after a failure');
  await query(copy.targetAdmin, 'drop schema remote cascade');
});

for (const [label, change, named] of [
  ['a missing row', 'delete from pages_app.access_audit where id = 3', 'pages_app.access_audit'],
  ['a changed value', "update pages_app.artifact_principals set display_name = ' ' where display_name = ''", 'pages_app.artifact_principals'],
  ['an empty text turned into nothing', "update artifacts.artifacts set profile = '{\"a\": null}'", 'artifacts.artifacts'],
  ['a wrong sequence', "select setval('pages_app.access_audit_id_seq', 6)", 'pages_app.access_audit_id_seq'],
  ['a sequence too far', "select setval('pages_app.access_audit_id_seq', 8)", 'pages_app.access_audit_id_seq'],
  ['a missing index', 'drop index pages_app.pages_invitations_by_email', 'pages_invitations_by_email'],
  ['a disabled trigger', 'alter table artifacts.artifact_access disable trigger pages_access_role', 'pages_access_role'],
] as const) {
  test(`${label} fails the comparison and removes the copy`, { skip }, async () => {
    const copy = { ...await fixture(), work: newWork() };
    const copied = await run('copy', copy);
    assert.equal(copied.code, 0, copied.out);
    await query(copy.targetAdmin, change);
    const { code, out } = await run('compare', copy);
    assert.equal(code, 1, out);
    assert.match(out, /the target differs from the source/u);
    assert.ok(out.split('\n').some((line) => line.includes('difference') && line.includes(named)), out);
    assert.match(out, /the target keeps nothing of this run/u);
    assert.equal(await present(copy.targetAdmin), 0);
  });
}

test('a comparison never judges a copy twice, nor one it did not write', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy compare', copy)).code, 0);
  await query(copy.targetAdmin, 'delete from pages_app.access_audit');
  for (const work of [copy.work, newWork()]) {
    const { code, out } = await run('compare', { ...copy, work });
    assert.equal(code, 1, out);
    assert.equal(await present(copy.targetAdmin), 5, 'Pages already lives there: nothing is removed');
  }
  // The same names, written by someone else since the copy.
  const second = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', second)).code, 0);
  await query(second.targetAdmin, `drop schema ${schemas.join(', ')} cascade; ${schemas.map((name) => `create schema ${name}`).join('; ')}`);
  const { code, out } = await run('compare', second);
  assert.equal(code, 1, out);
  assert.match(out, /THE COPY MAY REMAIN/u);
  assert.equal(await present(second.targetAdmin), 5);
});

test('a wrong name, a target in use or a missing right is refused before any write', { skip }, async () => {
  const copy = await fixture();
  const refusals: [string, Partial<Copy>, RegExp][] = [
    ['source name', { expectedSource: 'old-postgres/pages' }, /the source is old-postgres\/pages_rehearsal_\d+, EXPECTED_SOURCE is old-postgres\/pages$/mu],
    ['target name', { expectedTarget: 'new-postgres/pages_return' }, /the target is new-postgres\/remote/u],
    ['same database', { target: copy.source }, /the same database/u],
    ['target login', { target: copy.targetAdmin }, /is a superuser/u],
    ['target login of Remote', { target: url('new', 'remote', 'remote_migration'), targetLogin: 'pages_migration' },
      /the target login is remote_migration, EXPECTED_TARGET_LOGIN is pages_migration/u],
    ['target right', { target: url('new', 'remote', 'pages_runtime') }, /may not create a schema/u],
    ['COPY_KEEP', { keep: 'maybe' }, /COPY_KEEP/u],
    ['source without Pages', { source: url('old', 'postgres') }, /holds 0 of the 5 Pages schemas/u],
    ['password', { target: copy.target.replace('Password', 'Passwort') }, /the target cannot be read/u],
  ];
  for (const [label, change, message] of refusals) {
    const { code, out } = await run('copy compare', { ...copy, ...change });
    assert.equal(code, 1, label + ': ' + out);
    assert.match(out, message, label);
    assert.equal(await present(copy.targetAdmin), 0, label);
  }
  await query(copy.targetAdmin, 'create schema cluster_mesh_outbox');
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the target is not empty: it holds 1 of the 5/u);
  assert.equal(await present(copy.targetAdmin), 1, 'the schema that was there stays');
});

test('writes during the copy do not disturb it', { skip }, async () => {
  const copy = await fixture();
  const original = await content(copy.admin);
  const holder = await connect(copy.admin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('copy compare', copy);
    await blocked(copy.admin);
    await query(copy.source, `
      insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'later', 'invite');
      update pages_app.artifact_principals set display_name = 'later';
      delete from artifacts.blobs where size < 100`);
    await holder.query('commit');
    const { code, out } = await running;
    assert.equal(code, 0, out);
    assert.deepEqual(await content(copy.targetAdmin), original, 'the copy shows one instant');
    assert.match(out, /^sequence\|pages_app\.access_audit_id_seq\|[89]$/mu);
  } finally {
    await holder.end();
  }
});

test('the return copy carries what changed in the new home, and the old database stays as it was', { skip }, async () => {
  const forward = await fixture();
  const frozen = await content(forward.admin);
  assert.equal((await run('copy compare', forward)).code, 0);
  await query(forward.target, `
    insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'after', 'invite');
    update artifacts.artifacts set metadata = '{"title": "after"}'`);
  const changed = await content(forward.targetAdmin);
  assert.notDeepEqual(changed, frozen);
  await query(url('old', 'postgres'), 'drop database if exists pages_return');
  await query(url('old', 'postgres'), "create database pages_return owner pages_app template template0 locale_provider icu icu_locale 'fr-FR' locale 'C'");
  // The new database also holds Remote, which is neither copied nor a reason to refuse.
  await query(forward.targetAdmin, 'create schema remote; create table remote.t (id int); create function remote.f() returns int language sql as $$select 1$$');
  const back = { source: forward.target, target: url('old', 'pages_return', 'pages_app') };
  const { code, out } = await run('copy compare', back);
  assert.equal(code, 0, out);
  assert.match(out, /note: the locales differ, \S+ on the source, C\/C\/i\/fr-FR\/\S+ on the target/u);
  assert.deepEqual(await content(url('old', 'pages_return')), changed);
  assert.deepEqual(await content(forward.targetAdmin), changed);
  assert.deepEqual(await content(forward.admin), frozen);
  await openComments(back.target);
  await query(forward.targetAdmin, 'drop schema remote cascade');
});

test('COPY_KEEP=no compares, then leaves nothing', { skip }, async () => {
  const copy = await fixture();
  const { code, out } = await run('copy compare', { ...copy, keep: 'no' });
  assert.equal(code, 0, out);
  assert.match(out, /result: EQUAL.*copy removed/u);
  assert.equal(await present(copy.targetAdmin), 0);
});

test('a restore that fails halfway leaves nothing and quotes no row', { skip }, async () => {
  // A row that breaks its own foreign key: the last step of the restore refuses it.
  const copy = await fixture(`set session_replication_role = replica;
    insert into pages_app.invitations (artifact_id, email, grantor_id, role, expires_at)
      values ('33333333-3333-4333-8333-333333333333', 'private@example.test', 'g', 'viewer', now())`);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the restore was rolled back/u);
  assert.doesNotMatch(out, /private@example|33333333/u);
  assert.equal(await present(copy.targetAdmin), 0);
});

test('a definition that the target cannot hold fails, and tables outside the five schemas are named', { skip }, async () => {
  const outside = await fixture(`create table public.forgotten (id int);
    create publication by_table for table pages_app.access_audit; create publication by_schema for tables in schema pages_app`);
  const noted = await run('copy compare', outside);
  assert.equal(noted.code, 0, noted.out);
  assert.match(noted.out, /note: not copied, schema public of the source holds 1 table/u);
  for (const name of ['by_table', 'by_schema']) assert.match(noted.out, new RegExp(`note: not copied, publication ${name} of the source covers Pages tables`, 'u'));
  const dependent = await fixture("create type public.kind as enum ('a'); alter table pages_app.access_audit add column kind public.kind");
  const { code, out } = await run('copy compare', dependent);
  assert.equal(code, 1, out);
  assert.match(out, /cannot prove: table pages_app\.access_audit needs type public\.kind$/mu);
  assert.equal(await present(dependent.targetAdmin), 0);
  // Restored, then unequal: nothing is committed. A restore prints this nested
  // condition otherwise, and Pages would refuse to start on it.
  const unequal = await fixture(`alter table cluster_mesh.scopes add constraint nested
    check (length(scopes::text) between 1 and 999 and length(scopes::text) between 1 and 999)`);
  const refused = await run('copy compare', unequal);
  assert.equal(refused.code, 1, refused.out);
  assert.match(refused.out, /difference: target structure\|constraint\|cluster_mesh\.scopes\.nested/u);
  assert.match(refused.out, /the restore was rolled back/u);
  assert.equal(await present(unequal.targetAdmin), 0);
});

for (const signal of ['TERM', 'KILL'] as const) {
  test(`SIG${signal} during the restore leaves nothing`, { skip }, async () => {
    const copy = { ...await fixture(), work: newWork() };
    const holder = await connect(copy.targetAdmin);
    try {
      // Invisible until it commits, so the restore starts and then waits here.
      await holder.query('begin; create schema pages_app');
      const running = run('copy compare', copy);
      await blocked(copy.targetAdmin);
      assert.equal((await shell(`ls ${copy.work}/data`)).out, 'pages.sql\n');
      // KILL ends every process of a container; TERM reaches the first one only.
      await shell(`kill -${signal} $(cat ${copy.work}/pid); ${signal === 'KILL' ? `pkill -KILL -f ${copy.work}/` : ''}`);
      const { code } = await running;
      assert.equal(code, signal === 'TERM' ? 143 : 137);
      // Nothing can clean up after KILL: the volume goes with the pod.
      if (signal === 'TERM') assert.deepEqual(await kept(copy.work), []);
      await holder.query('rollback');
      while ((await query(copy.targetAdmin, `select 1 from pg_stat_activity where ${session}`)).length) await sleep(50);
      assert.equal(await present(copy.targetAdmin), 0);
      const again = await run('copy compare', copy);
      assert.equal(again.code, 0, 'the same Job starts again: ' + again.out);
    } finally {
      await holder.end();
    }
  });
}

test('SIGTERM during the comparison removes the copy', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  assert.equal((await run('copy', copy)).code, 0);
  const holder = await connect(copy.targetAdmin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('compare', copy);
    await blocked(copy.targetAdmin);
    await shell(`kill -TERM $(cat ${copy.work}/pid)`);
    await sleep(200);
    await holder.query('rollback');
    const { code, out } = await running;
    assert.equal(code, 143, out);
    assert.match(out, /the target keeps nothing of this run/u);
    assert.equal(await present(copy.targetAdmin), 0);
  } finally {
    await holder.end();
  }
});

for (const [kind, change, name] of [
  ['materialized view', 'create materialized view pages_app.odd as select 1 as id', /^materialized view pages_app\.odd$/u],
  ['partitioned table', 'create table pages_app.odd (id int) partition by list (id)', /^table pages_app\.odd$/u],
  ['child table', 'create table pages_app.odd () inherits (pages_app.access_audit)', /^table pages_app\.odd$/u],
  ['foreign table', 'create foreign data wrapper w; create server s foreign data wrapper w; create foreign table pages_app.odd (id int) server s', /^foreign table pages_app\.odd, foreign table pages_app\.odd needs server s$/u],
  ['aggregate', "create aggregate pages_app.odd(int) (sfunc = int4pl, stype = int, initcond = '0')", /^function pages_app\.odd\(integer\)$/u],
  ['policy', 'create policy odd on pages_app.access_audit using (actor_id <> $$private@example.test$$)', /^policy odd on table pages_app\.access_audit$/u],
  ['range type', 'create type pages_app.odd as range (subtype = int)', /(^|, )type pages_app\.odd(,|$)/u],
  ['statistics object', 'create statistics pages_app.odd on artifact_id, actor_id from pages_app.access_audit', /^statistics object pages_app\.odd$/u],
  ['operator', 'create operator pages_app.### (leftarg = int, rightarg = int, function = int4pl)', /^operator pages_app\.###\(integer,integer\)$/u],
  ['collation', "create collation pages_app.odd (locale = 'C')", /^collation pages_app\.odd$/u],
  ['text search configuration', 'create text search configuration pages_app.odd (copy = simple)', /^text search configuration pages_app\.odd$/u],
  ['extension', 'create extension pg_trgm schema pages_app', /extension pg_trgm/u],
  ['event trigger', "create function pages_app.odd() returns event_trigger language plpgsql as 'begin end'; create event trigger odd on ddl_command_end execute function pages_app.odd()", /^event trigger odd$/u],
  ['function that calls a helper of another schema', "create function public.helper() returns int language sql as 'select 1'; create function pages_app.odd() returns int language plpgsql as 'begin return public.helper(); end'", /^function pages_app\.odd\(\) names public\.helper$/u],
  ['function that quotes and spaces an outside name', `create schema "odd-space"; create function "odd-space"."Odd+helper"() returns int language sql as 'select 1'; create function pages_app.odd() returns int language plpgsql as 'begin return "odd-space" . "Odd+helper"(); end'`, /^function pages_app\.odd\(\) names odd-space\.Odd\+helper$/u],
  ['trigger that runs a function of another schema', "create function public.helper() returns trigger language plpgsql as 'begin return new; end'; create trigger odd before insert on pages_app.access_audit for each row execute function public.helper()", /^trigger odd on table pages_app\.access_audit needs function public\.helper\(\)$/u],
  ['cast', "create type pages_app.odd as enum ('a'); create cast (pages_app.odd as int) with inout", /^cast from pages_app\.odd to integer$/u],
] as const) {
  test(`a source with a ${kind} is refused: the comparison does not describe it`, { skip }, async () => {
    const copy = await fixture(change);
    const { code, out } = await run('copy compare', copy);
    assert.equal(code, 1, out);
    // Kinds and names only, never a definition.
    const named = /cannot prove: (.+)$/mu.exec(out)?.[1];
    assert.match(named ?? '', name, out);
    assert.doesNotMatch(out, /private/u);
    assert.doesNotMatch(out, /archive:/u);
    assert.equal(await present(copy.targetAdmin), 0);
  });
}

test('a copy that another login owns or may use is refused', { skip }, async () => {
  const copy = await fixture();
  // Every name agrees, but Remote would own the data of Pages.
  const owned = await run('copy compare', { ...copy, target: url('new', 'remote', 'remote_migration') });
  assert.equal(owned.code, 1, owned.out);
  assert.match(owned.out, /the restore was rolled back/u);
  assert.equal(await present(copy.targetAdmin), 0);

  for (const [right, grantee] of [['usage on schemas', 'public'], ['usage on schemas', 'remote_app'],
    ['select on tables', 'remote_app'], ['create on schemas', 'pages_runtime']]) {
    await query(copy.targetAdmin, `alter default privileges for role pages_migration grant ${right} to ${grantee}`);
    const { code, out } = await run('copy compare', copy);
    await query(copy.targetAdmin, `alter default privileges for role pages_migration revoke ${right} from ${grantee}`);
    assert.equal(code, 1, out);
    assert.match(out, /difference: owner or rights on default rights of pages_migration, schema artifact_host, schema artifacts, /u);
    assert.equal(await present(copy.targetAdmin), 0);
  }
  // The same, changed between the copy and the comparison.
  for (const [change, named, undo] of [['grant usage on schema pages_app to remote_app', 'schema pages_app', ''],
    ['alter default privileges for role pages_migration grant create on schemas to pages_runtime', 'default rights of pages_migration',
      'alter default privileges for role pages_migration revoke create on schemas from pages_runtime'],
    [`do $$ begin execute format('alter function %s owner to remote_app', (select oid::regprocedure from pg_proc
        where pronamespace = 'cluster_mesh'::regnamespace and prokind = 'f' limit 1)); end $$`, 'schema cluster_mesh', '']] as const) {
    const late = { ...await fixture(), work: newWork() };
    assert.equal((await run('copy', late)).code, 0);
    await query(late.targetAdmin, change);
    const { code, out } = await run('compare', late);
    if (undo) await query(late.targetAdmin, undo);
    assert.equal(code, 1, out);
    assert.match(out, new RegExp(`difference: owner or rights on ${named}$`, 'mu'));
    assert.equal(await present(late.targetAdmin), 0);
  }
});

test('SIGKILL after the restore leaves a whole copy, which the next run refuses', { skip }, async () => {
  const copy = { ...await fixture(), work: newWork() };
  const original = await content(copy.admin);
  assert.equal((await run('copy', copy)).code, 0);
  const holder = await connect(copy.targetAdmin);
  try {
    await holder.query('begin; lock table pages_app.invitations in access exclusive mode');
    const running = run('compare', copy);
    await blocked(copy.targetAdmin);
    await shell(`kill -KILL $(cat ${copy.work}/pid); pkill -KILL -f ${copy.work}/`);
    assert.equal((await running).code, 137);
    await holder.query('rollback');
  } finally {
    await holder.end();
  }
  assert.deepEqual(await content(copy.targetAdmin), original);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 1, out);
  assert.match(out, /the target is not empty: it holds 5 of the 5/u);
  assert.equal(await present(copy.targetAdmin), 5);
});

test('the dump is deleted once used, and on every exit', { skip }, async () => {
  // After a success, and after a failure in the middle of the restore.
  for (const [change, status] of [['', 0], [`set session_replication_role = replica; insert into pages_app.invitations
      (artifact_id, email, grantor_id, role, expires_at) values ('${release}', 'private@example.test', 'g', 'viewer', now())`, 1]] as const) {
    const copy = { ...await fixture(change), work: newWork() };
    const { code, out } = await run('copy compare', copy);
    assert.equal(code, status, out);
    assert.deepEqual(await kept(copy.work), []);
  }
  // A signal right after pg_dump, while the archive is there.
  const copy = { ...await fixture(), work: newWork() };
  const bin = '/work/slow';
  await shell(`mkdir -p ${bin}; printf '#!/bin/sh\\n/usr/local/bin/pg_dump "$@"; touch ${bin}/done; exec sleep 20\\n' > ${bin}/pg_dump; chmod 755 ${bin}/pg_dump`);
  const running = run('copy compare', { ...copy, setup: `export PATH=${bin}:$PATH` });
  const { out } = await shell(`while [ ! -e ${bin}/done ]; do sleep 0.1; done; ls ${copy.work}/data; kill -TERM $(cat ${copy.work}/pid)`);
  assert.equal(out, 'pages.dump\n');
  assert.equal((await running).code, 143);
  assert.deepEqual(await kept(copy.work), []);
  assert.equal(await present(copy.targetAdmin), 0);
});

test('no password reaches an argument, a file or the log, whatever happens', { skip }, async () => {
  const copy = await fixture();
  const bin = '/work/bin';
  assert.equal((await shell(`mkdir -p ${bin}; for tool in psql pg_dump pg_restore; do
    printf '#!/bin/sh\\nprintf "%%s\\\\n" "$0 $*" >> /work/arguments\\nexec /usr/local/bin/%s "$@"\\n' "$tool" > ${bin}/$tool; chmod 755 ${bin}/$tool; done`)).code, 0);
  const setup = `export PATH=${bin}:$PATH`;
  const work = newWork();
  const encoded = encodeURIComponent(secrets.pages_rehearsal);
  const outputs: string[] = [];
  const cases: Partial<Copy>[] = [{ work }, {}, { source: copy.source.replace(encoded, 'wrong-password-0001') },
    { source: copy.source.replace(encoded, secrets.pages_rehearsal) }, { source: copy.source + '?sslmode=disable' },
    { source: copy.source.replace('postgresql:', 'https:') }, { source: copy.source.replace(':5432', ':no') }];
  for (const [index, change] of cases.entries()) {
    const { code, out } = await run('copy compare', { ...copy, setup, expectedSource: place(copy.source), ...change });
    assert.equal(code, index === 0 ? 0 : 1, out);
    outputs.push(out);
  }
  const { out: argv } = await shell('cat /work/arguments');
  assert.match(argv, /bin\/psql .*measure|bin\/psql .*dump\.sql/u);
  assert.match(argv, /bin\/pg_dump --format=custom/u);
  const { out: files } = await shell(`cat ${work}/* | tr -d '\\000'`);
  for (const value of [secrets.pages_rehearsal, encoded, secrets.pages_migration, 'wrong-password-0001', '@ss', 'postgresql://pages']) {
    for (const text of [...outputs, argv, files]) assert.ok(!text.includes(value), 'a password or a URL is visible: ' + value);
  }
});

test('the reader login copies, writes nothing, and goes away', { skip }, async () => {
  const copy = await fixture();
  const database = new URL(copy.source).pathname.slice(1);
  const create = () => provision('old', database, '/copy/source-reader.sql', { reader_password: 'pages_copy_reader' });
  for (const result of [await create(), await create()]) assert.equal(result.code, 0, result.out);
  await query(copy.admin, 'create table public.open_to_all (id int); grant select on public.open_to_all to public');
  const warned = await create();
  assert.equal(warned.code, 0, warned.out);
  assert.match(warned.out, /also reads, through PUBLIC, .*open_to_all/u);
  const reader = url('old', database, 'pages_copy_reader');
  for (const statement of ['delete from pages_app.access_audit', 'create schema extra', "select nextval('pages_app.access_audit_id_seq')"]) {
    await assert.rejects(query(reader, 'begin read write; ' + statement), { code: '42501' }, statement);
  }
  const { code, out } = await run('copy compare', { ...copy, source: reader });
  assert.equal(code, 0, out);

  await query(copy.admin, 'revoke select on artifacts.blobs from pages_copy_reader');
  await query(copy.targetAdmin, `drop schema ${schemas.join(', ')} cascade`);
  const denied = await run('copy compare', { ...copy, source: reader });
  assert.equal(denied.code, 1, denied.out);
  assert.match(denied.out, /permission denied for table blobs/u);
  assert.equal(await present(copy.targetAdmin), 0);

  const before = await content(copy.admin);
  const removed = await provision('old', database, '/copy/source-reader.sql', {}, '-v remove=yes');
  assert.equal(removed.code, 0, removed.out);
  assert.deepEqual(await query(copy.admin, "select 1 from pg_roles where rolname = 'pages_copy_reader'"), []);
  assert.deepEqual(await content(copy.admin), before);
});

test('the role files pass before and after the copy, and each side is refused on the other', { skip }, async () => {
  const copy = await fixture();
  assert.equal((await run('copy compare', copy)).code, 0);
  await query(copy.target.replace(/pages_migration:[^@]+/u, `remote_migration:${secrets.remote_migration}`),
    'create schema if not exists remote; create table if not exists remote.t (id int)');
  for (const result of [await bootstrap(), await pagesRoles(), await bootstrap()]) assert.equal(result.code, 0, result.out);

  const runtime = url('new', 'remote', 'pages_runtime');
  await query(runtime, `insert into pages_app.access_audit (artifact_id, actor_id, action) values ('${page}', 'r', 'invite');
    delete from pages_app.access_audit where actor_id = 'r'; select * from cluster_mesh.scopes`);
  const denied: [Login, string][] = [
    ['pages_runtime', 'create table pages_app.extra (id int)'], ['pages_runtime', 'create schema extra'],
    ['pages_runtime', 'create temporary table extra (id int)'], ['pages_runtime', 'drop table pages_app.access_audit'],
    ['pages_runtime', 'select * from remote.t'], ['pages_migration', 'select * from remote.t'],
    ...(['remote_migration', 'remote_app', 'remote_audit_writer'] as const)
      .map((login): [Login, string] => [login, 'select * from pages_app.artifact_principals']),
  ];
  for (const [login, statement] of denied) {
    await assert.rejects(query(url('new', 'remote', login), statement), { code: '42501' }, `${login}: ${statement}`);
  }

  await query(copy.targetAdmin, 'grant usage on schema pages_app to remote_app');
  const leaked = await pagesRoles();
  assert.notEqual(leaked.code, 0);
  assert.match(leaked.out, /one side may use a schema of the other: remote_app on pages_app/u);
  await query(copy.targetAdmin, 'revoke usage on schema pages_app from remote_app; drop schema remote cascade');
});
