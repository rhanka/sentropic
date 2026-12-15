import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClusterMeshModules } from '../src/index.js';
import type { ClusterMeshModuleId, ClusterMeshModules } from '../src/modules/contracts.js';
import { isClusterMeshModuleUnavailableError } from '../src/modules/errors.js';
import { createModuleRegistry } from '../src/modules/registry.js';
import { loadExecution } from '../src/loaders/execution/index.js';
import { PackageTree, evaluations, moduleSource } from './fixtures/package-tree.js';

let tree: PackageTree;
let anchorDir: string;
beforeEach(() => {
  tree = new PackageTree();
  anchorDir = tree.dir('app/node_modules/@sentropic/cluster-mesh/dist/modules');
  evaluations().length = 0;
});
afterEach(() => tree.cleanup());

const registry = (disabled: readonly ClusterMeshModuleId[] = []) => createModuleRegistry({ disabled }, { anchorDir });
const install = (exports: Record<string, { source: string }>, version = '0.30.17') =>
  tree.install('app', { name: '@sentropic/cluster-mesh', version, exports });

describe('execution module loader', () => {
  it('declares the ./loaders/execution subpath export in package.json', () => {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { exports?: Record<string, unknown> };
    expect(manifest.exports?.['./loaders/execution']).toEqual({ types: './dist/loaders/execution/index.d.ts', import: './dist/loaders/execution/index.js' });
  });

  it('resolves the execution module lazily once registered', async () => {
    install({ './execution': { source: moduleSource('execution-leaf', ['EXECUTION_VERSION']) } });
    const modules = registry();
    expect(modules.snapshot()['execution']).toEqual({ availability: 'gated', state: 'unprobed' });
    expect(evaluations()).toEqual([]);
    const leaf = await loadExecution(modules) as { EXECUTION_VERSION?: () => string };
    expect(evaluations()).toEqual(['execution-leaf']);
    expect(leaf.EXECUTION_VERSION?.()).toBe('execution-leaf:EXECUTION_VERSION');
    expect(modules.snapshot()['execution']).toMatchObject({ state: 'loaded', installedVersion: '0.30.17' });
    await expect(loadExecution(modules)).resolves.toBe(leaf);
    expect(evaluations()).toEqual(['execution-leaf']);
  });

  it('refuses a missing, disabled, broken, or unregistered leaf with a typed error', async () => {
    install({});
    const missing = await loadExecution(registry()).catch((e: unknown) => e);
    expect(isClusterMeshModuleUnavailableError(missing)).toBe(true);
    expect(missing).toMatchObject({ code: 'cluster_mesh_module_unavailable', reason: 'export_unavailable', moduleId: 'execution' });

    const realMissing = await loadExecution(createClusterMeshModules()).catch((e: unknown) => e);
    expect(isClusterMeshModuleUnavailableError(realMissing)).toBe(true);
    expect(realMissing).toMatchObject({ reason: 'export_unavailable', moduleId: 'execution' });

    install({ './execution': { source: 'throw new Error("boom");' } });
    await expect(loadExecution(registry(['execution']))).rejects.toMatchObject({ reason: 'disabled', moduleId: 'execution' });
    await expect(loadExecution(registry())).rejects.toMatchObject({ reason: 'load_failed', moduleId: 'execution' });
    expect(evaluations()).toEqual([]);

    const stub = (over: Partial<ClusterMeshModules>): ClusterMeshModules => ({
      load: async () => undefined, probe: async () => ({} as never), snapshot: () => ({} as never), isEnabled: () => true, catalog: () => [], ...over,
    });
    for (const [over, reason] of [[{ isEnabled: () => false }, 'source_unavailable'], [{ load: async () => null }, 'export_unavailable']] as const) {
      const err = await loadExecution(stub(over)).catch((e: unknown) => e);
      expect(isClusterMeshModuleUnavailableError(err)).toBe(true);
      expect(err).toMatchObject({ reason, moduleId: 'execution' });
    }
  });
});
