import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EXECUTION_MODULE_RANGE, PROVIDER_CATALOG, isGatedModuleId, isProviderModuleId,
} from '../src/modules/catalog.js';
import type { ClusterMeshModuleId } from '../src/modules/contracts.js';
import { isClusterMeshModuleUnavailableError } from '../src/modules/errors.js';
import { createModuleRegistry } from '../src/modules/registry.js';
import { PackageTree, evaluations, moduleSource } from './fixtures/package-tree.js';

let tree: PackageTree;
let anchorDir: string;

beforeEach(() => {
  tree = new PackageTree();
  anchorDir = tree.dir('app/node_modules/@sentropic/cluster-mesh/dist/modules');
  evaluations().length = 0;
});
afterEach(() => tree.cleanup());

const registry = (disabled: readonly ClusterMeshModuleId[] = []) =>
  createModuleRegistry({ disabled }, { anchorDir });

describe('execution module catalog', () => {
  it('registers the execution module entry and accepts a valid installation', async () => {
    expect(isProviderModuleId('execution')).toBe(true);
    expect(isGatedModuleId('execution')).toBe(false);
    expect(PROVIDER_CATALOG['execution']).toMatchObject({
      id: 'execution', owner: 'execution', packageName: '@sentropic/cluster-mesh',
      subpath: './execution', range: EXECUTION_MODULE_RANGE, meshCoherence: false, authPeers: [],
    });
    tree.install('app', {
      name: '@sentropic/cluster-mesh', version: '0.30.17',
      exports: { './execution': { source: moduleSource('execution-leaf', ['EXECUTION_VERSION']) } },
    });
    const modules = registry();
    expect(modules.isEnabled('execution')).toBe(true);
    expect(modules.catalog().find((entry) => entry.id === 'execution')).toMatchObject({
      id: 'execution', owner: 'execution', status: 'delivered',
      entry: '@sentropic/cluster-mesh/execution', requiredRange: EXECUTION_MODULE_RANGE,
    });
    expect((await modules.probe())['execution']).toEqual({
      availability: 'available', state: 'installed', packageName: '@sentropic/cluster-mesh', installedVersion: '0.30.17',
    });
    expect(evaluations()).toEqual([]);
    await expect(modules.load('execution')).resolves.toHaveProperty('EXECUTION_VERSION');
    expect(evaluations()).toEqual(['execution-leaf']);
    expect(modules.snapshot()['execution']).toMatchObject({ state: 'loaded', installedVersion: '0.30.17' });
  });

  it('refuses unknown or malformed execution modules with a typed error', async () => {
    const modules = registry();
    for (const unknown of ['execution/unknown', 'unknown-module'] as const) {
      expect(isProviderModuleId(unknown)).toBe(false);
      expect(modules.isEnabled(unknown as ClusterMeshModuleId)).toBe(false);
      const err = await modules.load(unknown as ClusterMeshModuleId).catch((caught: unknown) => caught);
      expect(isClusterMeshModuleUnavailableError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'cluster_mesh_module_unavailable', reason: 'source_unavailable', moduleId: unknown });
    }
    const loadRefusal = async (pkg: Parameters<PackageTree['install']>[1]) => {
      tree.install('app', pkg);
      return registry().load('execution').catch((caught: unknown) => caught);
    };
    const cases = [
      [{ name: '@sentropic/cluster-mesh', version: '0.30.17', exports: {} }, 'export_unavailable'],
      [{ name: '@sentropic/cluster-mesh', version: '0.30.16', exports: { './execution': { source: moduleSource('old', []) } } }, 'incompatible_version'],
      [{ name: '@sentropic/cluster-mesh', version: '0.30.17', exports: { './execution': { source: 'throw new Error("boom");' } } }, 'load_failed'],
    ] as const;
    for (const [pkg, reason] of cases) {
      const err = await loadRefusal(pkg);
      expect(isClusterMeshModuleUnavailableError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'cluster_mesh_module_unavailable', reason, moduleId: 'execution' });
    }
    expect(evaluations()).toEqual([]);
  });

  it('keeps existing delivered and gated modules unaffected', async () => {
    const modules = registry();
    expect(isProviderModuleId('workspace-store')).toBe(true);
    expect(isGatedModuleId('mcp/track')).toBe(true);
    expect(modules.catalog().find((e) => e.id === 'workspace-store')).toMatchObject({ status: 'delivered', entry: '@sentropic/cluster-mesh/workspace-store' });
    expect(modules.catalog().find((e) => e.id === 'mcp/track')).toMatchObject({ status: 'source_unavailable', namespace: '/mcp' });
    await expect(modules.load('mcp/track')).rejects.toMatchObject({ reason: 'source_unavailable', moduleId: 'mcp/track' });
  });
});
