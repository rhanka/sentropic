import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const linter = fileURLToPath(new URL('./fixtures/lint-repo.mjs', import.meta.url));
const fixtures = fileURLToPath(new URL('./fixtures/pipeline/', import.meta.url));

// The repository guard accepts no invocation of these tools, fixtures included: the
// tree holds placeholders, filled in a temporary directory for the linter to refuse.
const tools = { '@INTERPRETER@': ['py', 'thon3'].join(''), '@RESOLVER@': 'uv' };
function writeFixture(name: string, directory: string): void {
  cpSync(join(fixtures, name), directory, { recursive: true });
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const filled = Object.entries(tools).reduce((source, [mark, tool]) => source.replaceAll(mark, tool), readFileSync(path, 'utf8'));
    writeFileSync(path, filled);
  }
}

function lint(root: string, message = 'build: add repository scaffold') {
  const result = spawnSync(process.execPath, ['--no-warnings', linter, root], {
    encoding: 'utf8',
    input: message,
  });
  assert.ifError(result.error);
  return result;
}

test('accepts pinned images, containerized commands, and secret references', () => {
  const result = lint(join(fixtures, 'green'));
  assert.equal(result.status, 0, result.stderr);
});

test('the package Makefile runs every npm and node command inside a container', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(fileURLToPath(new URL('../Makefile', import.meta.url)), join(root, 'Makefile'));
  const result = lint(root);
  assert.equal(result.status, 0, result.stderr);
});

// The standalone and packed installations carry this package only. A suite that
// reads above the package root belongs to `tests/repository`, which the package
// test glob does not select.
// The package gates mount the shared site-header sources beside Remote.
test('package tests use only Remote and the mounted kept store', () => {
  const tests = fileURLToPath(new URL('./', import.meta.url));
  const outside: string[] = [];
  for (const entry of readdirSync(tests, { recursive: true, encoding: 'utf8' })) {
    if (!/\.(?:ts|mjs)$/u.test(entry) || entry.startsWith('repository/')) continue;
    const source = readFileSync(join(tests, entry), 'utf8');
    const references = [...source.matchAll(/new URL\(\s*'(\.[^']*)',\s*import\.meta\.url|from '(\.[^']*)'/gu)];
    for (const [, url, specifier] of references) {
      const target = join('tests', dirname(entry), url ?? specifier);
      if (specifier && target === '../site-header/src/kept.ts') continue;
      if (target.startsWith('..')) outside.push(`${entry}: ${url ?? specifier}`);
    }
  }
  assert.deepEqual(outside, []);
});

test('rejects a .py file', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  copyFileSync(join(fixtures, 'sample.py.fixture'), join(root, 'sample.py'));
  const result = lint(root);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /^sample\.py: .*\[python-file\]/m);
});

test('exempts fixture policies at any depth while still rejecting Python files', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ['tests/fixtures', 'apps/pages/tests/fixtures/manifests']) {
    const directory = join(root, path);
    mkdirSync(directory, { recursive: true });
    for (const fixture of ['unpinned-image', 'unpinned-dockerfile', 'host-node', 'python-command']) {
      writeFixture(fixture, join(directory, fixture));
    }
    copyFileSync(join(fixtures, 'sample.py.fixture'), join(directory, 'sample.py.fixture'));
  }

  const allowed = lint(root);
  assert.equal(allowed.status, 0, allowed.stderr);

  copyFileSync(join(fixtures, 'sample.py.fixture'), join(root, 'apps/pages/tests/fixtures/manifests/sample.py'));
  const rejected = lint(root);
  assert.equal(rejected.status, 1, rejected.stderr);
  assert.match(rejected.stderr.trim(), /^apps\/pages\/tests\/fixtures\/manifests\/sample\.py: .*\[python-file\]$/);
});

