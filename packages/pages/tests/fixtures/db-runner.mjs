// A01: pinned PostgreSQL 17 test runner + Pages selection gate. No dependencies.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';

export const PG_IMAGE = 'postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';
export const projectName = (env) => `sentropic-apps-${env}`;
export const containerName = (env) => `${projectName(env)}-pages-pg-1`;

export function resolveSelectionOrThrow(files, selector) {
  if (!files.length) throw new Error(`pages selection '${selector}' matched zero test files`);
  return files;
}

function docker(args, input) {
  const stdio = input === undefined ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'];
  return execFileSync('docker', args, { encoding: 'utf8', stdio, input });
}

export function containerExists(env) {
  try { docker(['inspect', containerName(env)]); return true; } catch { return false; }
}

export function startPostgres(env) {
  stopPostgres(env);
  docker(['run', '-d', '--name', containerName(env), '-e', 'POSTGRES_USER=pages', '-e', 'POSTGRES_PASSWORD=pages', '-e', 'POSTGRES_DB=pages', PG_IMAGE]);
  for (let i = 0; i < 60; i++) {
    try {
      docker(['exec', containerName(env), 'pg_isready', '-U', 'pages']);
      if (psql(env, 'SELECT 1;').trim() === '1') return;
    } catch { /* still initializing */ }
    execFileSync('sleep', ['2']);
  }
  throw new Error(`postgres ${containerName(env)} never became ready`);
}

export function psql(env, sql) {
  return docker(['exec', '-i', containerName(env), 'psql', '-U', 'pages', '-d', 'pages', '-v', 'ON_ERROR_STOP=1', '-tA'], sql);
}

export function stopPostgres(env) {
  try { docker(['rm', '-f', containerName(env)]); } catch { /* already gone */ }
}

if (process.argv[2] === '--gate') {
  const [selector, ...files] = process.argv.slice(3);
  const missing = files.filter((f) => !existsSync(f));
  if (!files.length || missing.length) {
    console.error(`pages selection '${selector}' ${!files.length ? 'is empty' : `misses ${missing.join(', ')}`}`);
    process.exit(1);
  }
  console.log(`pages selection '${selector}': ${files.length} file(s)`);
}
