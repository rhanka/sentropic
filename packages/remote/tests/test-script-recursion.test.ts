import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Executable form of RC1 review finding F1: `scripts.test` must discover test
// files at any depth. A depth-1 pattern (`tests/*.test.ts`) silently skips
// `tests/<subdir>/*.test.ts`, and the runner exits 0 on a pattern that matches
// nothing, so the package would report green while whole suites never ran. The
// check executes the declared script verbatim (through `sh`, like npm does)
// against a fixture whose only test file sits three levels down, so only a
// recursive pattern can pass.
const root = fileURLToPath(new URL('..', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

test('the package test script discovers test files at any depth', (t) => {
  const script = manifest.scripts.test;
  assert.equal(typeof script, 'string', 'package.json must declare scripts.test');
  assert.match(script, /--test\b/, `scripts.test must drive the node test runner, got: ${script}`);

  const fixture = mkdtempSync(join(tmpdir(), 'remote-test-glob-'));
  t.after(() => rmSync(fixture, { force: true, recursive: true }));
  const nested = join(fixture, 'tests', 'deep', 'deeper', 'nested.test.ts');
  mkdirSync(dirname(nested), { recursive: true });
  writeFileSync(nested, [
    "import assert from 'node:assert/strict';",
    "import { test } from 'node:test';",
    '',
    "test('nested fixture', () => {",
    '  assert.equal(1, 1);',
    '});',
    '',
  ].join('\n'));

  // NODE_TEST_CONTEXT is set by this very test run; a nested `--test` child
  // would otherwise report "skipping running files" instead of exercising the
  // declared script.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  // The default reporter depends on the Node major; the assertion reads TAP.
  env.NODE_OPTIONS = '--test-reporter=tap';
  const run = spawnSync('sh', ['-c', script], { cwd: fixture, encoding: 'utf8', env });
  const report = `script=${script} status=${run.status}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`;
  assert.equal(run.status, 0, `scripts.test must run tests/deep/deeper/nested.test.ts\n${report}`);
  assert.match(run.stdout, /^ok \d+ - nested fixture$/m,
    `the nested fixture must be executed by the runner, not silently skipped\n${report}`);
});
