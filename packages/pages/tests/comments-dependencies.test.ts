import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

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
  assert.equal(manifest.dependencies['@sentropic/cluster-mesh'], '0.45.0');
  assert.equal(manifest.dependencies['@sentropic/comments'], '0.4.0');
  assert.equal(manifest.dependencies.pg, '8.23.1');
  assert.equal(lock.packages['node_modules/@sentropic/cluster-mesh']?.version, '0.45.0');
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
