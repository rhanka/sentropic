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

test('an unparseable head lock selects every lane', (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  chainFixture(root);
  const run = (args) => execFileSync('git', ['-C', root, '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.test', ...args], { encoding: 'utf8' }).trim();
  const commit = (lock) => {
    fs.writeFileSync(path.join(root, 'package-lock.json'), lock);
    run(['add', '-A']);
    run(['commit', '-q', '-m', 'lock']);
    return run(['rev-parse', 'HEAD']);
  };
  run(['init', '-q']);
  const base = commit('{"packages":{}}');
  const outputs = computeLaneOutputs({ rootDir: root, base, head: commit('{"packages":') });
  assert.equal(outputs.global, 'true');
  assert.equal(outputs.api, 'true');
});

test('M1: a rename reports both the old and the new path (--no-renames)', () => {
  // M1 (Helium review): `git diff --name-only` without --no-renames omits
  // the old path on a rename, so moving a file OUT of a workspace
  // (packages/a/x.ts -> docs/x.md) would not select packages/a or its
  // dependants. Verified on real repo commit 5094ceea54.
  const root = tempRoot();
  chainFixture(root);
  const run = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  run(['init', '-q']);
  run(['config', 'user.email', 'fixture@example.test']);
  run(['config', 'user.name', 'fixture']);
  fs.mkdirSync(path.join(root, 'packages/a/src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/a/src/move-me.ts'), 'export const a = 1;\n');
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'base']);
  const base = run(['rev-parse', 'HEAD']).trim();
  // Rename packages/a/src/move-me.ts -> packages/d/src/moved.ts (content
  // identical, so git would detect it as a rename without --no-renames).
  fs.mkdirSync(path.join(root, 'packages/d/src'), { recursive: true });
  fs.renameSync(path.join(root, 'packages/a/src/move-me.ts'),
    path.join(root, 'packages/d/src/moved.ts'));
  run(['add', '-A']);
  run(['commit', '-q', '-m', 'rename a -> d']);
  const head = run(['rev-parse', 'HEAD']).trim();
  // Sanity: plain --name-only detects the rename and omits the old path.
  const plainDiff = run(['diff', '--name-only', base, head]);
  assert.ok(!plainDiff.includes('packages/a/src/move-me.ts'),
    'fixture must actually be detected as a rename by plain git diff');
  const report = computeReport({ rootDir: root, base, head });
  assert.equal(report.all, false);
  // Both sides of the rename are selected: the source workspace a (and its
  // consumer chain b, c, d) and the destination workspace d.
  for (const dir of ['packages/a', 'packages/b', 'packages/c', 'packages/d']) {
    assert.ok(report.workspaces.includes(dir), `${dir} must be selected after the rename`);
  }
});

test('consumer verification and package-bump gates see both sides of a Comments-to-Pages rename', (t) => {
  const root = tempRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (args, input) => execFileSync('git', ['-C', root, '-c', 'diff.renames=true', ...args],
    { input, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  const blob = git(['hash-object', '-w', '--stdin'], 'export const example = true;\n');
  const source = 'packages/comments/src/example.ts';
  const destination = 'packages/pages/server/example.ts';
  const treeFor = (file) => file.split('/').reverse().reduce((entry, name, index) => {
    const type = index === 0 ? '100644 blob' : '040000 tree';
    return git(['mktree'], `${type} ${entry}\t${name}\n`);
  }, blob);
  const base = treeFor(source);
  const head = treeFor(destination);
  assert.equal(git(['diff', '--name-only', base, head]), destination);

  const makefile = fs.readFileSync(new URL('../../Makefile', import.meta.url), 'utf8');
  const workflow = fs.readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const recipe = makefile.match(/^consumer-contracts-verify:.*\n(?:\t.*\n)+/m)[0];
  const bumpJob = workflow.match(/^  enforce-package-bump:\n(?: {4}.*\n)+/m)[0];
  for (const [body, count] of [[recipe, 1], [bumpJob, 2]]) {
    const diffs = [...body.matchAll(/git diff ((?:--[a-z-]+ )+)/g)];
    assert.equal(diffs.length, count);
    for (const [command, flags] of diffs) {
      assert.deepEqual(git(['diff', ...flags.trim().split(' '), base, head]).split('\n'), [source, destination], command);
    }
  }
});
