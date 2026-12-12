import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Executable guard for the `test-pages-db` deletion step (REVIEW-m1c-r3 N3):
// `compose down -v` must address a disposable namespace derived from a test
// environment, never the shared project of that environment. The script under
// test is the same file the Makefile target runs before any compose call.
const guard = fileURLToPath(new URL('../scripts/pages-db-namespace-guard.sh', import.meta.url));

// A stub stands in for the docker CLI so the assertions are about the guard's
// decisions, not about the host's docker daemon. `VOLUMES` is what the guard
// believes the project owns; `FAIL` makes enumeration fail like a dead daemon.
// Each stub gets its own file so a test cannot inherit an earlier stub's answer.
let stubs = 0;
function stub(directory: string, { volumes = [], fail = false }: { volumes?: string[]; fail?: boolean } = {}): string {
  stubs += 1;
  const path = join(directory, `docker-stub-${stubs}.sh`);
  writeFileSync(path, `#!/bin/sh
${fail ? 'echo "Cannot connect to the Docker daemon" >&2; exit 1' : `printf '%s\\n' ${volumes.map((name) => `'${name}'`).join(' ') || '""'}`}
`);
  execFileSync('chmod', ['0755', path]);
  return path;
}

function run(args: string[], docker: string): { status: number; output: string } {
  try {
    const output = execFileSync('sh', [guard, ...args], {
      encoding: 'utf8',
      env: { ...process.env, DOCKER: docker },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'pages-db-guard-'));
const disposable = stub(sandbox, { volumes: ['test-pages-m1c-pages-db_pg_data'] });

test('refuses a shared environment and its shared project', () => {
  const shared = run(['dev-pages-db', 'dev'], stub(sandbox));
  assert.equal(shared.status, 1);
  assert.match(shared.output, /not a disposable test-\* environment/);
  assert.equal(run(['dev', 'dev'], stub(sandbox)).status, 1);
});

test('refuses any project that is not the derived disposable namespace', () => {
  for (const project of ['test-pages-m1c', 'test-pages-m1c-pg', 'pages-db', 'test-pages-m1c-pages-db2']) {
    const result = run([project, 'test-pages-m1c'], stub(sandbox));
    assert.equal(result.status, 1, `${project} must be refused`);
    assert.match(result.output, /is not the disposable namespace/);
  }
});

test('refuses an environment that is not a lowercase test name', () => {
  for (const env of ['', 'test-', 'Test-pages', 'test-pages m1c', 'e2e-pages']) {
    assert.notEqual(run([`${env}-pages-db`, env], stub(sandbox)).status, 0, `${env} must be refused`);
  }
});

test('refuses a volume that falls outside the namespace prefix', () => {
  const leaky = stub(sandbox, { volumes: ['test-pages-m1c-pages-db_pg_data', 'test-pages-m1c_pg_data'] });
  const result = run(['test-pages-m1c-pages-db', 'test-pages-m1c'], leaky);
  assert.equal(result.status, 1);
  assert.match(result.output, /outside the 'test-pages-m1c-pages-db' namespace/);
});

test('fails closed when the namespace cannot be enumerated', () => {
  const unreachable = stub(sandbox, { fail: true });
  const result = run(['test-pages-m1c-pages-db', 'test-pages-m1c'], unreachable);
  assert.equal(result.status, 1);
  assert.match(result.output, /cannot enumerate the volumes/);
});

test('authorizes the derived namespace and names every volume it deletes', () => {
  const result = run(['test-pages-m1c-pages-db', 'test-pages-m1c'], disposable);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /disposable namespace 'test-pages-m1c-pages-db' verified/);
  assert.match(result.output, /volume to delete: test-pages-m1c-pages-db_pg_data/);
});

after(() => rmSync(sandbox, { recursive: true, force: true }));
