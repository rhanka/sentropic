import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

/**
 * Setup runner for `make test-remote-db` (r4 review MAJOR-2: the database
 * witness must execute the Job's real script, not a mirror of it).
 *
 * Runs inside the test container (repo at /repo, DATABASE_URL for the
 * superuser). It reads the RENDERED preprod/prod manifests, asserts both
 * tiers carry the identical migration script (the script is
 * tier-independent), unescapes the kubelet `$$` variable syntax the YAML
 * carries, writes the executable script plus file-backed credential files
 * for the migration, application and writer identities, materializes the
 * /sql files from the rendered generated ConfigMap (both tiers must carry
 * identical SQL under the reviewed file names, so a generator regression
 * breaks the database run instead of passing against the source files),
 * and creates the script-phase database with the canonical platform roles
 * and exactly the grants the platform request states — so the recipe can
 * execute the real script with `docker exec` in the database container
 * against ConfigMap-sourced SQL.
 *
 * The recipe executes the written script twice (first apply plus replay),
 * fails the target when either run fails, then drops the script-phase
 * database and roles before running the node witness (whose suffixed roles
 * never collide with these canonical names). Nothing here probes grants:
 * the script itself and the node witness second layer do that.
 */

import { parseAllDocuments } from 'yaml';

const superuserUrl = process.env.DATABASE_URL;
if (!superuserUrl) {
  console.error('migration-job-runner: DATABASE_URL is required');
  process.exit(2);
}

// The recipe owns this path (REMOTE_JOB_RUN_DIR) and passes it in; the
// literal fallback matches the recipe default.
const runDir = process.env.REMOTE_JOB_RUN_DIR ?? 'tmp/remote-job-run';
const preprodRenderPath = join(runDir, 'renders', 'preprod.yaml');
const prodRenderPath = join(runDir, 'renders', 'prod.yaml');
// The candidate gates migrate the platform database name instead (`remote`).
const scriptDb = process.env.REMOTE_JOB_DATABASE ?? 'remote_migration_job_run';
const jobPassword = 'remote-migration-job-run';

function urlFor(role: string): string {
  const target = new URL(superuserUrl);
  target.hostname = '127.0.0.1';
  target.port = new URL(superuserUrl).port || '5432';
  target.pathname = '/' + scriptDb;
  target.username = role;
  target.password = jobPassword;
  return target.href;
}

function extractJobScript(renderPath: string): string {
  const documents = parseAllDocuments(readFileSync(renderPath, 'utf8'));
  for (const document of documents) {
    assertNoErrors(document as { errors: unknown[] });
    const manifest = (document as { toJS(): { kind: string; metadata?: { name: string }; spec?: Record<string, unknown> } }).toJS();
    if (manifest.kind === 'Job' && manifest.metadata?.name === 'remote-migration') {
      const containers = ((manifest.spec as Record<string, unknown>).template as Record<string, unknown>).spec as Record<string, unknown>;
      const args = ((containers.containers as Record<string, unknown>[])[0].args as string[]);
      if (Array.isArray(args) && args.length === 1 && typeof args[0] === 'string') return args[0];
      throw new Error('migration-job-runner: unexpected Job args shape in ' + renderPath);
    }
  }
  throw new Error('migration-job-runner: no remote-migration Job in ' + renderPath);
}

function assertNoErrors(document: { errors: unknown[] }): void {
  if (document.errors.length > 0) throw new Error('migration-job-runner: invalid YAML: ' + JSON.stringify(document.errors));
}

const reviewedSqlFiles = ['step-up-schema.sql', 'audit-schema.sql', 'enrollment.sql', 'identity-tenancy.sql', 'session-revocations.sql'];

