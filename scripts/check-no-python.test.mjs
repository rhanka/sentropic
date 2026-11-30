import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_PATH = join(REPO_ROOT, 'scripts', 'check-no-python.mjs');

function makeTempTree(trackedFiles, { untrackedFiles = {}, symlinks = {}, allowlist = [], allowedInvocations = [], rawAllowlist, trackedInventory } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'check-no-python-'));
  const invDir = mkdtempSync(join(tmpdir(), 'check-no-python-inv-'));
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  copyFileSync(GUARD_PATH, join(dir, 'scripts', 'check-no-python.mjs'));
  writeFileSync(
    join(dir, 'scripts', 'no-python-allowlist.json'),
    rawAllowlist ?? JSON.stringify({ allowedPaths: allowlist, allowedInvocations }),
  );
  for (const [rel, content] of [...Object.entries(trackedFiles), ...Object.entries(untrackedFiles)]) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  for (const [rel, target] of Object.entries(symlinks)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync(target, full);
  }
  const trackedList = trackedInventory ?? ['scripts/check-no-python.mjs', 'scripts/no-python-allowlist.json', ...Object.keys(trackedFiles), ...Object.keys(symlinks)];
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

function assertFailsAt(files, needle, opts = {}) {
  const tree = makeTempTree(files, opts);
  try {
    const result = runGuard(tree);
    assert.equal(result.status, 1, `expected failure for ${needle}, got:\n${result.stdout}\n${result.stderr}`);
    assert.ok(`${result.stdout}\n${result.stderr}`.includes(needle), `expected output to include ${needle}, got:\n${result.stdout}\n${result.stderr}`);
  } finally {
    tree.cleanup();
  }
}

