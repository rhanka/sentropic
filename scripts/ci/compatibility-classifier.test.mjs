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

test('should recognize standalone locks only when the registered owner validates them', () => {
  for (const slug of ['remote', 'pages']) {
    const file = `packages/${slug}/package-lock.json`;
    const manifest = { ...lib(slug, '0.1.0'), private: true };
    const packages = [{ slug, published: manifest, candidate: manifest }];
    assert.equal(classifyFileArea(file), 'package-support');
    assert.equal(isPackageSupportFile(file, slug), true);
    assert.equal(classifyCompatibility({ files: [file], packages }).kind, 'internal-fix');
    const boundaries = { components: [{ slug, kind: 'library', private: true,
      validation: null, validationLocks: ['standalone'] }], boundaries: [] };
    assert.equal(classifyCompatibility({ files: [file], packages, boundaries }).kind, 'unknown');
  }
  for (const file of ['packages/comments/package-lock.json', 'packages/unregistered/package-lock.json',
    'packages/mcp-connector-airtable/package-lock.json', 'packages/remote/tools/package-lock.json']) {
    assert.equal(classifyCompatibility({ files: [file] }).kind, 'unknown', file);
  }
});

test('should narrow a root lock diff only for an isolated, private, validated workspace entry', () => {
  const dir = 'packages/remote';
  const manifest = { ...lib('remote', '0.1.0'), private: true };
  const packages = [{ slug: 'remote', published: manifest, candidate: manifest }];
  const graph = { workspaceDirs: [dir, 'api', 'ui'], consumers: new Map() };
  const base = { lockfileVersion: 3, packages: { '': {}, [dir]: { dependencies: { hono: '4.9.0' } } } };
  const head = { ...base, packages: { ...base.packages, [dir]: { dependencies: { hono: '4.9.1' } } } };
  const rootLock = { base, head, graph };
  const input = { files: ['package-lock.json'], packages, rootLock };
  const scoped = classifyCompatibility(input);
  assert.equal(scoped.kind, 'internal-fix');
  assert.equal(scoped.rootLockOwner, 'remote');
  for (const other of ['packages/remote/package-lock.json', 'packages/remote/src/main.ts']) {
    assert.equal(classifyCompatibility({ ...input, files: [...input.files, other] }).kind, 'internal-fix');
  }
  for (const other of ['package.json', 'scripts/ci/check.mjs', 'ui/src/app.ts', 'packages/unregistered/src/index.ts']) {
    assert.equal(classifyCompatibility({ ...input, files: [...input.files, other] }).kind, 'root-lock-toolchain', other);
  }
  assert.equal(classifyCompatibility({ ...input, files: [...input.files, 'packages/remote/unknown.bin'] }).kind, 'unknown');
  assert.equal(classifyCompatibility({ ...input, packages: [] }).kind, 'root-lock-toolchain');
  assert.equal(classifyCompatibility({ ...input,
    packages: [{ ...packages[0], candidate: lib('remote', '0.1.0') }] }).kind, 'root-lock-toolchain');
  for (const changed of [
    { ...head, lockfileVersion: 2 },
    { ...head, packages: { ...head.packages, '': { dependencies: { hono: '4.9.1' } } } },
    { ...head, packages: { ...head.packages, 'node_modules/hono': { version: '4.9.1' } } },
    { ...head, packages: { ...head.packages, api: { version: '0.1.0' } } },
    { ...head, packages: { '': {} } },
    base,
    null,
  ]) {
    assert.equal(classifyCompatibility({ ...input, rootLock: { ...rootLock, head: changed } }).kind,
      'root-lock-toolchain', JSON.stringify(changed));
  }
  for (const appDir of ['api', 'ui']) {
    const consumers = new Map([[dir, new Set([appDir])]]);
    assert.equal(classifyCompatibility({ ...input, rootLock: { ...rootLock, graph: { ...graph, consumers } } }).kind,
      'root-lock-toolchain', appDir);
    const link = { resolved: dir, link: true };
    const baseWithConsumer = { ...base, packages: { ...base.packages,
      'node_modules/@sentropic/remote': link, [appDir]: { dependencies: { '@sentropic/remote': '*' } } } };
    const headWithConsumer = { ...head, packages: { ...baseWithConsumer.packages, [dir]: head.packages[dir] } };
    assert.equal(classifyCompatibility({ ...input,
      rootLock: { ...rootLock, base: baseWithConsumer, head: headWithConsumer } }).kind, 'root-lock-toolchain', appDir);
  }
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

test('should give the Remote manifests, and only those, to the Remote validation', () => {
  const priv = { ...lib('remote', '0.1.0'), private: true };
  const packages = [{ slug: 'remote', scope: 'library', published: priv, candidate: priv }];
  for (const rest of ['base/migration-job.yaml', 'db/base/pgbackup-cronjob.yaml', 'db/base/bootstrap-roles.sql']) {
    const file = `packages/remote/deploy/k8s/${rest}`;
    assert.equal(classifyFileArea(file), 'package-support', file);
    assert.equal(isPackageSupportFile(file, 'remote'), true, file);
    assert.equal(classifyCompatibility({ files: [file], packages }).kind, 'internal-fix', file);
    for (const slug of ['pages', 'comments', 'unregistered-pkg']) {
      const other = file.replace('packages/remote/', `packages/${slug}/`);
      assert.equal(classifyFileArea(other), 'unknown', other);
      assert.equal(isPackageSupportFile(other), false, other);
      assert.equal(classifyCompatibility({ files: [file, other], packages }).kind, 'unknown', other);
    }
  }
  for (const file of ['packages/remote/deploy/other.yaml', 'packages/remote/deploy/k8s', 'packages/remote/deploy/k8s-extra/a.yaml',
    'packages/remote/k8s/a.yaml']) {
    assert.equal(classifyFileArea(file), 'unknown', file);
    assert.equal(classifyCompatibility({ files: [file], packages }).kind, 'unknown', file);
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
