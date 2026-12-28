import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  expandWorkspaces, buildGraph, affectedClosure, ownerWorkspace,
  isGlobalPath, isImagePath, isIgnoredPath, classifyArea, lockEntryName,
} from './ci-affected-set-graph.mjs';
import { tempRoot, fixture, chainFixture, graphOf } from './ci-affected-set-fixtures.mjs';

test('expands workspaces globs and rejects unsupported patterns', () => {
  const root = tempRoot();
  chainFixture(root);
  assert.deepEqual(expandWorkspaces(['packages/*'], root),
    ['packages/a', 'packages/b', 'packages/c', 'packages/d', 'packages/isolated']);
  assert.deepEqual(expandWorkspaces(['api', 'packages/*'], root).includes('api'), true);
  assert.throws(() => expandWorkspaces(['packages/**'], root), /unsupported workspaces glob/);
  assert.throws(() => expandWorkspaces(['missing/*'], root), /workspaces parent unreadable/);
});

test('propagates a change in A to the whole 4-level consumer chain, not to isolated workspaces', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  const affected = affectedClosure(graph, new Set(['packages/a']));
  assert.deepEqual([...affected].sort(),
    ['packages/a', 'packages/b', 'packages/c', 'packages/d']);
  assert.equal(affected.has('packages/isolated'), false);
});

test('propagates through peer, dev and optional dependency fields', () => {
  const root = tempRoot();
  fixture(root, ['packages/*'], {
    'packages/a': { name: '@fixture/a', version: '1.0.0' },
    'packages/b': { name: '@fixture/b', version: '1.0.0', peerDependencies: { '@fixture/a': '^1.0.0' } },
    'packages/c': { name: '@fixture/c', version: '1.0.0', devDependencies: { '@fixture/b': '^1.0.0' } },
    'packages/d': { name: '@fixture/d', version: '1.0.0', optionalDependencies: { '@fixture/c': '^1.0.0' } },
  });
  const graph = graphOf(root);
  assert.deepEqual([...affectedClosure(graph, new Set(['packages/a']))].sort(),
    ['packages/a', 'packages/b', 'packages/c', 'packages/d']);
});

test('discovers a newly added workspace via the workspaces glob alone and retests its consumers', () => {
  const root = tempRoot();
  chainFixture(root);
  // Head adds packages/e, consumed by packages/d.
  fs.mkdirSync(path.join(root, 'packages/e'), { recursive: true });
  fs.writeFileSync(path.join(root, 'packages/e/package.json'),
    JSON.stringify({ name: '@fixture/e', version: '1.0.0' }, null, 2));
  const dManifest = JSON.parse(fs.readFileSync(path.join(root, 'packages/d/package.json'), 'utf8'));
  dManifest.dependencies['@fixture/e'] = '^1.0.0';
  fs.writeFileSync(path.join(root, 'packages/d/package.json'), JSON.stringify(dManifest, null, 2));
  const graph = graphOf(root);
  assert.ok(graph.workspaceDirs.includes('packages/e'));
  const affected = affectedClosure(graph, new Set(['packages/e']));
  assert.deepEqual([...affected].sort(), ['packages/d', 'packages/e']);
});

test('fails closed on duplicate names, missing names and self-dependencies', () => {
  const root = tempRoot();
  fixture(root, ['packages/*'], {
    'packages/a': { name: '@fixture/a', version: '1.0.0' },
    'packages/b': { name: '@fixture/a', version: '1.0.0' },
  });
  assert.throws(() => graphOf(root), /duplicate workspace name/);
  const root2 = tempRoot();
  fixture(root2, ['packages/*'], { 'packages/a': { version: '1.0.0' } });
  assert.throws(() => graphOf(root2), /workspace without a name/);
  const root3 = tempRoot();
  fixture(root3, ['packages/*'], {
    'packages/a': { name: '@fixture/a', version: '1.0.0', dependencies: { '@fixture/a': '^1.0.0' } },
  });
  assert.throws(() => graphOf(root3), /depends on itself/);
});

test('maps changed files to their owning workspace (longest prefix wins)', () => {
  const root = tempRoot();
  chainFixture(root);
  const graph = graphOf(root);
  assert.equal(ownerWorkspace(graph, 'packages/a/src/index.ts'), 'packages/a');
  assert.equal(ownerWorkspace(graph, 'packages/a'), 'packages/a');
  assert.equal(ownerWorkspace(graph, 'docs/readme.md'), null);
  assert.equal(ownerWorkspace(graph, 'packages/aardvark/x.ts'), null);
});