test('t3a: shell scripts, shebangs, wrappers, and redirects invoking Python fail with path:line', () => {
  const sh = (body) => `#!/usr/bin/env bash\n${body}\n`;
  const cases = [
    [{ 'tools/run.sh': sh('python3 x.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('cross-env A=1 Python3 x.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('sudo -u root PY.EXE -m pip') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('sh -ec "pip3 install x"') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('docker run --rm node:24 python3 a.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('docker run --rm python:3.12-slim echo ok') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('docker run --rm ghcr.io/astral-sh/uv:0.5 echo ok') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('out=$(pip install x)') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('uv run script.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('uvx ruff check') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('poetry run app') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('pipx run black') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('pypy3 app.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('py -3 app.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('</dev/null python3 x.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('> /tmp/out python3 x.py') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('sudo 2> /dev/null python3 x.py') }, 'tools/run.sh:2'],
    [{ 'bin/cli': '#!/usr/bin/env -S "python3 -u"\nprint(1)\n' }, 'bin/cli:1'],
    [{ 'bin/cli': '#!/usr/bin/python\nprint(1)\n' }, 'bin/cli:1'],
  ];
  for (const [files, needle] of cases) assertFailsAt(files, needle);
  assertFailsAt({}, 'tmp/bad.sh:2', { untrackedFiles: { 'tmp/bad.sh': '#!/bin/sh\npip install x\n' } });
});

test('t3a: negative checks, py-substrings, and bounded allowedInvocations', () => {
  const cleanTree = makeTempTree({
    'docs/notes.md': '# Guide\nUse python3 -m venv or pip install.\n',
    'tools/check.sh': [
      '#!/usr/bin/env bash',
      '# python3 in comment',
      'echo "python3"',
      'if command -v python3 >/dev/null 2>&1; then exit 1; fi',
      'for b in python python3 pip; do command -v "$b"; done',
      'rg -i "(python|pip)" report.txt',
      'sql -c "CREATE TABLE t (uv text)"',
      'cp a.py.bak b.txt',
      'docker run --rm happy-service:1.0 copy',
      'apt-get install -y libuv1-dev copy',
      '',
    ].join('\n'),
    'tools/excused.sh': '#!/bin/sh\npython3 ok.py\n',
  }, { allowedInvocations: [{ file: 'tools/excused.sh', text: 'python3 ok.py' }] });
  try {
    const ok = runGuard(cleanTree);
    assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  } finally { cleanTree.cleanup(); }
  assertFailsAt({ 'tools/run.sh': '#!/bin/sh\npython3 x.py\n' }, 'tools/run.sh:2', { allowlist: ['tools/run.sh'] });
  assertFailsAt({ 'tools/clean.sh': '#!/bin/sh\necho ok\n' }, 'stale', { allowedInvocations: [{ file: 'tools/clean.sh', text: 'python3 m.py' }] });
  assertFailsAt(
    { 'tools/dup.sh': '#!/bin/sh\npython3 ok.py\npython3 ok.py\n' },
    'tools/dup.sh:3',
    { allowedInvocations: [{ file: 'tools/dup.sh', text: 'python3 ok.py' }] },
  );
  const dupOk = makeTempTree(
    { 'tools/dup.sh': '#!/bin/sh\npython3 ok.py\npython3 ok.py\n' },
    { allowedInvocations: [{ file: 'tools/dup.sh', text: 'python3 ok.py', count: 2 }] },
  );
  try { assert.equal(runGuard(dupOk).status, 0); } finally { dupOk.cleanup(); }
  assertFailsAt({ 'src/clean.ts': 'export const x = 1;\n' }, 'invalid', {
    rawAllowlist: '{"allowedPaths":[],"allowedInvocations":[{"file":"a.sh","text":"python3 x","count":0}]}',
  });
});

test('t3b: heredocs, # backslash, case arms, find/eval/install, and Makefile/*.mk fail or pass as specified', () => {
  const sh = (body) => `#!/usr/bin/env bash\n${body}\n`;
  const cases = [
    [{ 'tools/run.sh': sh('# harmless \\\npython3 x.py') }, 'tools/run.sh:3'],
    [{ 'tools/run.sh': sh("bash <<'EOF'\npython3 x.py\nEOF") }, 'tools/run.sh:3'],
    [{ 'tools/run.sh': sh('cat <<EOF\n$(python3 x.py)\nEOF') }, 'tools/run.sh:3'],
    [{ 'tools/run.sh': sh('case "$t" in foo) python3 x.py ;; esac') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('find . -name "*.js" -exec python3 {} +') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('eval "python3 x.py"') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('apt-get install -y python3-pip') }, 'tools/run.sh:2'],
    [{ 'tools/run.sh': sh('docker run --rm --entrypoint=python3 node:24') }, 'tools/run.sh:2'],
    [{ Makefile: 'all:\n\techo ok\n\tpython3 gen.py\n' }, 'Makefile:3'],
    [{ Makefile: 'build: ; python3 gen.py\n' }, 'Makefile:1'],
    [{ Makefile: 'VER := 1\nOUT := $(shell python3 -V)\n' }, 'Makefile:2'],
    [{ 'packages/demo/packaging.mk': 'OUT := ${shell python3 -V}\n' }, 'packages/demo/packaging.mk:1'],
  ];
  for (const [files, needle] of cases) assertFailsAt(files, needle);
  const okTree = makeTempTree({
    'tools/ok.sh': [
      '#!/usr/bin/env bash',
      'case "$tool" in python|python3|py) echo "blocked"; exit 1 ;; esac',
      "cat <<'EOF'\npython3 is banned\nPoetry note\nEOF",
      'cat <<EOF\npython3 is banned\nPoetry note\nEOF',
      '',
    ].join('\n'),
    Makefile: '# python3 \\\npython3_commented := 1\ncheck:\n\tif command -v python3 >/dev/null 2>&1; then exit 1; fi\n',
  });
  try { assert.equal(runGuard(okTree).status, 0, `${runGuard(okTree).stdout}\n${runGuard(okTree).stderr}`); } finally { okTree.cleanup(); }
});

test('t3c: Dockerfiles, workflows, and YAML manifests detect Python calls/images and avoid false positives', () => {
  const wf = (s) => `jobs:\n  j:\n    steps:\n${s}\n`;
  const cases = [
    [{ Dockerfile: 'FROM node:24\nFROM --platform=linux/amd64 python:3 AS py\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'FROM ghcr.io/org/python:3.12-slim\n' }, 'Dockerfile:1'],
    [{ Dockerfile: 'FROM registry.local:5000/library/python@sha256:abc\n' }, 'Dockerfile:1'],
    [{ Dockerfile: 'ARG BASE=python:3.12\nFROM $BASE\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'ARG TAG=python3.12\nFROM ghcr.io/astral-sh/uv:${TAG}\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'FROM ghcr.io/astral-sh/uv:python3.12-bookworm-slim\n' }, 'Dockerfile:1'],
    [{ Dockerfile: 'FROM continuumio/miniconda3\n' }, 'Dockerfile:1'],
    [{ 'api/Dockerfile.dev': 'FROM node:24\nRUN python3 -m pip install x\n' }, 'api/Dockerfile.dev:2'],
    [{ Dockerfile: 'FROM node:24\nRUN apt-get install -y python3-pip\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'FROM node:24\nRUN <<EOF\npython3 -c "print(1)"\nEOF\n' }, 'Dockerfile:3'],
    [{ Dockerfile: 'FROM node:24\nCMD ["python3", "app.py"]\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'FROM node:24\nENTRYPOINT ["/usr/bin/env", "python3", "app.py"]\n' }, 'Dockerfile:2'],
    [{ Dockerfile: 'FROM node:24\nCMD ["timeout", "30", "python3", "app.py"]\n' }, 'Dockerfile:2'],
    [{ '.github/workflows/t.yml': wf('      - run: pip install foo') }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf('      - run: |\n          echo hi\n          python3 script.py') }, '.github/workflows/t.yml:6'],
    [{ '.github/workflows/t.yml': wf('      - run: |\n          echo "step #1" && python3 exploit.py') }, '.github/workflows/t.yml:5'],
    [{ '.github/workflows/t.yml': wf("      - run: 'echo'; python3 'x.py'") }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf('      - run: >-\n          docker run --rm\n          python:3.12-slim echo ok') }, '.github/workflows/t.yml:5'],
    [{ '.github/workflows/t.yml': wf('      - run: >-\n          sh\n          -c "python3 x.py"') }, '.github/workflows/t.yml:5'],
    [{ '.github/workflows/t.yml': wf('      - run: echo ok &&\n          python3 script.py') }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf("      - run: |\n          bash <<'EOF'\n          python3 x.py\n          EOF") }, '.github/workflows/t.yml:6'],
    [{ '.github/workflows/t.yml': wf('      - uses: actions/setup-python@v5') }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf('      - shell: python\n        run: print(1)') }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf('      - run: |\n          docker run --rm \\\n            python:3.12-slim echo ok') }, '.github/workflows/t.yml:5'],
    [{ '.github/workflows/t.yml': 'jobs:\n  j:\n    container:\n      image: python:3.12-slim\n' }, '.github/workflows/t.yml:4'],
    [{ '.github/workflows/t.yml': wf('      - command:\n          - python3\n          - app.py') }, '.github/workflows/t.yml:5'],
    [{ 'docker-compose.yml': 'services:\n  app:\n    image: python:3\n' }, 'docker-compose.yml:3'],
    [{ 'docker-compose.yml': 'services:\n  app:\n    image:\n      python:3.12\n' }, 'docker-compose.yml:4'],
    [{ 'docker-compose.yml': 'services:\n  app:\n    image: node:24\n    command: python3 app.py\n' }, 'docker-compose.yml:4'],
    [{ 'deploy/k8s/job.yaml': 'command:\n  - env\n  - python3\n' }, 'deploy/k8s/job.yaml:2'],
    [{ 'deploy/k8s/job.yaml': 'command: [python3, app.py]\n' }, 'deploy/k8s/job.yaml:1'],
    [{ 'deploy/k8s/job.yaml': 'args: ["-ec", "python3 app.py"]\n' }, 'deploy/k8s/job.yaml:1'],
  ];
  for (const [files, needle] of cases) assertFailsAt(files, needle);
  const okTree = makeTempTree({
    Dockerfile: 'FROM node:24-alpine\n# harmless \\\nCOPY <<EOF /app/n.txt\nRUN python3 x.py\nEOF\nRUN node app.mjs\n',
    '.github/workflows/ok.yml': wf("      - run: |\n          cat <<'EOF'\n          python3 is banned\n          EOF\n          echo ok"),
    'deploy/k8s/ok.yaml': 'command: [node, dist/index.js]\nargs: ["--log", "error"]\n',
  });
  try { const ok = runGuard(okTree); assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`); } finally { okTree.cleanup(); }
});

test('t3d: package.json scripts (exact line after scripts key) and symlinks fail with path:line', () => {
  assertFailsAt(
    { 'packages/demo/package.json': '{\n  "name": "build",\n  "scripts": {\n    "lint": "echo ok",\n    "build": "python3 build.py"\n  }\n}\n' },
    'packages/demo/package.json:5',
  );
  assertFailsAt({ 'packages/bad/package.json': '{not json' }, 'packages/bad/package.json:1');
  assertFailsAt({}, 'bin/tool:1', { symlinks: { 'bin/tool': '/usr/bin/python3' } });
  assertFailsAt({}, 'bin/python3:1', { symlinks: { 'bin/python3': '/bin/echo' } });
  assertFailsAt({}, 'bin/pyref:1', { symlinks: { 'bin/pyref': 'other.py' } });
});