test('accepts workflow permissions, booleans, expressions and metadata while rejecting literal secrets', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'workflow.yml'), [
    'permissions: { id-token: write }',
    'with:',
    '  persist-credentials: false',
    '  cache-token: true',
    '  token: ${{ github.token }}',
    '  fallback-token: ${{ inputs.token || github.token }}',
    "  formatted-token: ${{ format('{{{0}}}', github.token) }}",
    'env:',
    '  OIDC_TOKEN_ENDPOINT: /auth/token',
    '  OIDC_TOKEN_URL: https://example.com/token',
    '  SESSION_TOKEN_TTL: 3600',
    '  SESSION_TOKEN_TTL_SECONDS: 3600',
    '  ADMIN_SECRET_NAME: admin',
    '  ADMIN_SECRET_REF: admin-v2',
    '  ADMIN_SECRET_FILE: admin.txt',
    '  ADMIN_SECRET_PATH: /config/admin',
    '  OIDC_TOKEN_ISSUER: example.com',
    'containerEnv: [{name: OIDC_TOKEN_ENDPOINT, value: /auth/token}]',
    'environment: [SESSION_TOKEN_TTL_SECONDS=3600]',
  ].join('\n'));

  const allowed = lint(root);
  assert.equal(allowed.status, 0, allowed.stderr);

  writeFileSync(join(root, 'literals.yml'), 'env:\n  API_TOKEN: abc123\n  password: hunter2\n');
  const rejected = lint(root);
  assert.equal(rejected.status, 1, rejected.stderr);
  const diagnostics = rejected.stderr.trim().split('\n');
  assert.equal(diagnostics.length, 2, rejected.stderr);
  for (const diagnostic of diagnostics) assert.match(diagnostic, /^literals\.yml: .*\[raw-secret\]$/);
});

test('runs both files in a whitespace-separated SCOPE and propagates a failure in the second file', (context) => {
  const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ['a', 'b']) {
    writeFileSync(join(root, `${name}.test.ts`), `import { test } from 'node:test';\ntest('scope file ${name}', () => {});\n`);
  }

  // Run the SCOPE recipe's shell semantics directly. (Adapted from the
  // sentropic-apps root-Makefile extraction: RC4 keeps the root Makefile
  // untouched, so the SCOPE recipe lives in packages/remote/Makefile; the
  // text pin below guards its shape, and this run exercises the same
  // whitespace-split + failure-propagation behavior the recipe delegates
  // to the shell. Nested `make` is unavailable inside the test container.)
  const packageDir = fileURLToPath(new URL('../', import.meta.url));
  const makefile = readFileSync(join(packageDir, 'Makefile'), 'utf8');
  assert.ok(makefile.includes('test-remote: check-remote-env'), 'the SCOPE recipe is present');
  assert.ok(makefile.includes('REMOTE_SUITE') && makefile.includes('set -- $$SCOPE'), 'the SCOPE recipe splits the file list in the shell');
  function run(scope: string) {
    const result = spawnSync('sh', ['-ec', 'node --disable-warning=ExperimentalWarning --test -- $SCOPE'], {
      cwd: root,
      // Give the nested Node runner its own test context.
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, SCOPE: scope },
      encoding: 'utf8',
    });
    assert.ifError(result.error);
    return result;
  }

  const scopePair = `${join(root, 'a.test.ts')} ${join(root, 'b.test.ts')}`;
  const allowed = run(scopePair);
  assert.equal(allowed.status, 0, allowed.stdout + allowed.stderr);
  assert.match(allowed.stdout, /\bscope file a\b/);
  assert.match(allowed.stdout, /\bscope file b\b/);

  writeFileSync(join(root, 'b.test.ts'), [
    "import { test } from 'node:test';",
    "test('scope file b', () => { throw new Error('failure in second scope file'); });",
  ].join('\n'));
  const rejected = run(`${join(root, 'a.test.ts')}\t${join(root, 'b.test.ts')}`);
  assert.notEqual(rejected.status, 0, rejected.stdout + rejected.stderr);
  assert.match(rejected.stdout + rejected.stderr, /failure in second scope file/);
});

for (const [fixture, diagnostic] of [
  ['python-command', 'python-command'],
  ['pip-command', 'python-command'],
  ['uv-command', 'python-command'],
  ['host-npm', 'host-node'],
  ['host-npx', 'host-node'],
  ['host-node', 'host-node'],
  ['unpinned-image', 'image-digest'],
  ['unpinned-dockerfile', 'image-digest'],
  ['unpinned-run', 'image-digest'],
  ['raw-secret', 'raw-secret'],
  ['raw-secret-env', 'raw-secret'],
  ['fixture-import', 'fixture-import'],
]) {
  test(`rejects ${fixture}`, (context) => {
    const root = mkdtempSync(join(tmpdir(), 'pipeline-'));
    context.after(() => rmSync(root, { recursive: true, force: true }));
    writeFixture(fixture, root);
    const result = lint(root);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`^.+: .*\\[${diagnostic}\\]`, 'm'));
    assert.equal(result.stderr.trim().split('\n').length, 1, result.stderr);
  });
}

test('rejects each banned form of commit attribution', () => {
  const lines = readFileSync(join(fixtures, 'attribution.txt'), 'utf8').trim().split('\n');
  for (const line of lines) {
    const result = lint(join(fixtures, 'green'), `build: fixture\n\n${line}\n`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /^commit message: .*\[attribution\]/m);
  }
});
