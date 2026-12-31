import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { loadPgAssets } from '@sentropic/cluster-mesh/storage/postgres';

const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
const manifest = JSON.parse(read('../package.json')) as {
  dependencies: Record<string, string>;
  overrides?: Record<string, unknown>;
};
const lock = JSON.parse(read('../package-lock.json')) as {
  packages: Record<string, { version?: string; dev?: boolean; peerDependencies?: Record<string, string> }>;
};

const parse = (version: string): number[] => version.split('.').map(Number);
const atLeast = (version: string, floor: string): boolean => {
  const [a, b] = [parse(version), parse(floor)];
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return (a[i] ?? 0) > (b[i] ?? 0);
  return true;
};

test('comments runtime dependencies live in the single Pages package', () => {
  assert.equal(manifest.dependencies['@sentropic/cluster-mesh'], '0.57.0');
  assert.equal(manifest.dependencies['@sentropic/comments'], '0.4.0');
  assert.equal(manifest.dependencies.pg, '8.23.1');
  assert.equal(lock.packages['node_modules/@sentropic/cluster-mesh']?.version, '0.57.0');
  assert.equal(lock.packages['node_modules/@sentropic/comments']?.version, '0.4.0');
});

test('exactly one cluster-mesh copy is installed (two copies fail startup with duplicate_instance)', () => {
  const copies = Object.keys(lock.packages).filter((key) => key.endsWith('node_modules/@sentropic/cluster-mesh'));
  assert.deepEqual(copies, ['node_modules/@sentropic/cluster-mesh']);
  assert.equal(existsSync(new URL('../server/comments/package.json', import.meta.url)), false);
  assert.equal(existsSync(new URL('../server/comments/package-lock.json', import.meta.url)), false);
});

test('mcp-auth and jose satisfy the cluster-mesh module catalog (mcp-auth >=0.2.1 <0.3.0, jose ^5.10.0)', () => {
  const mcpAuth = lock.packages['node_modules/@sentropic/mcp-auth']?.version ?? '';
  assert.ok(atLeast(mcpAuth, '0.2.1') && mcpAuth.startsWith('0.2.'), mcpAuth);
  const jose = lock.packages['node_modules/jose']?.version ?? '';
  assert.ok(jose.startsWith('5.') && atLeast(jose, '5.10.0'), jose);
  assert.equal(manifest.dependencies.jose, jose);
  // The overrides pin the SDK's @hono/node-server major and align the SDK
  // version cluster-mesh peers on; nothing else is overridden.
  assert.deepEqual(manifest.overrides, {
    '@modelcontextprotocol/sdk': { '@hono/node-server': '2.1.13' },
    '@sentropic/cluster-mesh': {
      '@sentropic/design-system-svelte': '$@sentropic/design-system-svelte',
      '@modelcontextprotocol/sdk': '$@modelcontextprotocol/sdk',
      '@hono/node-server': '2.1.13',
    },
  });
});

test('exactly one @modelcontextprotocol/sdk copy, in the production tree at the pinned version', () => {
  const copies = Object.keys(lock.packages).filter((key) => key.endsWith('node_modules/@modelcontextprotocol/sdk'));
  assert.deepEqual(copies, ['node_modules/@modelcontextprotocol/sdk']);
  const sdk = lock.packages['node_modules/@modelcontextprotocol/sdk'];
  assert.equal(sdk?.version, '1.32.2');
  // mcp-platform (a production dependency of cluster-mesh) depends on the SDK,
  // so the SDK and its transitive deps must not be flagged dev-only in the lock.
  assert.equal(sdk?.dev, undefined);
  assert.equal(lock.packages['node_modules/@sentropic/mcp-platform']?.dev, undefined);
});

test('exactly one copy of hono and of @hono/node-server, at the direct pins', () => {
  for (const [name, version] of [['hono', '4.13.23'], ['@hono/node-server', '2.1.13']]) {
    const copies = Object.keys(lock.packages).filter((key) => key.endsWith(`node_modules/${name}`));
    assert.deepEqual(copies, [`node_modules/${name}`]);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version);
    assert.equal(manifest.dependencies[name], version);
  }
});