test('classifies global, image, root-manifest and ignored paths', () => {
  for (const file of ['Makefile', 'docker-compose.yml', 'docker-compose.test.yml',
    '.github/workflows/ci.yml', 'scripts/ci/ci-affected-set.mjs',
    '.dockerignore', 'vitest.config.ts', '.security/audit-gate.mjs']) {
    assert.equal(isGlobalPath(file), true, file);
  }
  assert.equal(isGlobalPath('packages/a/src/index.ts'), false);
  // Root manifests are diff-classified, never blanket-global.
  assert.equal(isGlobalPath('package.json'), false);
  assert.equal(isGlobalPath('package-lock.json'), false);
  for (const file of ['api/Dockerfile', 'ui/Dockerfile', 'packages/remote/Dockerfile',
    'docker-compose.ci.yml', 'deploy/k8s/overlays/preprod/x.sh', '.dockerignore']) {
    assert.equal(isImagePath(file), true, file);
  }
  assert.equal(isImagePath('packages/a/src/index.ts'), false);
  for (const file of ['README.md', 'docs/x.md', 'plan/01-BRANCH_x.md', 'rules/MASTER.md',
    'spec/y.md', 'BRANCH.md', 'tmp/scratch.txt']) {
    assert.equal(isIgnoredPath(file), true, file);
  }
  assert.equal(isIgnoredPath('packages/a/src/index.ts'), false);
  assert.equal(isIgnoredPath('scripts/ci/x.mjs'), false);
});

test('classifies area tags for known non-workspace paths', () => {
  assert.equal(classifyArea('apps/auth-idp/web/x.ts'), 'apps/auth-idp');
  assert.equal(classifyArea('apps/artifact-content/src/host.ts'), 'apps/artifact-content');
  assert.equal(classifyArea('apps/instance/main.ts'), 'apps/instance');
  assert.equal(classifyArea('apps/sandbox-node/x.ts'), 'apps/sandbox-node');
  assert.equal(classifyArea('apps/other/x.ts'), 'apps');
  assert.equal(classifyArea('e2e/tests/x.spec.ts'), 'e2e');
  assert.equal(classifyArea('deploy/k8s/x.yaml'), 'deploy');
  assert.equal(classifyArea('tools/x/m.js'), 'tools');
  assert.equal(classifyArea('scripts/y.sh'), 'scripts');
  assert.equal(classifyArea('packages/a/x.ts'), null);
  assert.equal(classifyArea('README.md'), null);
});

test('extracts package names from lockfile keys', () => {
  assert.equal(lockEntryName('node_modules/lodash'), 'lodash');
  assert.equal(lockEntryName('node_modules/@scope/pkg'), '@scope/pkg');
  assert.equal(lockEntryName('api/node_modules/jose'), 'jose');
  assert.equal(lockEntryName('a/node_modules/b/node_modules/c'), 'c');
  assert.equal(lockEntryName('packages/a'), null);
  assert.equal(lockEntryName(''), null);
});

test('B4: Markdown is ignored only in anchored documentation locations, never in src/skills/tests/fixtures', () => {
  // B4 (Helium review): the blanket /\.md$/ silently dropped runtime and
  // test-fixture Markdown. These real repo paths must NOT be ignored.
  for (const file of [
    // Loaded at runtime by packages/skills/src/bundles/foundation/load-skill.ts
    'packages/skills/src/bundles/foundation/document_generate/SKILL.md',
    // Asserted by packages/harness/tests/cli/skills-install.spec.ts
    'packages/harness/skills/adopt/SKILL.md',
    // Read directly by e2e/tests/08-documents-summary.spec.ts
    'e2e/tests/fixtures/spec-concat.md',
    // Runtime/template Markdown inside workspaces
    'api/src/services/artifacts/live/README.md',
    'api/tests/fixtures/golden/br26/README.md',
    'packages/cluster-mesh/tests/fixtures/remote-spec-r11-section6.md',
    'packages/artifacts/src/profile/MIGRATION.md',
  ]) {
    assert.equal(isIgnoredPath(file), false, file);
  }
  // Documentation locations stay ignored.
  for (const file of [
    'README.md', 'BRANCH.md', 'AGENTS.md', 'CHANGELOG.md',
    'docs/guide.md', 'plan/01-BRANCH_x.md', 'rules/MASTER.md', 'spec/y.md',
    'track/x.md', '.track/y.md', 'tmp/scratch.md', '.tmp/report.md',
    '.cursor/rules/MASTER.md', '.claude/skills/adopt/SKILL.md',
    '.github/REQUIRED_CHECKS.md', '.components/tech-debt-api.md',
  ]) {
    assert.equal(isIgnoredPath(file), true, file);
  }
});
