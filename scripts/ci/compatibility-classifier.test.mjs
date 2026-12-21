// Compatibility classification fixtures (make test-ci-compatibility).
// Every library change kind maps to the consumer selection it requires:
// internal fix, additive, breaking, explicit adoption, root lock/toolchain,
// runtime/security, UI-only, and shared auth-ui assets. Unknown or missing
// evidence selects full blocking integration.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHANGE_KINDS,
  classifyCompatibility,
  classifyFileArea,
  classifyPackageChange,
  isPackageSupportFile,
} from './compatibility-classifier.mjs';

const lib = (slug, version, deps = {}) => ({ name: `@sentropic/${slug}`, version, dependencies: deps });
const app = (name, version, deps = {}) => ({ name, version, dependencies: deps });

test('should reject an empty or missing file list as unknown', () => {
  for (const files of [[], null, undefined, 'packages/comments/src/a.ts']) {
    const verdict = classifyCompatibility({ files, packages: [] });
    assert.equal(verdict.kind, 'unknown', JSON.stringify(files));
    assert.match(verdict.reasons.join('\n'), /file evidence/);
  }
});

test('should reject an unrecognized path as unknown', () => {
  const verdict = classifyCompatibility({ files: ['vendor/secret-mystery/x.ts'], packages: [] });
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reasons.join('\n'), /vendor\/secret-mystery\/x\.ts/);
});

test('should classify docs and test-only edits as internal fix', () => {
  const verdict = classifyCompatibility({
    files: ['packages/comments/tests/a.test.ts', 'packages/comments/README.md'],
    packages: [{ slug: 'comments', scope: 'library', published: lib('comments', '0.3.1'), candidate: lib('comments', '0.3.1') }],
  });
  assert.equal(verdict.kind, 'internal-fix');
  assert.match(verdict.reasons.join('\n'), /no functional change/);
});

test('should classify a patch bump with identical deps as internal fix', () => {
  const verdict = classifyPackageChange({
    slug: 'comments',
    scope: 'library',
    files: ['packages/comments/src/store.ts'],
    published: lib('comments', '0.3.1', { hono: '^4.10.7' }),
    candidate: lib('comments', '0.3.2', { hono: '^4.10.7' }),
  });
  assert.equal(verdict.kind, 'internal-fix');
});

test('should reject a changed source without a version bump as unknown', () => {
  const verdict = classifyPackageChange({
    slug: 'comments',
    scope: 'library',
    files: ['packages/comments/src/store.ts'],
    published: lib('comments', '0.3.1'),
    candidate: lib('comments', '0.3.1'),
  });
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reasons.join('\n'), /without version bump/);
});

test('should classify a minor bump as additive and a major bump as breaking', () => {
  const minor = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1'), candidate: lib('comments', '0.4.0'),
  });
  assert.equal(minor.kind, 'additive');
  const major = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1'), candidate: lib('comments', '1.0.0'),
  });
  assert.equal(major.kind, 'breaking');
  assert.match(major.reasons.join('\n'), /major/);
});

test('should classify a removed dependency or a tightened floor as breaking', () => {
  const removed = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1', { hono: '^4.10.7', zod: '^3.25.76' }),
    candidate: lib('comments', '0.3.2', { hono: '^4.10.7' }),
  });
  assert.equal(removed.kind, 'breaking');
  assert.match(removed.reasons.join('\n'), /removed dependency: zod/);
  const tightened = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1', { hono: '^4.10.7' }),
    candidate: lib('comments', '0.3.2', { hono: '^4.13.0' }),
  });
  assert.equal(tightened.kind, 'breaking');
  assert.match(tightened.reasons.join('\n'), /tightened floor/);
});

test('should classify an added dependency as additive', () => {
  const verdict = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1', { hono: '^4.10.7' }),
    candidate: lib('comments', '0.4.0', { hono: '^4.10.7', zod: '^3.25.76' }),
  });
  assert.equal(verdict.kind, 'additive');
  assert.match(verdict.reasons.join('\n'), /added dependency: zod/);
});

test('should reject a file: dependency value as unknown because workspaces resolve source', () => {
  const verdict = classifyPackageChange({
    slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts', 'packages/comments/package.json'],
    published: lib('comments', '0.3.1', {}),
    candidate: lib('comments', '0.3.2', { '@sentropic/contracts': 'file:../contracts' }),
  });
  assert.equal(verdict.kind, 'unknown');
  assert.match(verdict.reasons.join('\n'), /not registry evidence/);
});

