import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { enabled, esbuild, fixtureDir, read, runNode, TSC_CASES, tsc } from './helpers.js';

const ROOT_CONSUMER = `
import { createClusterMeshModules, verifyClusterMeshTopology, type ClusterMeshModules, type ModuleCapabilityMap } from '@sentropic/cluster-mesh';
const modules: ClusterMeshModules = createClusterMeshModules();
const map: ModuleCapabilityMap = modules.snapshot();
export const values = [map, verifyClusterMeshTopology];
`;

const LEAF_CONSUMER = `
import { createLlmMesh, type RoutePolicy } from '@sentropic/cluster-mesh/llm-mesh';
import { createLlmMeshFacade } from '@sentropic/cluster-mesh/llm-mesh/facade';
import type { AccountPublic } from '@sentropic/cluster-mesh/llm-mesh/enrollment';
import { createGatewayRouter, type CallerAuthPort } from '@sentropic/cluster-mesh/gateway';
import { ServiceAuthVerifyToken } from '@sentropic/cluster-mesh/gateway/auth';
import { loadLlmMesh } from '@sentropic/cluster-mesh/loaders/llm-mesh';
type IsAny<T> = 0 extends 1 & T ? true : false;
type NotAny<T> = IsAny<T> extends true ? never : T;
export const checks: [NotAny<typeof createLlmMesh>, NotAny<typeof createLlmMeshFacade>, NotAny<typeof createGatewayRouter>,
  NotAny<typeof ServiceAuthVerifyToken>, NotAny<typeof loadLlmMesh>] =
  [createLlmMesh, createLlmMeshFacade, createGatewayRouter, ServiceAuthVerifyToken, loadLlmMesh];
export type Types = [NotAny<RoutePolicy>, NotAny<AccountPublic>, NotAny<CallerAuthPort>];
`;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
}

const packageDir = (fixture: string) => join(fixtureDir(fixture), 'node_modules/@sentropic/cluster-mesh');

