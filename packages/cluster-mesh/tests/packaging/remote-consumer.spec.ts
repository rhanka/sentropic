import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { satisfiesRange } from '../../src/modules/semver.js';
import { enabled, fixtureDir, nodeJson, runNode, TSC_CASES, tsc, trainVersion } from './helpers.js';

// The candidate's @sentropic/contracts floor is a same-PR release: the packed tarballs are the
// only artifacts that can answer which contracts version an installed mesh resolves. This fixture
// installs both of them, alone, and qualifies the public remote composition and the shared
// mount/upgrade seam end to end, without any feature package.
const FIXTURE = 'remote-consumer';
const MESH = '@sentropic/cluster-mesh';
const CONTRACTS = '@sentropic/contracts';
const SUBPATHS = ['compose/remote', 'hono/mounts', 'hono/upgrade-bridge'] as const;

const packageDir = (name: string): string => join(fixtureDir(FIXTURE), 'node_modules', name);

interface Manifest {
  readonly version?: string;
  readonly exports?: Record<string, { readonly types?: string; readonly import?: string }>;
  readonly dependencies?: Record<string, string>;
}

const manifest = (name: string): Manifest => JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8'));

// Typed against the packed declarations only: no workspace source path is reachable from the fixture.
const CONSUMER = `
import { createClusterMeshUpgradeBridge as fromRoot, type ClusterMeshUpgradeSocket } from '@sentropic/cluster-mesh';
import { createRemoteNamespaceModule, type RemoteNamespaceOptions } from '@sentropic/cluster-mesh/compose/remote';
import { resolveNamespaceMount, type ClusterMeshMountMap } from '@sentropic/cluster-mesh/hono/mounts';
import { createClusterMeshUpgradeBridge, type ClusterMeshUpgradeBridgeOptions } from '@sentropic/cluster-mesh/hono/upgrade-bridge';
import type { ClusterMeshNamespaceUpgrade } from '@sentropic/contracts';

const upgrade: ClusterMeshNamespaceUpgrade<ClusterMeshUpgradeSocket> = {
  paths: ['/ws/v1'],
  handle: (request, { socket }) => { void [request.route, request.path]; socket.destroy(); },
};
const options: RemoteNamespaceOptions = {
  enabled: true,
  createRouter: () => { throw new Error('declarations only'); },
  createUpgrade: ({ generationId }) => (generationId === undefined ? undefined : upgrade),
};
const mounts: ClusterMeshMountMap = { '/apps': '/' };
export const prefix: string = resolveNamespaceMount(mounts, '/apps');
export const bridge = (ports: Pick<ClusterMeshUpgradeBridgeOptions, 'context' | 'receipts'>) =>
  createClusterMeshUpgradeBridge({ ...ports, namespaces: [createRemoteNamespaceModule(options)], mounts });
export const same: typeof fromRoot = createClusterMeshUpgradeBridge;
`;

interface RemoteProbe {
  readonly contracts: { readonly resolved: string; readonly version: string };
  readonly disabled: { readonly paths: readonly string[]; readonly status: number; readonly factories: number };
  readonly enabled: {
    readonly paths: readonly string[];
    readonly status: number;
    readonly prefixedStatus: number;
    readonly generations: readonly string[];
    readonly routed: readonly string[];
    readonly refused: string;
    readonly draining: string;
  };
}

// Runs natively against the installed dist. `@sentropic/contracts` exports the `import`
// condition only, so the resolution is read through ESM: the probe sits beside the installed
// tree, and Node's nearest-node_modules rule then fixes the copy the mesh resolves.
const PROBE = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createRemoteNamespaceModule } from '@sentropic/cluster-mesh/compose/remote';
import { createClusterMeshUpgradeBridge } from '@sentropic/cluster-mesh/hono/upgrade-bridge';

