import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Regression (PR03 round 2): scripts/run-pages-tests.mjs must not pass
// `--test-force-exit` to `node --test`. Force-exit cuts each file process
// off as soon as its TAP results are in, so a delayed asynchronous failure
// — an uncaught exception from a timer fired after the last test — never
// surfaces and the gate exits 0. Standard `node --test` waits for the
// pending timer, reports the uncaught exception and exits non-zero; the
// runner must do the same. (Reproduced on the pinned Node 22.22.1 image:
// standard exit 1, force-exit exit 0, runner exit 1.)
const fixtureSource = [
  "import { test } from 'node:test';",
  "test('passes, then throws late', () => {",
  "  setTimeout(() => { throw new Error('delayed boom'); }, 400);",
  '});',
  '',
].join('\n');

test('runner exits non-zero on a delayed uncaught exception, like standard node --test', { timeout: 180_000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'pages-runner-fixture-'));
  try {
    const fixture = join(directory, 'delayed-throw.test.mjs');
    writeFileSync(fixture, fixtureSource);
    // The fixture needs no browser; a truthy PAGES_TEST_CHROMIUM keeps the
    // nested runner from extracting Chromium on Alpine hosts. The gate sets
    // the real path, which is preserved here.
    const env: NodeJS.ProcessEnv = { ...process.env, PAGES_TEST_CHROMIUM: process.env.PAGES_TEST_CHROMIUM ?? '/bin/true' };
    // The outer `node --test` marks this file process with NODE_TEST_CONTEXT;
    // a nested `node --test` inheriting it treats the run as recursive, skips
    // the fixture files and exits 0 ("run() is being called recursively").
    delete env.NODE_TEST_CONTEXT;
    const run = (command: string, args: string[]) => spawnSync(command, args, { encoding: 'utf8', env, timeout: 120_000 });

    const standard = run(process.execPath, ['--test', fixture]);
    assert.equal(standard.error, undefined, `standard run failed to launch: ${standard.error}`);
    assert.notEqual(standard.status, 0, `standard node --test must fail on the delayed throw\n${standard.stdout}${standard.stderr}`);
    assert.match(`${standard.stdout}${standard.stderr}`, /delayed boom/);

    const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
    const runner = join(packageRoot, 'scripts', 'run-pages-tests.mjs');
    const gated = run(process.execPath, [runner, '--scope', fixture]);
    assert.equal(gated.error, undefined, `runner failed to launch: ${gated.error}`);
    assert.equal(typeof gated.status, 'number', `runner must exit with a code, signal=${gated.signal}\n${gated.stdout}${gated.stderr}`);
    assert.notEqual(gated.status, 0, `runner must fail on the delayed throw (was --test-force-exit masking it?)\n${gated.stdout}${gated.stderr}`);
    assert.match(`${gated.stdout}${gated.stderr}`, /delayed boom/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