describe.skipIf(!enabled)('packed declarations and bundlers', () => {
  it.each(TSC_CASES)('should compile a root-only consumer without peers (%o)', (options) => {
    const run = tsc(fixtureDir('bare'), 'root', ROOT_CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it.each(TSC_CASES)('should reject absent-peer leaf imports in the consumer (%o)', (options) => {
    const run = tsc(fixtureDir('bare'), 'leaf-absent', LEAF_CONSUMER, options);
    expect(run.status).not.toBe(0);
    if (options.skipLibCheck) expect(run.stdout).toMatch(/TS2305: Module '"@sentropic\/cluster-mesh\/llm-mesh"' has no exported member 'createLlmMesh'/u);
    else expect(run.stdout).toMatch(/TS2307: Cannot find module '@sentropic\/llm-mesh'/u);
  });

  it.each(TSC_CASES)('should compile selected leaves and typed loaders without any (%o)', (options) => {
    const run = tsc(fixtureDir('selected'), 'leaf', LEAF_CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('should emit provider leaves as the guard import plus export-star only', () => {
    const leaves = files(join(packageDir('bare'), 'dist/integrations'));
    // 12 re-export leaves, including local comments and the three decision leaves, plus the mcp/artifacts builtin-factory leaf
    // (asserted separately below: it carries mesh code, so it is no export-star), plus the five mcp/memory
    // builtin leaves (asserted in the memory leaf test below: factories and manifests carry mesh code).
    expect(leaves.filter((file) => file.endsWith('.d.ts'))).toHaveLength(18);
    for (const file of leaves.filter((path) => /\.(d\.ts|js)$/u.test(path))) {
      if (file.includes('integrations/mcp/artifacts.')) continue;
      if (file.includes('integrations/mcp/memory')) continue;
      const lines = read(file).split('\n').map((line) => line.trim())
        .filter((line) => line && !line.startsWith('//') && !line.startsWith('/*'));
      const exports = lines.filter((line) => line.startsWith('export'));
      expect(exports, file).toHaveLength(1);
      if (file.includes('/comments/')) expect(exports[0], file).toMatch(/^export \* from ['"]\.\.\/\.\.\/comments\/index\.js['"];$/u);
      else expect(exports[0], file).toMatch(/^export \* from "(@sentropic\/llm-(mesh|gateway)[^"]*)";$|^export \* from '(@sentropic\/llm-(mesh|gateway)[^']*)';$/u);
    }
  });

  it('should keep the artifacts builtin leaf free of embedded provider code', () => {
    // The mcp/artifacts leaf carries mesh code (the sentropic.artifacts builtin
    // factory), so it is not an export-star leaf — but like every leaf it must
    // not embed provider code: artifacts remains an external optional peer;
    // the runtime also uses the declared platform dependency for its digest.
    for (const leaf of ['dist/integrations/mcp/artifacts.js', 'dist/integrations/mcp/artifacts.d.ts']) {
      const source = read(join(packageDir('bare'), leaf));
      const externals = [...source.matchAll(/from\s+["'](@sentropic\/[^"']+)["']/gu)].map((match) => match[1]);
      const expected = leaf.endsWith('.js')
        ? ['@sentropic/artifacts/mcp', '@sentropic/mcp-platform/tool-configuration']
        : ['@sentropic/artifacts/mcp'];
      expect([...new Set(externals)].sort(), leaf).toEqual(expected.sort());
    }
    expect(read(join(packageDir('bare'), 'dist/integrations/mcp/artifacts.js'))).toMatch(/export function createArtifactsBuiltin/u);
  });

  it('should keep the memory builtin leaves free of embedded provider code', () => {
    // The mcp/memory leaves carry mesh code (the sentropic.engram.memory builtin
    // factory, composer, transport, wire manifest and definition), so they are not
    // export-star leaves — but like every leaf they must not embed provider code:
    // engram remains an external optional peer acquired through the qualified loader.
    const stems = ['memory', 'memory-compose', 'memory-definition', 'memory-manifest', 'memory-transport'];
    for (const stem of stems) {
      for (const leaf of [`dist/integrations/mcp/${stem}.js`, `dist/integrations/mcp/${stem}.d.ts`]) {
        const source = read(join(packageDir('bare'), leaf));
        expect(source, `${leaf} inlines provider code`).not.toContain('node_modules/@sentropic/engram/');
      }
    }
    const externalsOf = (stem: string): string[] => {
      const source = read(join(packageDir('bare'), `dist/integrations/mcp/${stem}.js`));
      return [...new Set([...source.matchAll(/from\s+["'](@sentropic\/[^"']+)["']/gu)].map((match) => match[1]))].sort();
    };
    expect(externalsOf('memory'), 'memory leaf externals').toEqual(['@sentropic/mcp-platform/memory']);
    expect(externalsOf('memory-transport'), 'memory-transport leaf externals').toEqual(['@sentropic/mcp-platform/memory']);
    expect(externalsOf('memory-compose'), 'memory-compose leaf externals').toEqual(
      ['@sentropic/mcp-platform/memory', '@sentropic/mcp-platform/tool-configuration']);
    expect(externalsOf('memory-manifest'), 'memory-manifest leaf is pure').toEqual([]);
    expect(read(join(packageDir('bare'), 'dist/integrations/mcp/memory.js')), 'memory leaf exports')
      .toMatch(/export (function createEngramMemoryBuiltin|\{[^}]*createEngramMemoryWireManifest[^}]*\})/u);
    expect(read(join(packageDir('bare'), 'dist/integrations/mcp/memory-manifest.js')), 'wire manifest export')
      .toMatch(/export function createEngramMemoryWireManifest/u);
  });

  it('should graduate the /memory module into the packed provider catalogue (6A-S1c)', () => {
    // The R12 /memory access port ships as the ./memory leaf of this package:
    // the packed catalogue lists `memory` as a delivered provider with the
    // /memory namespace (no longer a gated source_unavailable owner), and the
    // packed leaves exist without embedding any optional peer.
    const dir = fixtureDir('bare');
    const run = runNode(dir, [
      "import { isProviderModuleId, isGatedModuleId, MODULE_CATALOG_INFO, PROVIDER_CATALOG } from './node_modules/@sentropic/cluster-mesh/dist/modules/catalog.js';",
      "const entry = MODULE_CATALOG_INFO.find((item) => item.id === 'memory') ?? null;",
      "console.log(JSON.stringify({ provider: isProviderModuleId('memory'), gated: isGatedModuleId('memory'), entry, descriptor: PROVIDER_CATALOG['memory'] ?? null }));",
    ].join('\n'));
    expect(run.stderr, run.stderr).toBe('');
    expect(run.status).toBe(0);
    const report = JSON.parse(run.stdout.trim().split('\n').pop()!) as {
      readonly provider: boolean;
      readonly gated: boolean;
      readonly entry: Record<string, unknown> | null;
      readonly descriptor: Record<string, unknown> | null;
    };
    expect(report.provider).toBe(true);
    expect(report.gated).toBe(false);
    expect(report.entry).toMatchObject({ status: 'delivered', entry: '@sentropic/cluster-mesh/memory', namespace: '/memory' });
    expect(report.descriptor).toMatchObject({
      subpath: './memory',
      namespace: '/memory',
      requiredMembers: ['createMemoryAccessPort', 'guardTrackControlledWrite'],
    });
    const pkg = packageDir('bare');
    const accessPort = read(join(pkg, 'dist/memory/access-port.js'));
    expect(accessPort).toMatch(/export const createMemoryAccessPort/u);
    const externals = [...accessPort.matchAll(/from\s+["']([^"']+)["']/gu)].map((match) => match[1]);
    expect(externals.filter((specifier) => specifier.startsWith('@sentropic/')), 'memory leaves embed no peer').toEqual([]);
    expect(read(join(pkg, 'dist/memory/track-guard.js'))).toMatch(/export const guardTrackControlledWrite/u);
    expect(read(join(pkg, 'dist/compose/memory.js'))).toMatch(/export const createMemoryNamespaceModule/u);
    // compose/disabled admits the intentionally disabled /memory preparation.
    expect(read(join(pkg, 'dist/compose/disabled.d.ts'))).toMatch(/'\/memory'/u);
  });

  it('should resolve and execute the packed /memory subpaths with mounted namespace routing (6A-S1c)', () => {
    // Regexes on emitted bytes do not prove resolvability: import the public
    // subpaths through the packed package exports, execute the access port and
    // the namespace module against the packed storage kernel, and route real
    // requests through the normative /memory/v1/* mount — including the
    // fail-closed rules: fresh ports degrade until a proven probe+drain, the
    // compose refuses without the kernel outbox capability, and the public
    // router executes no write without a verified mandate.
    const dir = fixtureDir('selected');
    const run = runNode(dir, [
      "import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';",
      "import { mkdtempSync, rmSync } from 'node:fs';",
      "import { tmpdir } from 'node:os';",
      "import { join } from 'node:path';",
      "import { createMemoryAccessPort, guardTrackControlledWrite, MEMORY_ACCESS_NAMESPACE } from '@sentropic/cluster-mesh/memory';",
      "import { createMemoryNamespaceModule } from '@sentropic/cluster-mesh/compose/memory';",
      "import { createSqliteKernel } from '@sentropic/cluster-mesh/storage/sqlite';",
      "import { Hono } from 'hono';",
      "const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');",
      "const dbDir = mkdtempSync(join(tmpdir(), 'cm-pkg-memory-'));",
      "try {",
      "  const kernel = createSqliteKernel({ path: join(dbDir, 'engram.db'), moduleId: 'engram-memory' });",
      "  const grant = {",
      "    token: 'token-pkg-1', moduleId: 'engram-memory',",
      "    scope: { tenantId: 'tenant-x', workspaceId: 'workspace-x' },",
      "    principalId: 'user-x', operations: ['read', 'write', 'maintain'],",
      "    issuer: 'pkg-test', authorityRevision: '1', policyRevision: '1', moduleAuthority: null,",
      "    lifetime: { kind: 'invocation', invocationId: 'inv-pkg-1' },",
      "  };",
      "  const outbox = kernel.bindNew(grant).capability('scope-outbox-v1');",
      "  const seed = createHash('sha256').update('sentropic pkg mandate seed', 'utf8').digest();",
      "  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });",
      "  const publicKeyPem = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });",
      "  const trustRoot = {",
      "    trustDomain: 'example.test',",
      "    keys: async (spiffeId) => spiffeId === 'spiffe://example.test/pkg.principal'",
      "      ? [{ kid: 'k1', publicKeyPem, status: 'active', revocationEpoch: 0 }]",
      "      : [],",
      "    authority: async () => undefined,",
      "  };",
      "  const sealed = new Map();",
      // B4/A3: recovery proves the drain lease by re-reading it, so the store
      // keeps the aggregate rows it commits — a store that forgets every update
      // can never leave degraded mode.
      "  const aggregates = new Map();",
      "  const store = {",
      "    commitAtomic: async (input) => {",
      "      for (const update of input.updates ?? []) aggregates.set(update.key, { version: update.version, value: update.value });",
      "      return { commitId: `c-${input.idempotencyKey}`, journalCursor: 'cursor', units: [] };",
      "    },",
      "    readRecord: async () => null,",
      "    readAggregate: async (key) => aggregates.get(key) ?? null,",
      "    readOutboxUnits: async () => [],",
      "  };",
      "  const port = createMemoryAccessPort({",
      "    mode: 'embedded-local', outbox, store,",
      "    sessionDb: {",
      "      writeEntry: async (entry) => { sealed.set(`${entry.sessionId}/${entry.entryId}`, entry); },",
      "      readEntry: async (sessionId, entryId) => sealed.get(`${sessionId}/${entryId}`) ?? null,",
      "    },",
      "    remote: { probe: async () => {} },",
      "    trustRoot,",
      "    storeId: 'store-x', fenceId: 'fence-x', tenantId: 'tenant-x', workspaceId: 'workspace-x',",
      "    clock: () => '2026-11-14T20:00:00.000Z',",
      "    audit: () => {}, drainUnit: async () => {}, isEnrolled: async () => true,",
      "  });",
      "  const fresh = port.status();",
      "  const status = await port.refreshHealth();",
      "  let composeRefused = false;",
      "  try { createMemoryNamespaceModule({ enabled: true, port }); } catch { composeRefused = true; }",
      "  const mod = createMemoryNamespaceModule({ enabled: true, port, outbox });",
      "  const app = new Hono().route('/memory', mod.createRouter({ context: {}, receipts: {} }));",
      "  const res = await app.request('/memory/v1/health');",
      "  const body = await res.json();",
      "  const transcript = 'pkg turn body';",
      "  const ingest = {",
      "    citation: { sessionId: 's1', entryId: 'e1', ordinal: 1, contentDigest: `sha256:${sha256(transcript)}` },",
      "    metamodelClass: 'turn_text',",
      "    payloadDigestSha256: `sha256:${sha256('payload')}`,",
      "    idempotencyKey: 'pkg-ing-1',",
      "    transcriptUtf8: transcript,",
      "  };",
      "  const refused = await app.request('/memory/v1/session-front/ingest', {",
      "    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ingest),",
      "  });",
      // The mandate carrier is signed over the RFC 8785 JCS bytes of the
      // envelope view; for this ASCII-only literal, sorted-key JSON.stringify
      // is the JCS bytes.
      "  const actor = { instance: 'pkg:principal', role: 'PRINCIPAL', scope: 'workspace-x' };",
      "  const mandate = { expiresAt: '2099-01-01T00:00:00.000Z', id: 'mandate:pkg-1', instance: 'pkg:worker', kind: 'MANDATE', rights: ['memory:read', 'memory:capture'], role: 'AGENTS', scope: 'workspace-x' };",
      "  const view = { actor, artifactKind: 'MANDATE', body: mandate, createdAt: '2026-12-01T00:00:00.000Z', id: 'envelope:pkg-1', protocol: 'sentropic.h2a', type: 'event', version: '0.1' };",
      "  const bytes = JSON.stringify(view);",
      "  const value = sign(null, Buffer.from(bytes, 'utf8'), privateKey).toString('base64');",
      "  const wireEnvelope = { actor, artifactKind: 'MANDATE', body: mandate, createdAt: '2026-12-01T00:00:00.000Z', id: 'envelope:pkg-1', protocol: 'sentropic.h2a', signatures: [{ alg: 'ed25519', by: 'pkg:principal', value }], type: 'event', version: '0.1' };",
      "  const carrier = { envelopeDigest: `sha256:${sha256(bytes)}`, wireEnvelope };",
      "  const authorized = await app.request('/memory/v1/session-front/ingest', {",
      "    method: 'POST',",
      "    headers: { 'content-type': 'application/json', 'x-sentropic-h2a-mandate': Buffer.from(JSON.stringify(carrier), 'utf8').toString('base64url') },",
      "    body: JSON.stringify(ingest),",
      "  });",
      "  const authorizedBody = await authorized.json();",
      "  console.log(JSON.stringify({",
      "    namespace: MEMORY_ACCESS_NAMESPACE,",
      "    freshState: fresh.state, freshBanner: fresh.userVisibleBanner !== null,",
      "    state: status.state, banner: status.userVisibleBanner,",
      "    fence: status.localFenceId, pending: status.pendingOutboxUnits,",
      "    route: res.status, routeState: body.state, routeBanner: body.userVisibleBanner,",
      "    guard: typeof guardTrackControlledWrite, moduleNamespace: mod.namespace, enabled: mod.enabled,",
      "    composeRefused, refused: refused.status, authorized: authorized.status, authorizedOk: authorizedBody.ok,",
      "  }));",
      "  kernel.close();",
      "} finally {",
      "  rmSync(dbDir, { recursive: true, force: true });",
      "}",
    ].join('\n'));
    expect(run.stderr, run.stderr).toBe('');
    expect(run.status, run.stderr).toBe(0);
    const report = JSON.parse(run.stdout.trim().split('\n').pop()!) as Record<string, unknown>;
    expect(report).toMatchObject({
      namespace: '/memory',
      freshState: 'degraded', freshBanner: true,
      state: 'healthy', banner: null, fence: 'fence-x', pending: 0,
      route: 200, routeState: 'healthy', routeBanner: null,
      guard: 'function', moduleNamespace: '/memory', enabled: true,
      composeRefused: true, refused: 401, authorized: 200, authorizedOk: true,
    });
    // Spawns a real node process that imports the packed dist, opens a fenced
    // SQLite kernel and verifies a signed mandate: the 5 s default is too tight
    // for a loaded qualification runner, so the case carries its own bound.
  }, 60_000);

  it('should keep the emitted root declaration graph free of optional peers', () => {
    const peer = /["'](@sentropic\/(comments|llm-mesh|llm-gateway|mcp-auth|auth-hono|oauth-verify)|jose)(\/[^"']*)?["']/u;
    const seen = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      expect(peer.test(source.replace(/\/\*\*[\s\S]*?\*\//gu, '')), file).toBe(false);
      for (const match of source.matchAll(/from\s+["'](\.[^"']+)["']/gu)) {
        visit(resolve(dirname(file), match[1]!.replace(/\.js$/u, '.d.ts')));
      }
    };
    visit(join(packageDir('bare'), 'dist/index.d.ts'));
    expect(seen.size).toBeGreaterThan(10);
  });

  it('should keep externalized cluster-mesh imports in an esbuild bundle and run it natively', () => {
    const dir = fixtureDir('selected');
    const entry = join(dir, "bundle-entry.mjs");
    writeFileSync(entry, [
        "import { createLlmMesh } from '@sentropic/cluster-mesh/llm-mesh';",
        "import { verifyClusterMeshTopology } from '@sentropic/cluster-mesh';",
        "verifyClusterMeshTopology({ require: ['llm-mesh', 'gateway'] });",
        "console.log(typeof createLlmMesh);",
    ].join("\n"));
    const build = esbuild(dir, entry, join(dir, 'bundle.mjs'), ['@sentropic/cluster-mesh', '@sentropic/cluster-mesh/*']);
    expect(build.status, build.stderr).toBe(0);
    const output = read(join(dir, 'bundle.mjs'));
    expect(output).toMatch(/from "@sentropic\/cluster-mesh\/llm-mesh"/u);
    expect(output).toMatch(/from "@sentropic\/cluster-mesh"/u);
    const run = runNode(dir, output, 'bundle-run.mjs');
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe('function');
  });

  it('should bundle the root like the API build without embedding provider, auth or jose code', () => {
    // Same bundling flags as api/package.json `build`; every peer is installed, so any
    // literal provider edge in the root graph would be followed and inlined.
    const dir = fixtureDir('latest');
    const entry = join(dir, 'api-like-entry.mjs');
    writeFileSync(entry, [
      "import { createClusterMeshModules, createClusterMeshPlugin } from '@sentropic/cluster-mesh';",
      'const modules = createClusterMeshModules();',
      "const mesh = await modules.load('llm-mesh');",
      'console.log(typeof createClusterMeshPlugin, typeof mesh.createLlmMesh);',
    ].join('\n'));
    const build = esbuild(dir, entry, join(dir, 'api-like.mjs'), [], ['--target=node20', '--sourcemap']);
    expect(build.status, build.stderr).toBe(0);
    const output = read(join(dir, 'api-like.mjs'));
    expect(output).toContain('node_modules/@sentropic/cluster-mesh/dist/modules/registry.js');
    for (const peer of ['@sentropic/llm-mesh', '@sentropic/llm-gateway', '@sentropic/mcp-auth', '@sentropic/oauth-verify',
      '@sentropic/auth-hono', 'jose']) {
      expect(output, peer).not.toContain(`node_modules/${peer}/`);
    }
    const run = runNode(dir, output, 'api-like-run.mjs');
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toBe('function function');
  });
});
