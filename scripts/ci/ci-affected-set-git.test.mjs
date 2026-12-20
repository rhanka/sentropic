// Git-dependent affected-set tests. These spawn a real git binary to build a
// fixture repository and diff it, so they run on the GitHub host runner in the
// `changes` job (ubuntu-latest has git and node), NOT inside the
// MANIFEST_GUARD_IMAGE container behind `make test-ci-static` (node:24-bookworm-slim
// has no git). Kept separate from ci-affected-set.test.mjs so the container
// suite stays hermetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { computeReport, computeLaneOutputs } from './ci-affected-set.mjs';
import { tempRoot, chainFixture } from './ci-affected-set-fixtures.mjs';

test('computeReport selects the consumer chain on a real git diff', () => {
  const root = tempRoot();
  chainFixture(root);
  const run = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  run(['init', '-q']);
  run(['config', 'user.email', 'fixture@example.test']);
  run(['config', 'user.name', 'fixture']);
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'base']);
  const base = run(['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(root, 'packages/a/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/a/src/index.ts'), 'export const a = 1;\n');
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'change a']);
  const head = run(['rev-parse', 'HEAD']).trim();
  const report = computeReport({ rootDir: root, base, head });
  assert.equal(report.all, false);
  assert.deepEqual(report.workspaces, ['packages/a', 'packages/b', 'packages/c', 'packages/d']);
});

test('computeLaneOutputs maps a real diff to lanes and passes guards through', () => {
  const root = tempRoot();
  chainFixture(root);
  // The fixture has no scripts/ci/consumer-boundaries.json: the lane mapping
  // must fail closed (every lane true) rather than skip validations.
  const run = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  run(['init', '-q']);
  run(['config', 'user.email', 'fixture@example.test']);
  run(['config', 'user.name', 'fixture']);
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'base']);
  const base = run(['rev-parse', 'HEAD']).trim();
  fs.mkdirSync(path.join(root, 'packages/a/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/a/src/index.ts'), 'export const a = 1;\n');
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'change a']);
  const head = run(['rev-parse', 'HEAD']).trim();
  const outputs = computeLaneOutputs({ rootDir: root, base, head,
    passthrough: { manifest_guard: 'false', flow_publish: 'true' } });
  // Missing boundaries inventory => fail closed on every computed lane.
  assert.equal(outputs.global, 'true');
  assert.equal(outputs.api, 'true');
  assert.match(outputs.affected_set_error, /lane mapping error/);
  // Passthrough keys survive a fail-closed computation unchanged.
  assert.equal(outputs.manifest_guard, 'false');
  assert.equal(outputs.flow_publish, 'true');
});
