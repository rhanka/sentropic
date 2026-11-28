import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = join(REPO_ROOT, 'scripts', 'check-no-python.mjs');

function makeTempTree(trackedFiles, { untrackedFiles = {}, allowlist = [], rawAllowlist, trackedInventory } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-no-python-'));
  const invDir = mkdtempSync(join(tmpdir(), 'check-no-python-inv-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  copyFileSync(GUARD_PATH, join(dir, 'scripts', 'check-no-python.mjs'));
  writeFileSync(
    join(dir, 'scripts', 'no-python-allowlist.json'),
    rawAllowlist ?? JSON.stringify({ allowedPaths: allowlist }),
  );
  for (const [rel, content] of [...Object.entries(trackedFiles), ...Object.entries(untrackedFiles)]) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const trackedList = trackedInventory ?? ['scripts/check-no-python.mjs', 'scripts/no-python-allowlist.json', ...Object.keys(trackedFiles)];
  const trackedFile = join(invDir, 'tracked.z');
  const untrackedFile = join(invDir, 'untracked.z');
  writeFileSync(trackedFile, trackedList.length ? `${trackedList.join('\0')}\0` : '');
  const untrackedKeys = Object.keys(untrackedFiles);
  writeFileSync(untrackedFile, untrackedKeys.length ? `${untrackedKeys.join('\0')}\0` : '');
  return {
    dir,
    guardFile: join(dir, 'scripts', 'check-no-python.mjs'),
    env: { ...process.env, NO_PYTHON_TRACKED_FILE: trackedFile, NO_PYTHON_UNTRACKED_FILE: untrackedFile },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
      rmSync(invDir, { recursive: true, force: true });
    },
  };
}

function runGuard(tree) {
  return spawnSync(process.execPath, [tree.guardFile], { cwd: tree.dir, env: tree.env, encoding: 'utf8' });
}

test('t1: a tree with one *.py, *.pyw, *.pyi, or *.pyx outside the allowlist fails and names the path', () => {
  for (const badPath of ['src/bad.py', 'a/b/c/evil.py', 'src/gui.pyw', 'src/types.pyi', 'src/native.pyx']) {
    const tree = makeTempTree({ [badPath]: 'x = 1\n', 'src/clean.ts': 'export const x = 1;\n' });
    try {
      const result = runGuard(tree);
      assert.equal(result.status, 1, `expected failure for ${badPath}`);
      assert.ok(`${result.stdout}\n${result.stderr}`.includes(badPath), `expected output to name ${badPath}`);
    } finally {
      tree.cleanup();
    }
  }
});

test('t1: a tree with pyproject.toml or requirements*.txt outside the allowlist fails and names the path', () => {
  for (const badPath of ['pyproject.toml', 'packages/demo/pyproject.toml', 'requirements.txt', 'requirements-dev.txt', 'api/requirements_prod.txt']) {
    const tree = makeTempTree({ [badPath]: 'requests\n', 'src/clean.ts': 'export const x = 1;\n' });
    try {
      const result = runGuard(tree);
      assert.equal(result.status, 1, `expected failure for ${badPath}`);
      assert.ok(`${result.stdout}\n${result.stderr}`.includes(badPath), `expected output to name ${badPath}`);
    } finally {
      tree.cleanup();
    }
  }
});

test('t1: upper-case Python path forms fail and name the path', () => {
  for (const badPath of ['Tools/X.PY', 'Tools/GUI.PYW', 'Packages/Demo/PYPROJECT.TOML', 'API/REQUIREMENTS-DEV.TXT']) {
    const tree = makeTempTree({ [badPath]: 'x = 1\n', 'src/clean.ts': 'export const x = 1;\n' });
    try {
      const result = runGuard(tree);
      assert.equal(result.status, 1, `expected failure for ${badPath}`);
      assert.ok(`${result.stdout}\n${result.stderr}`.includes(badPath), `expected output to name ${badPath}`);
    } finally {
      tree.cleanup();
    }
  }
});

test('t1: an untracked non-ignored *.py fails and names the path', () => {
  const tree = makeTempTree({ 'src/clean.ts': 'export const x = 1;\n' }, { untrackedFiles: { 'src/untracked.py': 'x = 1\n' } });
  try {
    const result = runGuard(tree);
    assert.equal(result.status, 1);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes('src/untracked.py'));
  } finally {
    tree.cleanup();
  }
});

test('t1: exact allowlist entries pass, while another *.py in the same directory fails', () => {
  const okTree = makeTempTree({ 'fixtures/sample.py': 'x = 1\n' }, { allowlist: ['fixtures/sample.py'] });
  try {
    const ok = runGuard(okTree);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
    assert.match(ok.stdout, /ZERO PYTHON OK \(0 unexcused, 1 allowlisted data paths\)/);
  } finally {
    okTree.cleanup();
  }
  const badTree = makeTempTree({ 'fixtures/sample.py': 'x = 1\n', 'fixtures/other.py': 'x = 2\n' }, { allowlist: ['fixtures/sample.py'] });
  try {
    const bad = runGuard(badTree);
    assert.equal(bad.status, 1);
    assert.ok(`${bad.stdout}\n${bad.stderr}`.includes('fixtures/other.py'));
  } finally {
    badTree.cleanup();
  }
});

test('t1: fails closed when inventory is missing, empty, or lacks scripts/check-no-python.mjs, or allowlist is invalid', () => {
  const noInv = makeTempTree({ 'src/clean.ts': 'export const x = 1;\n' });
  try {
    const env = { ...process.env };
    delete env.NO_PYTHON_TRACKED_FILE;
    delete env.NO_PYTHON_UNTRACKED_FILE;
    const result = spawnSync(process.execPath, [noInv.guardFile], { cwd: noInv.dir, env, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(`${result.stdout}\n${result.stderr}`, /cannot prove zero-python/);
  } finally {
    noInv.cleanup();
  }
  for (const trackedInventory of [[], ['scripts/no-python-allowlist.json', 'src/clean.ts']]) {
    const badInv = makeTempTree({ 'src/clean.ts': 'export const x = 1;\n' }, { trackedInventory });
    try {
      const result = runGuard(badInv);
      assert.equal(result.status, 1, `expected fail-closed for trackedInventory=${JSON.stringify(trackedInventory)}`);
      assert.match(`${result.stdout}\n${result.stderr}`, /cannot prove zero-python/);
    } finally {
      badInv.cleanup();
    }
  }
  for (const rawAllowlist of ['not json', '{"allowedPaths":["*.py"]}', '{"allowedPaths":["../a.py"]}', '{"allowedPaths":["/abs.py"]}']) {
    const badAllow = makeTempTree({ 'src/clean.ts': 'export const x = 1;\n' }, { rawAllowlist });
    try {
      const result = runGuard(badAllow);
      assert.equal(result.status, 1);
    } finally {
      badAllow.cleanup();
    }
  }
});

test('t2: the repository as it is passes', () => {
  const result = spawnSync(process.execPath, [GUARD_PATH], { cwd: REPO_ROOT, env: process.env, encoding: 'utf8' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /ZERO PYTHON OK \(0 unexcused, 0 allowlisted data paths\)/);
});

test('t2: ci.yml runs check-no-python in validate-publishable-manifests', () => {
  const ci = readFileSync(join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const job = ci.slice(ci.indexOf('\n  validate-publishable-manifests:\n'), ci.indexOf('\n  build-e2e:\n'));
  assert.match(job, /run: make check-no-python ENV=test-ci-manifests\n/);
});