function extractSqlConfigMap(renderPath: string): Record<string, string> {
  const documents = parseAllDocuments(readFileSync(renderPath, 'utf8'));
  for (const document of documents) {
    assertNoErrors(document as { errors: unknown[] });
    const manifest = (document as { toJS(): { kind: string; metadata?: { name: string }; data?: Record<string, string> } }).toJS();
    if (manifest.kind === 'ConfigMap' && (manifest.metadata?.name ?? '').startsWith('remote-sql')) {
      if (!manifest.data) throw new Error('migration-job-runner: no data in the remote-sql ConfigMap in ' + renderPath);
      return manifest.data;
    }
  }
  throw new Error('migration-job-runner: no remote-sql ConfigMap in ' + renderPath);
}

async function main(): Promise<void> {
  const preprod = extractJobScript(preprodRenderPath);
  const prod = extractJobScript(prodRenderPath);
  if (preprod !== prod) {
    throw new Error('migration-job-runner: the migration script differs between tiers; the script must stay tier-independent');
  }
  // The YAML carries kubelet `$$` escapes; the recipe executes the script
  // with plain sh, which has no kubelet expansion, so unescape here.
  const script = preprod.replaceAll('$$', '$');
  if (script.includes('$$')) throw new Error('migration-job-runner: unescaped $$ remainder');
  // The database container mounts /sql from the run directory, so
  // materialize the reviewed files from the rendered generated ConfigMap —
  // never from the source directory. Both tiers must carry identical SQL
  // under the reviewed file names: the Job applies /sql/step-up-schema.sql
  // then /sql/audit-schema.sql, so a renamed or missing ConfigMap key must
  // break this setup (and the database run) instead of passing silently.
  const preprodSql = extractSqlConfigMap(preprodRenderPath);
  const prodSql = extractSqlConfigMap(prodRenderPath);
  if (JSON.stringify(preprodSql) !== JSON.stringify(prodSql)) {
    throw new Error('migration-job-runner: the generated SQL ConfigMap data differs between tiers; the SQL must stay tier-independent');
  }
  const keys = Object.keys(preprodSql).sort();
  if (JSON.stringify(keys) !== JSON.stringify([...reviewedSqlFiles].sort())) {
    throw new Error('migration-job-runner: the generated SQL ConfigMap must carry exactly ' + reviewedSqlFiles.join(', '));
  }
  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(runDir, 'sql'), { recursive: true });
  for (const file of reviewedSqlFiles) {
    const contents = preprodSql[file];
    if (!contents || contents.length === 0) throw new Error('migration-job-runner: empty SQL in the generated ConfigMap for ' + file);
    writeFileSync(join(runDir, 'sql', file), contents);
  }
  writeFileSync(join(runDir, 'job.sh'), script, { mode: 0o755 });

  writeFileSync(join(runDir, 'REMOTE_DB_MIGRATION_URL'), urlFor('remote_migration'));
  writeFileSync(join(runDir, 'REMOTE_DB_URL'), urlFor('remote_app'));
  writeFileSync(join(runDir, 'REMOTE_AUDIT_DB_URL'), urlFor('remote_audit_writer'));

  // Canonical platform roles with exactly the platform-stated grants: the
  // two NOLOGIN owners, the three LOGIN roles, migration membership in both
  // owners (inherit, no admin option) and CREATE on the script database. No
  // superuser, no CREATEROLE for the migration login.
  const admin = new pg.Client({ connectionString: superuserUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${scriptDb} with (force)`);
    for (const role of ['remote_owner', 'audit_owner', 'remote_migration', 'remote_app', 'remote_audit_writer']) {
      await admin.query(`drop role if exists ${role}`);
    }
    await admin.query(`create database ${scriptDb}`);
    await admin.query(`create role remote_owner nologin`);
    await admin.query(`create role audit_owner nologin`);
    for (const role of ['remote_migration', 'remote_app', 'remote_audit_writer']) {
      await admin.query(`create role ${role} login password '${jobPassword}'`);
    }
    await admin.query(`grant remote_owner to remote_migration`);
    await admin.query(`grant audit_owner to remote_migration`);
    await admin.query(`grant create on database ${scriptDb} to remote_migration`);
  } finally {
    await admin.end();
  }
  console.log('migration-job-runner: script-phase database ' + scriptDb + ' ready with canonical roles');
}

await main();
