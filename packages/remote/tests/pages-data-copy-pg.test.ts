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