const resolved = fileURLToPath(import.meta.resolve('@sentropic/contracts'));
const root = resolved.slice(0, resolved.indexOf('/@sentropic/contracts/') + '/@sentropic/contracts'.length);
const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: async () => undefined };
const runtime = createClusterMeshRuntime({
  generationId: 'packed-remote-1', config: { capacity: { poolSize: 1 } }, context,
  registration: { async authorize() { return { ok: false, reason: 'missing_registration' }; } }, receipts,
});
const mounts = { '/apps': '/' };
const socket = () => {
  const written = [];
  const self = { destroyed: false, on() { return self; }, end(chunk) { written.push(String(chunk)); return self; }, destroy() { self.destroyed = true; return self; } };
  return { self, written };
};
const dial = (bridge, url) => {
  const peer = socket();
  bridge.handle({ method: 'GET', url, headers: { upgrade: 'websocket' } }, peer.self, Buffer.alloc(0));
  return peer.written.join('').split('\\r\\n')[0];
};
const generations = [];
const routed = [];
let disabledFactories = 0;
const enabledModule = createRemoteNamespaceModule({
  enabled: true,
  createRouter: ({ generationId }) => { generations.push(generationId); return new Hono().get('/healthz', (c) => c.text('ok')); },
  createUpgrade: ({ generationId }) => {
    generations.push(generationId);
    return { paths: ['/ws/v1', '/trunk/v1'], handle: (request) => { routed.push(request.route + ' ' + request.path); } };
  },
});
const disabledModule = createRemoteNamespaceModule({
  enabled: false,
  createRouter: () => { disabledFactories += 1; return new Hono(); },
  createUpgrade: () => { disabledFactories += 1; return { paths: ['/ws/v1'], handle: () => undefined }; },
});
const plugin = (module) => createClusterMeshPlugin({ runtime, namespaces: [module], mounts });
const bridge = (module, extra = {}) => createClusterMeshUpgradeBridge({
  namespaces: [module], mounts, context, receipts, generationId: runtime.generation.generationId, ...extra,
});
const enabledPlugin = plugin(enabledModule);
const enabledBridge = bridge(enabledModule);
dial(enabledBridge, '/ws/v1?previousConnectionId=c-1');
dial(enabledBridge, '/trunk/v1');
const observedGenerations = [...generations];
console.log(JSON.stringify({
  contracts: { resolved: root, version: JSON.parse(readFileSync(root + '/package.json', 'utf8')).version },
  disabled: {
    status: (await plugin(disabledModule).request('/healthz')).status,
    paths: bridge(disabledModule).paths,
    factories: disabledFactories,
  },
  enabled: {
    paths: enabledBridge.paths,
    status: (await enabledPlugin.request('/healthz')).status,
    prefixedStatus: (await enabledPlugin.request('/apps/healthz')).status,
    generations: observedGenerations,
    routed,
    refused: dial(enabledBridge, '/nope'),
    draining: dial(bridge(enabledModule, { accept: () => false }), '/ws/v1'),
  },
}));
`;

describe.skipIf(!enabled)('packed candidate remote consumer', () => {
  it('should round-trip the shared trunk vectors, approvals and receipts from the installed archive', () => {
    expect(manifest(MESH).exports?.['./trunk']).toEqual({ types: './dist/trunk/index.d.ts', import: './dist/trunk/index.js' });
    const source = readFileSync(new URL('../remote/sx-packed.mjs', import.meta.url), 'utf8');
    const probe = runNode(fixtureDir(FIXTURE), source);
    expect(probe.status, probe.stdout + probe.stderr).toBe(0);
  });

  it('should install the packed candidate and the same-PR contracts release', () => {
    expect(manifest(MESH).version).toBe(trainVersion('cluster-mesh'));
    expect(manifest(CONTRACTS).version).toBe(trainVersion('contracts'));
    // The candidate declares the floor this release satisfies: the floor is not a guess.
    expect(satisfiesRange(trainVersion('contracts'), manifest(MESH).dependencies?.[CONTRACTS])).toBe(true);
    // Nothing nests a second copy under the mesh, so its contracts edge resolves this one.
    expect(existsSync(join(packageDir(MESH), 'node_modules', '@sentropic', 'contracts'))).toBe(false);
  });

  it.each(SUBPATHS)('should ship the %s subpath in the packed manifest', (subpath) => {
    expect(manifest(MESH).exports?.[`./${subpath}`])
      .toEqual({ types: `./dist/${subpath}.d.ts`, import: `./dist/${subpath}.js` });
    for (const file of [`dist/${subpath}.js`, `dist/${subpath}.d.ts`]) {
      expect(existsSync(join(packageDir(MESH), file)), file).toBe(true);
    }
  });

  it.each(TSC_CASES)('should type-check the remote composition and upgrade seam in the consumer (%o)', (options) => {
    const run = tsc(fixtureDir(FIXTURE), 'remote', CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('should mount, route, refuse and drain from the runtime exports', () => {
    const probe = nodeJson<RemoteProbe>(fixtureDir(FIXTURE), PROBE);
    expect(probe.contracts).toEqual({ resolved: packageDir(CONTRACTS), version: trainVersion('contracts') });
    expect(probe.disabled).toEqual({ status: 404, paths: [], factories: 0 });
    expect(probe.enabled).toEqual({
      paths: ['/trunk/v1', '/ws/v1'],
      status: 200,
      prefixedStatus: 404,
      generations: ['packed-remote-1', 'packed-remote-1'],
      routed: ['/ws/v1 /ws/v1', '/trunk/v1 /trunk/v1'],
      refused: 'HTTP/1.1 404 Not Found',
      draining: 'HTTP/1.1 503 Service Unavailable',
    });
  });
});
