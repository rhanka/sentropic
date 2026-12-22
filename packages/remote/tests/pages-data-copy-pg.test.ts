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
type Copy = { source: string; target: string; expectedSource?: string; expectedTarget?: string; keep?: string; work?: string; setup?: string };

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

const place = (target: string) => { const { hostname, pathname } = new URL(target); return hostname + pathname; };
let works = 0;
const newWork = () => `/work/${++works}`;
/** The shell file that runs the script with the environment of one Job. */
function job(commands: string, { source, target, keep = 'yes', work = newWork(), setup = '', ...expected }: Copy): string {
  const env = { WORK: work, COPY_KEEP: keep, SOURCE_DATABASE_URL: source, TARGET_DATABASE_URL: target,
    EXPECTED_SOURCE: expected.expectedSource ?? place(source), EXPECTED_TARGET: expected.expectedTarget ?? place(target) };
  return `mkdir -p ${work}; echo $$ > ${work}/pid; ${setup}\n${Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}\n`
    // `exec`: the process that receives a signal is the script, as in the Job.
    + `exec sh /copy/base/copy.sh ${commands}\n`;
}
const run = (commands: string, copy: Copy) => shell(job(commands, copy));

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
  const original = await content(copy.admin);
  const { code, out } = await run('copy compare', copy);
  assert.equal(code, 0, out);
  assert.match(out, /result: EQUAL, \d+ tables, \d+ rows, \d+ sequences, copy kept, \d+ s/u);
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