test('exactly the two intended jose copies exist: 5.10.0 at the root and 6.x nested under the SDK', () => {
  const copies = Object.keys(lock.packages).filter((key) => key.endsWith('node_modules/jose')).sort();
  assert.deepEqual(copies, [
    'node_modules/@modelcontextprotocol/sdk/node_modules/jose',
    'node_modules/jose',
  ]);
  assert.equal(lock.packages['node_modules/jose']?.version, '5.10.0');
  // The SDK declares jose ^6.1.3 as a direct dependency, so its copy nests
  // under the SDK; any additional copy (or a moved one) fails this test.
  const nested = lock.packages['node_modules/@modelcontextprotocol/sdk/node_modules/jose']?.version ?? '';
  assert.ok(nested.startsWith('6.'), nested);
  // Pages code and the sentropic verifiers all resolve the root jose 5 copy:
  // no sentropic package may declare a jose ^6 peer that would pull another copy.
  for (const name of ['@sentropic/oauth-verify', '@sentropic/artifacts', '@sentropic/mcp-auth', '@sentropic/cluster-mesh']) {
    const peer = (lock.packages[`node_modules/${name}`] as { peerDependencies?: Record<string, string> } | undefined)?.peerDependencies?.jose;
    assert.ok(peer === undefined || peer.startsWith('^5.'), `${name} jose peer: ${peer}`);
  }
});

test('the image installs the single package and no nested comments install', () => {
  const dockerfile = read('../Dockerfile');
  assert.match(dockerfile, /npm ci/);
  assert.doesNotMatch(dockerfile, /server\/comments\/package/);
  assert.doesNotMatch(dockerfile, /server\/comments\/node_modules/);
  assert.doesNotMatch(read('../../../Makefile'), /server\/comments\/package|cd server\/comments/);
});

// The ids and SHA-256 published in @sentropic/cluster-mesh 0.30.0, the version
// production has applied. The receipts of an existing database record them, so
// any change here is a migration, not a dependency bump.
const COMMENTS_SQL_0_30_0 = [
  ['cluster-mesh-pg/001-core@1', '40fa2bed5b4076860d505385f3e044bc60e74a2e1e1bfd524562cd911812c460'],
  ['cluster-mesh-pg/002-map@1', '03a9c68bfb1ace1eb3c067a04d2293129f80d4cb354f28a22298bf66354b1dfc'],
  ['cluster-mesh-pg/003-staged@1', '1d1c6bd83bb080ecde057181742554fddd2812f08d03ea16407bf3a77ba429d5'],
  ['cluster-mesh-pg/004-queries@1', '17a5c4a78e20efa1c9a21f0112b5cbf70b9f9acaf8d577f2e16efc6759e4b295'],
  ['cluster-mesh-pg/005-cleanup@1', 'f8fda33a8f9c167f53be412977418da063c1e14c0ed7f3d8a96a9feeba01fa5f'],
  ['cluster-mesh-pg/006-staged-coverage@1', '82b4f485399fd195eaf5178144e23f6d6b26dd36010d78b05816b8e96079d75f'],
  ['cluster-mesh-pg/007-consumed-counters@1', '545e6f9290cb7076717fc74c7f0d361d4f06241fbb23be702d6796b382b2c85f'],
  ['cluster-mesh-pg/008-instance-ownership@1', 'd6a45b8760eaf783da6561f9b40d3bfff80807e6381cd0df3ebfe36c830c6554'],
  ['cluster-mesh-pg/comments/001-projections@1', 'de0689eec0c3c172bc36e4a4a54b6b800fc9f291efcfecd121e9663f9d5cd60b'],
  ['cluster-mesh-pg/comments/002-transport@1', '140b56c54aae928937c0214959deec74c4b9acf7d73a9c082f6f17e1e2f91c8e'],
  ['cluster-mesh-pg/comments/003-exports@1', '3059a66a5f620eacb8f8f702fd68c9dcfd0aa13edfc8e9c0b7868b7455267ed2'],
  ['cluster-mesh-pg/comments/004-authority@1', '4bc12c4aeb4f988fa30a1a5ff28d75059ea1a648c4d6e569fb61fca39842636b'],
  ['cluster-mesh-pg/comments/005-lifecycle-evidence@1', 'cd53d617d2f2076456764d3224cee3549d4ee7f4e1c83743361f56682a06b87b'],
  ['cluster-mesh-pg/comments/006-review-evidence@1', 'a058e7aebee898368d8f385874425596949e73d008283418bdcf63c6f5c815dd'],
  ['cluster-mesh-pg/comments/007-by-thread@1', 'c67642ad31cf2235ccc0971ea1e134aa528695617a20656fa305fe5863491ac2'],
];

test('the installed cluster-mesh ships the comments SQL files of 0.30.0 unchanged', async () => {
  // loadPgAssets hashes each file and refuses one that differs from its checksum.
  const assets = await loadPgAssets({ comments: true });
  assert.deepEqual(assets.map(({ id, checksum }) => [id, checksum]), COMMENTS_SQL_0_30_0);
});
