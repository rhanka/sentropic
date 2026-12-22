import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';

/**
 * The real copy script between two real PostgreSQL servers, on the structure
 * that the Pages installer creates. The Makefile target `test-remote-copy` starts
 * the servers `old-postgres` and `new-postgres` and a runner: the image and the
 * memory limit of the Job, a non-root user, a read-only root, and the deploy
 * directory at /copy. The runner executes the shell files that this suite writes
 * in its call directory.
 *
 * The files of this suite run one after the other on these servers. Each is a process
 * with its own names; the first one creates the logins and the Pages to copy.
 */
const calls = process.env.PAGES_COPY_CALLS;
export const skip = calls ? false : 'needs two PostgreSQL servers (Makefile target test-remote-copy)';
const superuser = 'postgres-superuser-password';
// Reserved characters on purpose: the URL carries them percent-encoded.
export const secrets = {
  pages_rehearsal: "Rehearsal/p@ss:%41B 'x'\\n?#",
  pages_app: 'pages-app-Password-0001',
  pages_copy_reader: 'copy-reader-Password-0001',
  pages_migration: 'pages-migration-Password-0001',
  pages_runtime: 'pages-runtime-Password-0001',
  remote_migration: 'remote-login-Password-0001',
  remote_app: 'remote-login-Password-0002',
  remote_audit_writer: 'remote-login-Password-0003',
};
export const schemas = ['artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'];
export const schemaList = schemas.map((name) => `'${name}'`).join(', ');
const actor = 'a'.repeat(64);
export const page = '11111111-1111-4111-8111-111111111111';
export const release = '22222222-2222-4222-8222-222222222222';

type Server = 'old' | 'new';
export type Login = keyof typeof secrets | 'superuser';
type Result = { code: number; out: string };
export type Copy = { source: string; target: string; expectedSource?: string; expectedTarget?: string; targetLogin?: string; keep?: string; work?: string; setup?: string };

export function url(server: Server, database: string, login: Login = 'superuser'): string {
  const [user, password] = login === 'superuser' ? [server === 'old' ? 'app' : 'postgres', superuser] : [login, secrets[login]];
  return `postgresql://${user}:${encodeURIComponent(password)}@${server}-postgres:5432/${database}`;
}

export async function connect(target: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: target });
  await client.connect();
  return client;
}

export async function query(target: string, sql: string): Promise<Record<string, string>[]> {
  const client = await connect(target);
  try {
    return (await client.query(sql)).rows;
  } finally {
    await client.end();
  }
}

// Numbers that no other file of the suite uses.
let last = process.pid * 1000;
const unique = () => ++last;

