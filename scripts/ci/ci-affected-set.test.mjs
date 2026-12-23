import test from 'node:test';
import assert from 'node:assert/strict';
import { selectAffected, computeReport, computeLaneOutputs } from './ci-affected-set.mjs';
import { tempRoot, chainFixture, graphOf } from './ci-affected-set-fixtures.mjs';

test('selects nothing for a docs-only change', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const selection = selectAffected({ graph, changedFiles: ['README.md', 'docs/guide.md'] });
  assert.equal(selection.all, false);
  assert.equal(selection.image, false);
  assert.deepEqual([...selection.workspaces], []);
});

test('selects everything for shared tooling changes', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  for (const file of ['Makefile', '.github/workflows/ci.yml', 'scripts/ci/other.mjs',
    'docker-compose.test.yml']) {
    const selection = selectAffected({ graph, changedFiles: [file] });
    assert.equal(selection.all, true, file);
    assert.equal(selection.workspaces.size, graph.workspaceDirs.length, file);
  }
});

test('diffs the root manifest: overrides change selects everything, workspaces-only change does not', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const base = { name: 'fixture-root', workspaces: ['packages/*'], overrides: { zod: '4.0.0' } };
  const withManifests = (headManifest) => selectAffected({ graph, changedFiles: ['package.json'],
    baseRootManifest: base, headRootManifest: headManifest });
  assert.equal(withManifests({ ...base, overrides: { zod: '4.1.0' } }).all, true);
  const selection = withManifests({ ...base, workspaces: ['packages/*', 'tools/*'] });
  assert.equal(selection.all, false);
  assert.deepEqual([...selection.workspaces], []);
  // Without both sides the diff is unavailable: fail closed.
  assert.equal(selectAffected({ graph, changedFiles: ['package.json'] }).all, true);
});

test('classifies known non-workspace areas as area tags instead of failing closed', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const selection = selectAffected({ graph, changedFiles: [
    'e2e/tests/02-auth.spec.ts', 'apps/auth-idp/web/src/lib/oauth.ts',
    'deploy/k8s/overlays/prod/x.yaml', 'tools/memory-mcp-l5/x.mjs', 'scripts/publish-api-image.sh',
  ] });
  assert.equal(selection.all, false);
  assert.deepEqual([...selection.areas].sort(),
    ['apps/auth-idp', 'deploy', 'e2e', 'scripts', 'tools']);
  assert.deepEqual([...selection.workspaces], []);
});

test('fails closed on paths outside every workspace, area and ignored set', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const selection = selectAffected({ graph, changedFiles: ['unknown-top-level-dir/x.sh'] });
  assert.equal(selection.all, true);
  assert.match(selection.reason, /unowned paths/);
});

test('keeps the image flag set when Docker files change inside a workspace', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const selection = selectAffected({ graph, changedFiles: ['packages/a/Dockerfile'] });
  assert.equal(selection.all, false);
  assert.equal(selection.image, true);
  assert.deepEqual([...selection.workspaces].sort(),
    ['packages/a', 'packages/b', 'packages/c', 'packages/d']);
});

test('maps a lockfile-only diff to the workspace and its consumers via selectAffected', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const baseLock = { packages: {
    '': { name: 'fixture-root' },
    'packages/a': { name: '@fixture/a', version: '1.0.0', dependencies: { lodash: '^4.17.20' } },
    'packages/a/node_modules/lodash': { version: '4.17.20' },
    'packages/isolated': { name: '@fixture/isolated', version: '1.0.0' },
  } };
  const headLock = { packages: {
    ...baseLock.packages,
    'packages/a/node_modules/lodash': { version: '4.17.21' },
  } };
  const selection = selectAffected({ graph, changedFiles: ['package-lock.json'], baseLock, headLock });
  assert.equal(selection.all, false);
  assert.deepEqual([...selection.workspaces].sort(),
    ['packages/a', 'packages/b', 'packages/c', 'packages/d']);
  assert.equal(selection.workspaces.has('packages/isolated'), false);
  // Without both lockfiles the diff is unavailable: fail closed.
  assert.equal(selectAffected({ graph, changedFiles: ['package-lock.json'] }).all, true);
});

test('computeReport fails closed when the base ref is missing', () => {
  const root = tempRoot();
  chainFixture(root);
  const report = computeReport({ rootDir: root, base: 'refs/heads/does-not-exist', head: 'HEAD' });
  assert.equal(report.all, true);
  assert.match(report.reason, /computation error/);
});

test('computeLaneOutputs fails closed when the base ref is missing', () => {
  const root = tempRoot();
  chainFixture(root);
  const outputs = computeLaneOutputs({ rootDir: root, base: 'refs/heads/nope', head: 'HEAD' });
  assert.equal(outputs.global, 'true');
  assert.equal(outputs.ui, 'true');
  assert.match(outputs.affected_set_error, /error/);
});
