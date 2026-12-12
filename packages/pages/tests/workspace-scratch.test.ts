import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Executable guard for the workspace gate (REVIEW-m1c-r3 N4): the gate runs
// `npm ci`, and an install is a write, so the repository it is given must stay
// untouched. The script under test is the one `test-pages-workspace` invokes,
// so the property is asserted on the same mechanism the gate uses, and the
// recipe assertion at the bottom keeps the gate on that mechanism.
const guard = fileURLToPath(new URL('../scripts/workspace-scratch.sh', import.meta.url));
const makefile = fileURLToPath(new URL('../../../Makefile', import.meta.url));

const sandbox = mkdtempSync(join(tmpdir(), 'pages-workspace-scratch-'));

function run(args: string[]): { status: number; output: string } {
  try {
    const output = execFileSync('sh', [guard, ...args], {
      encoding: 'utf8',
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, output };
  } catch (error) {
    const failure = error as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? 1, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}` };
  }
}

// A source tree shaped like the repository the gate is given: tracked sources,
// a top-level install, a nested install and a git directory.
function fixture(name: string): string {
  const root = join(sandbox, name);
  mkdirSync(join(root, 'packages/pages'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{}\n');
  writeFileSync(join(root, 'packages/pages/keep.txt'), 'tracked\n');
  mkdirSync(join(root, 'node_modules/dep'), { recursive: true });
  writeFileSync(join(root, 'node_modules/dep/index.js'), 'module.exports = 1;\n');
  mkdirSync(join(root, 'packages/pages/node_modules/inner'), { recursive: true });
  writeFileSync(join(root, 'packages/pages/node_modules/inner/index.js'), 'module.exports = 2;\n');
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git/HEAD'), 'ref: refs/heads/pages\n');
  return root;
}

// Every entry with its size and mtime: a created, removed or rewritten path
// changes this list, including the mtime a parent directory gets from a child.
function snapshot(root: string): string[] {
  const entries: string[] = [];
  const walk = (directory: string): void => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const stats = lstatSync(path);
      entries.push(`${relative(root, path)}|${stats.isDirectory() ? 'dir' : 'file'}|${stats.size}|${stats.mtimeMs}`);
      if (stats.isDirectory()) walk(path);
    }
  };
  walk(root);
  return entries;
}

test('the command runs in a scratch copy that excludes host dependency and git state', () => {
  const source = fixture('copy');
  const scratch = join(sandbox, 'scratch-copy');
  const report = join(sandbox, 'report-copy.txt');
  const before = snapshot(source);
  const result = run([source, scratch, 'sh', '-ec', `pwd -P > "${report}"; find . -mindepth 1 | sort >> "${report}"`]);
  assert.equal(result.status, 0, result.output);
  const [cwd, ...entries] = readFileSync(report, 'utf8').trimEnd().split('\n');
  assert.equal(cwd, join(realpathSync(sandbox), 'scratch-copy'), 'the command must run in the scratch copy');
  assert.deepEqual(entries, ['./package.json', './packages', './packages/pages', './packages/pages/keep.txt'],
    'the copy must hold the tracked sources only');
  assert.deepEqual(snapshot(source), before, 'the source tree must not be created, written or removed');
  assert.ok(existsSync(join(source, 'node_modules/dep/index.js')),
    'a pre-existing host dependency directory must survive the gate');
  assert.ok(existsSync(join(source, 'packages/pages/node_modules/inner/index.js')),
    'a pre-existing nested host dependency directory must survive the gate');
  assert.ok(!existsSync(scratch), 'the scratch copy must be removed on exit');
});

test('a failing command fails the gate and still removes the scratch copy', () => {
  const source = fixture('fail');
  const scratch = join(sandbox, 'scratch-fail');
  const result = run([source, scratch, 'sh', '-ec', 'exit 3']);
  assert.equal(result.status, 3, result.output);
  assert.ok(!existsSync(scratch), 'a failed gate must not leave its scratch copy behind');
  assert.ok(existsSync(join(source, 'packages/pages/keep.txt')), 'a failed gate must not touch the source tree');
});

test('refuses a scratch directory inside the source tree', () => {
  const source = fixture('inside');
  const before = snapshot(source);
  const result = run([source, join(source, 'scratch'), 'sh', '-ec', 'true']);
  assert.equal(result.status, 1);
  assert.match(result.output, /would be written inside the source tree/);
  assert.deepEqual(snapshot(source), before, 'a refused run must not create anything');
});

test('refuses a relative path, a missing source or a missing command', () => {
  const source = fixture('refuse');
  assert.equal(run(['relative/ws', join(sandbox, 'scratch-relative'), 'sh', '-ec', 'true']).status, 1);
  assert.equal(run([source, 'scratch-relative', 'sh', '-ec', 'true']).status, 1);
  assert.equal(run([join(sandbox, 'absent'), join(sandbox, 'scratch-absent'), 'sh', '-ec', 'true']).status, 1);
  assert.equal(run([source, join(sandbox, 'scratch-usage')]).status, 2);
  assert.ok(!existsSync(join(sandbox, 'scratch-relative')));
  assert.ok(!existsSync(join(sandbox, 'scratch-usage')));
});

// The recipe half of the guard: a scratch mechanism the gate does not use
// proves nothing, so the gate must mount the repository read-only and keep
// every write and every removal on the copy.
function recipe(target: string): string {
  const lines = readFileSync(makefile, 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`${target}:`));
  assert.notEqual(start, -1, `${target} must exist in the Makefile`);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('\t')) break;
    body.push(line);
  }
  return body.join('\n');
}

test('the workspace gate mounts the repository read-only and installs in the scratch copy', () => {
  const body = recipe('test-pages-workspace');
  assert.match(body, /-v "\$\(CURDIR\):\/src:ro"/, 'the repository must be mounted read-only');
  assert.doesNotMatch(body, /\$\(CURDIR\):\/workspace/, 'the gate must not mount the repository read-write');
  assert.match(body, /-w \/tmp/, 'the gate must work outside the mounted source');
  assert.match(body, /packages\/pages\/scripts\/workspace-scratch\.sh/, 'the gate must use the scratch guard');
  assert.match(body, /npm ci/, 'the install must still run');
  assert.doesNotMatch(body, /rm -rf[^\n]*\$\(CURDIR\)/, 'no gate step may remove a host path');
  assert.doesNotMatch(body, /rm -rf[^\n]*\/src\b/, 'no gate step may remove a path inside the mounted source');
});

after(() => rmSync(sandbox, { recursive: true, force: true }));