/** Runs one shell file in the runner container; `code` is its exit status. */
export async function shell(script: string): Promise<Result> {
  const name = join(calls!, String(unique()));
  writeFileSync(name + '.new', script);
  renameSync(name + '.new', name + '.req');
  for (let tries = 0; !existsSync(name + '.code'); tries += 1) {
    if (tries === 5000) assert.fail('the runner container does not answer');
    await sleep(10);
  }
  return { code: Number(readFileSync(name + '.code', 'utf8')), out: readFileSync(name + '.out', 'utf8') };
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** Runs a provisioning file as its header says: superuser, passwords on STDIN. */
export const provision = (server: Server, database: string, file: string, passwords: Record<string, Login>, options = '') => shell(
  `{ ${Object.entries(passwords).map(([name, login]) => `printf '%s\\n' ${quote(`\\set ${name} '${secrets[login as keyof typeof secrets]}'`)}; `).join('')}cat ${file}; } | `
  + `PGPASSWORD=${superuser} psql -X -q -h ${server}-postgres -U ${server === 'old' ? 'app' : 'postgres'} -d ${database} -v ON_ERROR_STOP=1 ${options}`);
export const pagesRoles = () => provision('new', 'remote', '/copy/pages-roles.sql',
  { pages_migration_password: 'pages_migration', pages_runtime_password: 'pages_runtime' });
export const bootstrap = () => provision('new', 'remote', '/db/bootstrap-roles.sql', { remote_migration_password: 'remote_migration',
  remote_app_password: 'remote_app', remote_audit_writer_password: 'remote_audit_writer' });

const loginOf = (target: string) => /^\w+:\/\/([^:]*):/u.exec(target)?.[1] ?? '';
export const place = (target: string) => { const { hostname, pathname } = new URL(target); return hostname + pathname; };
export const newWork = () => `/work/${unique()}`;
/** The shell file that runs the script with the environment of one Job. */
export function job(commands: string, { source, target, keep = 'yes', work = newWork(), setup = '', ...expected }: Copy): string {
  const env = { WORK: work, COPY_KEEP: keep, SOURCE_DATABASE_URL: source, TARGET_DATABASE_URL: target,
    EXPECTED_SOURCE: expected.expectedSource ?? place(source), EXPECTED_TARGET: expected.expectedTarget ?? place(target),
    EXPECTED_SOURCE_LOGIN: loginOf(source), EXPECTED_TARGET_LOGIN: expected.targetLogin ?? loginOf(target) };
  return `mkdir -p ${work}; echo $$ > ${work}/pid; ${setup}\n${Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n')}\n`
    // `exec`: the process that receives a signal is the script, as in the Job.
    + `exec sh /copy/base/copy.sh ${commands}\n`;
}
export const run = (commands: string, copy: Copy) => shell(job(commands, copy));

/** Row data in the work directory. A finished pod keeps its volume until it is deleted. */
export const kept = async (work: string) => (await shell(`ls -d ${work}/data; grep -rlaE 'example.test|Zo' ${work}`)).out
  .split('\n').filter((line) => line.startsWith(work));

export const present = async (target: string) => Number((await query(target,
  `select count(*) as n from pg_namespace where nspname in (${schemaList})`))[0].n);

/** A reading of the rows that shares nothing with the script: each row as JSON. */
export async function content(target: string): Promise<Record<string, string>> {
  const rows: Record<string, string> = {};
  const client = await connect(target);
  try {
    for (const { name } of (await client.query(`select format('%I.%I', schemaname, tablename) as name from pg_tables
      where schemaname in (${schemaList}) order by 1`)).rows) {
      rows[name] = (await client.query(`select coalesce(string_agg(to_jsonb(r)::text, e'\\n' order by to_jsonb(r)::text), '') as rows from ${name} r`)).rows[0].rows;
    }
  } finally {
    await client.end();
  }
  return rows;
}

/** A private copy of the seeded source, and an empty target. */
export async function fixture(change = ''): Promise<Copy & { admin: string; targetAdmin: string }> {
  const database = `pages_rehearsal_${unique()}`;
  await query(url('old', 'postgres'), `create database ${database} template pages_rehearsal owner pages_rehearsal`);
  if (change) await query(url('old', database), change);
  await query(url('new', 'remote'), `drop schema if exists ${schemas.join(', ')} cascade`);
  return { source: url('old', database, 'pages_rehearsal'), admin: url('old', database),
    target: url('new', 'remote', 'pages_migration'), targetAdmin: url('new', 'remote') };
}

export const session = "application_name = 'pages-data-copy' and datname = current_database()";
/** Waits until the script is blocked by a lock that the test holds. */
export async function blocked(admin: string): Promise<void> {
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
export async function openComments(target: string): Promise<void> {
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

/** Once for the suite: the logins and the source. For each file: a target without Pages or Remote. */
export async function prepare(): Promise<void> {
  if (skip) return;
  if (!(await query(url('new', 'postgres'), "select 1 from pg_database where datname = 'remote'")).length) {
    const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
    await query(url('old', 'postgres'), `create role pages_rehearsal login password ${literal(secrets.pages_rehearsal)}`);
    await query(url('old', 'postgres'), `create role pages_app login password ${literal(secrets.pages_app)}`);
    await query(url('old', 'postgres'), 'create database pages_rehearsal owner pages_rehearsal');
    await query(url('old', 'postgres'), 'revoke all on database pages_rehearsal from public');
    await installPages();
    await query(url('new', 'postgres'), 'create database remote');
  }
  await query(url('new', 'remote'), `drop schema if exists remote, ${schemas.join(', ')} cascade`);
  for (const result of [await bootstrap(), await pagesRoles()]) assert.equal(result.code, 0, result.out);
}