test('should reject missing manifest evidence as unknown', () => {
  for (const entry of [
    { slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts'], published: null, candidate: lib('comments', '0.3.2') },
    { slug: 'comments', scope: 'library', files: ['packages/comments/src/a.ts'], published: lib('comments', '0.3.1'), candidate: null },
  ]) {
    assert.equal(classifyPackageChange(entry).kind, 'unknown', JSON.stringify(entry.published));
  }
});

test('should classify an application adopting a new library range as explicit adoption', () => {
  const verdict = classifyPackageChange({
    slug: 'api', scope: 'application', files: ['api/package.json'],
    published: app('api', '0.0.0', { '@sentropic/comments': 'file:../packages/comments' }),
    candidate: app('api', '0.0.0', { '@sentropic/comments': '0.4.0' }),
  });
  assert.equal(verdict.kind, 'explicit-adoption');
  assert.match(verdict.reasons.join('\n'), /adopts @sentropic\/comments/);
});

test('should classify root lock changes as root lock/toolchain', () => {
  const verdict = classifyCompatibility({ files: ['package-lock.json'], packages: [] });
  assert.equal(verdict.kind, 'root-lock-toolchain');
});

test('should classify api, deployment runtime and security paths as runtime/security', () => {
  for (const file of ['api/src/routes/x.ts', 'deploy/idp-sync/run.mjs', '.security/audit-allowlist.json']) {
    const verdict = classifyCompatibility({ files: [file], packages: [] });
    assert.equal(verdict.kind, 'runtime-security', file);
  }
});

test('should classify only Kubernetes manifests and deployment checks as deployment-only', () => {
  const files = ['BRANCH.md', 'deploy/k8s/overlays/prod/kustomization.yaml',
    'deploy/ci/artifact-content/bundle-checks.mjs', 'deploy/ci/artifact-content/bundle.selftest.mjs',
    'deploy/ci/preprod-a4/bundle.selftest.mjs'];
  assert.equal(classifyCompatibility({ files }).kind, 'deployment-only');
  for (const extra of ['api/src/index.ts', 'package-lock.json',
    'scripts/ci/compatibility-classifier.mjs', 'vendor/unknown.ts']) {
    assert.notEqual(classifyCompatibility({ files: [...files, extra] }).kind, 'deployment-only', extra);
  }
});

test('should require full integration for executable deployment files including generated ConfigMap inputs', () => {
  for (const file of ['deploy/k8s/overlays/prod/idp-identity-sync/export-prod.sh',
    'deploy/k8s/overlays/prod/idp-identity-sync/export-prod.sql',
    'deploy/k8s/overlays/prod/idp-identity-sync/reader-role.sql',
    'deploy/k8s/base/run.mjs', 'deploy/k8s/base/run', 'deploy/k8s/base/run.ts']) {
    assert.equal(classifyFileArea(file), 'runtime-security', file);
    for (const files of [[file], ['deploy/k8s/overlays/prod/kustomization.yaml', file]]) {
      assert.equal(classifyCompatibility({ files }).kind, 'runtime-security', file);
    }
  }
});

test('should classify k8s ConfigMap data files as deployment config', () => {
  for (const file of ['deploy/k8s/overlays/preprod/idp-identity-sync/host-map.csv']) {
    assert.equal(classifyFileArea(file), 'deployment', file);
  }
  const files = ['deploy/ci/idp-identity-sync/README.md',
    'deploy/ci/idp-identity-sync/clients-test.sh',
    'deploy/k8s/overlays/preprod/idp-identity-sync/host-map.csv'];
  assert.equal(classifyCompatibility({ files, packages: [] }).kind, 'deployment-only');
});

test('should classify Dockerfile and workflow edits as toolchain', () => {
  for (const file of ['api/Dockerfile', '.github/workflows/ci.yml', 'Makefile']) {
    assert.equal(classifyFileArea(file), 'toolchain', file);
  }
  const verdict = classifyCompatibility({ files: ['api/Dockerfile'], packages: [] });
  assert.equal(verdict.kind, 'root-lock-toolchain');
});

test('should classify CI scripts as toolchain and docs as benign', () => {
  assert.equal(classifyFileArea('scripts/ci/compatibility-classifier.mjs'), 'toolchain');
  const verdict = classifyCompatibility({ files: ['scripts/ci/compatibility-classifier.mjs'], packages: [] });
  assert.equal(verdict.kind, 'root-lock-toolchain');
  const docs = classifyCompatibility({ files: ['spec/SPEC_STUDY_CI_CD_TEN_MINUTES.md', 'BRANCH.md'], packages: [] });
  assert.equal(docs.kind, 'documentation-only');
});

test('should classify Track ledger files as unrelated metadata with no consumer integration', () => {
  for (const file of ['.track/events.jsonl', '.track/head.json']) {
    assert.equal(classifyFileArea(file), 'unrelated', file);
  }
  const verdict = classifyCompatibility({ files: ['.track/events.jsonl', '.track/head.json'], packages: [] });
  assert.equal(verdict.kind, 'documentation-only');
});

test('should classify ui-only edits as ui-only and shared auth-ui assets as shared asset', () => {
  const ui = classifyCompatibility({ files: ['ui/src/routes/+page.svelte'], packages: [] });
  assert.equal(ui.kind, 'ui-only');
  const shared = classifyCompatibility({
    files: ['packages/auth-ui/src/components/AuthProviderGlyph.svelte'],
    packages: [{ slug: 'auth-ui', scope: 'library',
      published: lib('auth-ui', '0.2.0'), candidate: lib('auth-ui', '0.2.1') }],
  });
  assert.equal(shared.kind, 'shared-asset');
});

test('should keep the most conservative kind when a change spans areas', () => {
  const verdict = classifyCompatibility({
    files: ['packages/comments/src/a.ts', 'packages/comments/package.json', 'ui/src/x.ts'],
    packages: [{ slug: 'comments', scope: 'library',
      published: lib('comments', '0.3.1', {}), candidate: lib('comments', '0.4.0', {}) }],
  });
  assert.equal(verdict.kind, 'additive');
  const broke = classifyCompatibility({
    files: ['packages/comments/src/a.ts', 'packages/comments/package.json', 'api/src/x.ts'],
    packages: [{ slug: 'comments', scope: 'library',
      published: lib('comments', '0.3.1', {}), candidate: lib('comments', '0.4.0', {}) }],
  });
  assert.equal(broke.kind, 'runtime-security');
});

test('should expose every documented change kind', () => {
  assert.deepEqual([...CHANGE_KINDS].sort(), ['additive', 'breaking', 'explicit-adoption',
    'deployment-only', 'documentation-only', 'internal-fix', 'root-lock-toolchain', 'runtime-security', 'shared-asset', 'ui-only', 'unknown'].sort());
});

test('should recognize non-src support files only for known packages', () => {
  for (const file of [
    'packages/remote/Makefile',
    'packages/remote/deploy/sql/enrollment.sql',
    'packages/remote/equivalence.json',
    'packages/remote/scripts/export-client-profile.mjs',
  ]) {
    assert.equal(classifyFileArea(file), 'package-support', file);
    assert.equal(isPackageSupportFile(file, 'remote'), true, file);
    assert.equal(isPackageSupportFile(file, 'comments'), false, file);
    const unknownPkg = file.replace('packages/remote/', 'packages/unregistered-pkg/');
    assert.equal(classifyFileArea(unknownPkg), 'unknown', unknownPkg);
    assert.equal(classifyCompatibility({ files: [unknownPkg], packages: [] }).kind, 'unknown', unknownPkg);
  }
  assert.equal(classifyFileArea('packages/remote/unknown.bin'), 'unknown');
  assert.equal(classifyCompatibility({ files: ['packages/remote/unknown.bin'], packages: [] }).kind, 'unknown');
});

test('should recognize standalone package-lock.json only for known packages', () => {
  assert.equal(classifyFileArea('packages/remote/package-lock.json'), 'package-support');
  assert.equal(isPackageSupportFile('packages/remote/package-lock.json', 'remote'), true);
  assert.equal(isPackageSupportFile('packages/remote/package-lock.json', 'comments'), false);
  assert.equal(classifyFileArea('packages/unregistered-pkg/package-lock.json'), 'unknown');
  assert.equal(classifyFileArea('packages/remote/sub/package-lock.json'), 'unknown');
  const privRemote = { ...lib('remote', '0.1.0'), private: true };
  const verdict = classifyCompatibility({
    files: ['packages/remote/package-lock.json'],
    packages: [{ slug: 'remote', scope: 'library', published: privRemote, candidate: privRemote }],
  });
  assert.equal(verdict.kind, 'internal-fix');
  const publicPkg = classifyCompatibility({
    files: ['packages/comments/package-lock.json'],
    packages: [{ slug: 'comments', scope: 'library', published: lib('comments', '0.3.1'), candidate: lib('comments', '0.3.1') }],
  });
  assert.equal(publicPkg.kind, 'unknown');
});

test('should scope root package-lock.json only when diff proves owned private zero-edge libraries', () => {
  const privRemote0 = { ...lib('remote', '0.1.0'), private: true };
  const privRemote1 = { ...lib('remote', '0.1.1', { '@sentropic/auth-client': '0.2.0' }), private: true };
  const graph = {
    workspaceDirs: ['api', 'packages/auth-client', 'packages/comments', 'packages/remote'],
    consumers: new Map([
      ['api', new Set()],
      ['packages/auth-client', new Set(['api', 'packages/remote'])],
      ['packages/comments', new Set(['api'])],
      ['packages/remote', new Set()],
    ]),
  };
  const baseLock = { packages: {
    '': { name: 'root' },
    'packages/remote': { name: '@sentropic/remote', version: '0.1.0', dependencies: {} },
    'packages/comments': { name: '@sentropic/comments', version: '0.3.1', dependencies: {} },
    'node_modules/@sentropic/auth-client': { resolved: 'packages/auth-client', link: true },
  } };
  const remoteOnlyHead = { packages: {
    ...baseLock.packages,
    'packages/remote': { name: '@sentropic/remote', version: '0.1.1', dependencies: { '@sentropic/auth-client': '0.2.0' } },
  } };
  const packages = [
    { slug: 'remote', scope: 'library', published: privRemote0, candidate: privRemote1 },
    { slug: 'comments', scope: 'library', published: lib('comments', '0.3.1'), candidate: lib('comments', '0.3.1') },
  ];
  const scoped = classifyCompatibility({
    files: ['package-lock.json', 'packages/remote/package.json', 'packages/remote/package-lock.json'],
    packages,
    rootLock: { baseLock, headLock: remoteOnlyHead, graph },
  });
  assert.equal(scoped.kind, 'internal-fix');
  // Without rootLock evidence it still fails closed.
  assert.equal(classifyCompatibility({
    files: ['package-lock.json', 'packages/remote/package.json', 'packages/remote/package-lock.json'],
    packages,
  }).kind, 'root-lock-toolchain');
  // Touching root package.json still fails closed.
  assert.equal(classifyCompatibility({
    files: ['package.json', 'package-lock.json', 'packages/remote/package.json'],
    packages,
    rootLock: { baseLock, headLock: remoteOnlyHead, graph },
  }).kind, 'root-lock-toolchain');
  // Root devDependencies/overrides, unmapped entries, or consumed/public packages still fail closed.
  const rootOverrideHead = { packages: { ...remoteOnlyHead.packages, '': { name: 'root', overrides: { zod: '4.0.0' } } } };
  const orphanHead = { packages: { ...remoteOnlyHead.packages, 'node_modules/orphan': { version: '1.0.0' } } };
  const publicHead = { packages: { ...remoteOnlyHead.packages, 'packages/comments': { name: '@sentropic/comments', version: '0.3.2' } } };
  for (const headLock of [rootOverrideHead, orphanHead, publicHead, baseLock]) {
    assert.equal(classifyCompatibility({
      files: ['package-lock.json'],
      packages,
      rootLock: { baseLock, headLock, graph },
    }).kind, 'root-lock-toolchain');
  }
});

test('should classify a private zero-edge owned package without a semver bump as internal fix', () => {
  const privRemote = { ...lib('remote', '0.1.0'), private: true };
  const verdict = classifyCompatibility({
    files: [
      'packages/remote/Makefile',
      'packages/remote/deploy/sql/enrollment.sql',
      'packages/remote/equivalence.json',
      'packages/remote/scripts/export-client-profile.mjs',
      'packages/remote/src/main.ts',
      'packages/remote/tests/activation.test.ts',
    ],
    packages: [{ slug: 'remote', scope: 'library', published: privRemote, candidate: privRemote }],
  });
  assert.equal(verdict.kind, 'internal-fix');
  // Switching private -> public must fall back to semver checks.
  const flipped = classifyPackageChange({
    slug: 'remote', scope: 'library',
    files: ['packages/remote/src/main.ts'],
    published: privRemote, candidate: lib('remote', '0.1.0'),
  });
  assert.equal(flipped.kind, 'unknown');
});

test('should fail closed when a non-private package or non-standalone private package edits without a bump', () => {
  const comments = classifyCompatibility({
    files: ['packages/comments/Makefile'],
    packages: [{ slug: 'comments', scope: 'library', published: lib('comments', '0.3.1'), candidate: lib('comments', '0.3.1') }],
  });
  assert.equal(comments.kind, 'unknown');
  assert.match(comments.reasons.join('\n'), /without version bump/);
  const broker = { ...lib('mcp-broker', '0.1.0'), private: true };
  const brokerVerdict = classifyCompatibility({
    files: ['packages/mcp-broker/src/index.ts'],
    packages: [{ slug: 'mcp-broker', scope: 'library', published: broker, candidate: broker }],
  });
  assert.equal(brokerVerdict.kind, 'unknown');
});
