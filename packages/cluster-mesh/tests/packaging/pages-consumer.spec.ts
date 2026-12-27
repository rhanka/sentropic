import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { satisfiesRange } from '../../src/modules/semver.js';
import { enabled, fixtureDir, nodeJson, TSC_CASES, tsc, trainVersion } from './helpers.js';

// The candidate's @sentropic/contracts floor is a same-PR release: the packed tarballs are the
// only artifacts that can answer which contracts version an installed mesh resolves. This fixture
// installs both of them, alone, and qualifies the public /pages composition subpath end to end.
const FIXTURE = 'pages-consumer';
const MESH = '@sentropic/cluster-mesh';
const CONTRACTS = '@sentropic/contracts';
const MESH_VERSION = trainVersion('cluster-mesh');
const CONTRACTS_VERSION = trainVersion('contracts');

const packageDir = (name: string): string => join(fixtureDir(FIXTURE), 'node_modules', name);

interface Manifest {
  readonly version?: string;
  readonly exports?: Record<string, { readonly types?: string; readonly import?: string }>;
  readonly dependencies?: Record<string, string>;
}

const manifest = (name: string): Manifest => JSON.parse(readFileSync(join(packageDir(name), 'package.json'), 'utf8'));

// Typed against the packed declarations only: no workspace source path is reachable from the fixture.
const CONSUMER = `
import { createPagesNamespaceModule, type PagesNamespaceOptions, type PagesRouterInput } from '@sentropic/cluster-mesh/compose/pages';
import { CLUSTER_MESH_NAMESPACES, type VerifiedInvocationContextPort } from '@sentropic/contracts';

const options: PagesNamespaceOptions = {
  enabled: true,
  createRouter: (input: PagesRouterInput) => {
    const context: VerifiedInvocationContextPort = input.context;
    void [context, input.receipts];
    throw new Error('declarations only');
  },
};
export const module = createPagesNamespaceModule(options);
export const declaresPages: boolean = CLUSTER_MESH_NAMESPACES.includes('/pages');
`;

interface PagesProbe {
  readonly contracts: { readonly resolved: string; readonly version: string };
  readonly namespaces: readonly string[];
  readonly disabled: { readonly namespace: string; readonly enabled: boolean; readonly thrown: string | null };
  readonly enabled: {
    readonly namespace: string;
    readonly enabled: boolean;
    readonly router: { readonly mount: string; readonly contextInjected: boolean; readonly receiptsInjected: boolean };
  };
}

// Runs natively against the installed dist. `@sentropic/contracts` exports the `import`
// condition only, so the resolution is read through ESM: the probe sits beside the installed
// tree, and Node's nearest-node_modules rule then fixes the copy the mesh resolves.
const PROBE = `
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createPagesNamespaceModule } from '@sentropic/cluster-mesh/compose/pages';
import { CLUSTER_MESH_NAMESPACES } from '@sentropic/contracts';

const resolved = fileURLToPath(import.meta.resolve('@sentropic/contracts'));
const root = resolved.slice(0, resolved.indexOf('/@sentropic/contracts/') + '/@sentropic/contracts'.length);
const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: async () => undefined };
const disabled = createPagesNamespaceModule({
  enabled: false,
  createRouter: () => { throw new Error('disabled factory must not be invoked'); },
});
let thrown = null;
try { disabled.createRouter({ context, receipts }); } catch (error) { thrown = error.message; }
const enabledModule = createPagesNamespaceModule({
  enabled: true,
  createRouter: (input) => ({ mount: '/pages', contextInjected: input.context === context, receiptsInjected: input.receipts === receipts }),
});
console.log(JSON.stringify({
  contracts: { resolved: root, version: JSON.parse(readFileSync(root + '/package.json', 'utf8')).version },
  namespaces: CLUSTER_MESH_NAMESPACES,
  disabled: { namespace: disabled.namespace, enabled: disabled.enabled, thrown },
  enabled: {
    namespace: enabledModule.namespace,
    enabled: enabledModule.enabled,
    router: enabledModule.createRouter({ context, receipts }),
  },
}));
`;

describe.skipIf(!enabled)('packed candidate pages consumer', () => {
  it('should install the packed candidate and the same-PR contracts release', () => {
    expect(manifest(MESH).version).toBe(MESH_VERSION);
    expect(manifest(CONTRACTS).version).toBe(CONTRACTS_VERSION);
    // The candidate declares the floor this release satisfies: the floor is not a guess.
    expect(satisfiesRange(CONTRACTS_VERSION, manifest(MESH).dependencies?.[CONTRACTS])).toBe(true);
  });

  it('should resolve the packed contracts release from the installed mesh', () => {
    const probe = nodeJson<PagesProbe>(fixtureDir(FIXTURE), PROBE);
    expect(probe.contracts.version).toBe(CONTRACTS_VERSION);
    expect(probe.contracts.resolved).toBe(packageDir(CONTRACTS));
    // The mesh resolves this copy through its declared contracts dependency.
    expect(existsSync(join(packageDir(MESH), 'node_modules', '@sentropic', 'contracts'))).toBe(false);
    // The packed contracts bytes, not a registry predecessor: /pages and /feedbacks are the additive declarations.
    expect(probe.namespaces).toHaveLength(32);
    expect(probe.namespaces).toContain('/pages');
  });

  it('should ship the compose/pages subpath in the packed manifest', () => {
    const entry = manifest(MESH).exports?.['./compose/pages'];
    expect(entry).toEqual({ types: './dist/compose/pages.d.ts', import: './dist/compose/pages.js' });
    for (const file of ['dist/compose/pages.js', 'dist/compose/pages.d.ts']) {
      expect(existsSync(join(packageDir(MESH), file)), file).toBe(true);
    }
  });

  it.each(TSC_CASES)('should type-check the compose/pages subpath in the consumer (%o)', (options) => {
    const run = tsc(fixtureDir(FIXTURE), 'pages', CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('should prepare the /pages namespace from the runtime export', () => {
    const probe = nodeJson<PagesProbe>(fixtureDir(FIXTURE), PROBE);
    expect(probe.disabled).toEqual({ namespace: '/pages', enabled: false,
      thrown: 'Cluster Mesh namespace /pages is disabled' });
    expect(probe.enabled).toEqual({ namespace: '/pages', enabled: true,
      router: { mount: '/pages', contextInjected: true, receiptsInjected: true } });
  });

  it('should initialize the installed Pages MCP command with the resolved SDK', () => {
    const dir = fixtureDir(FIXTURE);
    const result = spawnSync(process.execPath, [join(dir, 'node_modules/.bin/cluster-mesh'), 'pages', 'mcp'], {
      cwd: dir,
      env: { HOME: dir },
      encoding: 'utf8',
      input: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'consumer', version: '1.0.0' } },
      }) + '\n',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'pages' }, capabilities: { tools: {} } },
    });
  });
});
