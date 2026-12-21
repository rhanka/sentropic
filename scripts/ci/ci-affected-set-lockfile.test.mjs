import test from 'node:test';
import assert from 'node:assert/strict';
import { rootManifestAffected, lockfileAffected } from './ci-affected-set-lockfile.mjs';
import { tempRoot, fixture, chainFixture, graphOf } from './ci-affected-set-fixtures.mjs';

test('diffs the root manifest: overrides change selects everything, workspaces-only change does not', () => {
  const base = { name: 'fixture-root', workspaces: ['packages/*'], overrides: { zod: '4.0.0' } };
  assert.equal(rootManifestAffected(base, { ...base, overrides: { zod: '4.1.0' } }).all, true);
  assert.equal(rootManifestAffected(base, { ...base, devDependencies: { typescript: '5.5.0' } }).all, true);
  assert.equal(rootManifestAffected(base, { ...base, workspaces: ['packages/*', 'tools/*'] }).all, false);
  assert.equal(rootManifestAffected(null, base).all, true);
  assert.equal(rootManifestAffected(base, null).all, true);
});

test('maps a lockfile-only diff on one workspace tree to that workspace and its consumers', () => {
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
    '': { name: 'fixture-root' },
    'packages/a': { name: '@fixture/a', version: '1.0.0', dependencies: { lodash: '^4.17.20' } },
    'packages/a/node_modules/lodash': { version: '4.17.21' },
    'packages/isolated': { name: '@fixture/isolated', version: '1.0.0' },
  } };
  const lock = lockfileAffected(baseLock, headLock, graph);
  assert.equal(lock.all, false);
  assert.deepEqual([...lock.workspaces], ['packages/a']);
});

test('maps a root-hoisted lockfile entry through the lockfile graph, including transitive deps', () => {
  const root = tempRoot();
  fixture(root, ['packages/*'], {
    'packages/a': { name: '@fixture/a', version: '1.0.0', dependencies: { 'diagram-js': '^0.2.4' } },
    'packages/b': { name: '@fixture/b', version: '1.0.0', dependencies: { '@fixture/a': '^1.0.0' } },
    'packages/isolated': { name: '@fixture/isolated', version: '1.0.0' },
  });
  const graph = graphOf(root);
  // diagram-js-ui is a transitive dep of diagram-js, declared in no manifest.
  const baseLock = { packages: {
    '': { name: 'fixture-root' },
    'packages/a': { name: '@fixture/a', version: '1.0.0', dependencies: { 'diagram-js': '^0.2.4' } },
    'packages/b': { name: '@fixture/b', version: '1.0.0', dependencies: { '@fixture/a': '^1.0.0' } },
    'packages/isolated': { name: '@fixture/isolated', version: '1.0.0' },
    'node_modules/@fixture/a': { resolved: 'packages/a', link: true },
    'node_modules/diagram-js': { version: '0.2.4', dependencies: { '@bpmn-io/diagram-js-ui': '^0.2.4' } },
    'node_modules/@bpmn-io/diagram-js-ui': { version: '0.2.4' },
  } };
  const headLock = { packages: {
    ...baseLock.packages,
    'node_modules/@bpmn-io/diagram-js-ui': { version: '0.2.5' },
  } };
  const lock = lockfileAffected(baseLock, headLock, graph);
  assert.equal(lock.all, false);
  assert.deepEqual([...lock.workspaces].sort(), ['packages/a']);
});

test('selects everything when root overrides or root devDependencies change in the lockfile', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const baseLock = { packages: { '': { name: 'fixture-root', devDependencies: { typescript: '5.4.5' } } } };
  const headLock = { packages: { '': { name: 'fixture-root', devDependencies: { typescript: '5.5.0' } } } };
  assert.equal(lockfileAffected(baseLock, headLock, graph).all, true);
  const baseOverride = { packages: { '': { name: 'fixture-root', overrides: { zod: '4.0.0' } } } };
  const headOverride = { packages: { '': { name: 'fixture-root', overrides: { zod: '4.1.0' } } } };
  assert.equal(lockfileAffected(baseOverride, headOverride, graph).all, true);
});

test('fails closed on unmapped lockfile entries and missing lockfiles', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  // An orphan entry consumed by no workspace and no other entry: unmapped.
  const baseLock = { packages: { '': {}, 'node_modules/orphan-pkg': { version: '1.0.0' } } };
  const headLock = { packages: { '': {}, 'node_modules/orphan-pkg': { version: '1.0.1' } } };
  const unmapped = lockfileAffected(baseLock, headLock, graph);
  assert.equal(unmapped.all, true);
  assert.match(unmapped.reason, /unmapped lock entry/);
  assert.throws(() => lockfileAffected(null, headLock, graph), /lockfile missing/);
  // An entry under a non-workspace tree consumed by no workspace: unmapped.
  const outside = lockfileAffected(
    { packages: { '': {}, 'tools/x/node_modules/y': { version: '1' } } },
    { packages: { '': {}, 'tools/x/node_modules/y': { version: '2' } } }, graph);
  assert.equal(outside.all, true);
  assert.match(outside.reason, /unmapped lock entry/);
});
