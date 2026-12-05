import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, runNode, tsc } from './helpers.js';

describe.skipIf(!enabled)('installed workspace store contract', () => {
  it('should leave the provider unevaluated until load and report a typed refusal', () => {
    const result = runNode(fixtureDir('bare'), `
      import assert from 'node:assert/strict';
      import { registerHooks } from 'node:module';
      registerHooks({ load(url, context, nextLoad) {
        if (url.endsWith('/dist/workspace-store/index.js')) throw new Error('workspace store evaluated');
        return nextLoad(url, context);
      } });
      const { createClusterMeshModules, isClusterMeshModuleUnavailableError } = await import('@sentropic/cluster-mesh');
      const modules = createClusterMeshModules();
      assert.equal((await modules.probe())['workspace-store']?.state, 'installed');
      const { loadWorkspaceStore } = await import('@sentropic/cluster-mesh/loaders/workspace-store');
      assert.equal(modules.snapshot()['workspace-store'].state, 'installed');
      const isRefusal = (reason) => (error) => isClusterMeshModuleUnavailableError(error)
        && error.moduleId === 'workspace-store' && error.reason === reason;
      const disabled = createClusterMeshModules({ disabled: ['workspace-store'] });
      await assert.rejects(loadWorkspaceStore(disabled), isRefusal('disabled'));
      await assert.rejects(loadWorkspaceStore(modules), isRefusal('load_failed'));`);
    expect(result.status, result.stderr).toBe(0);
  });

  it('should expose the same V1 leaf through the typed loader', () => {
    const result = runNode(fixtureDir('bare'), `
      import assert from 'node:assert/strict';
      import { createClusterMeshModules } from '@sentropic/cluster-mesh';
      import { loadWorkspaceStore } from '@sentropic/cluster-mesh/loaders/workspace-store';
      const leaf = await loadWorkspaceStore(createClusterMeshModules());
      assert.equal(leaf, await import('@sentropic/cluster-mesh/workspace-store'));
      assert.equal(leaf.WORKSPACE_STORE_VERSION, 1);`);
    expect(result.status, result.stderr).toBe(0);
  });

  it('should resolve the broker types from the installed archive', () => {
    const result = tsc(fixtureDir('bare'), 'workspace-store', `
      import { createClusterMeshModules } from '@sentropic/cluster-mesh';
      import { loadWorkspaceStore } from '@sentropic/cluster-mesh/loaders/workspace-store';
      import type { WorkspaceStorePortsV1, WorkspaceStoreReceiptV1 } from '@sentropic/cluster-mesh/workspace-store';
      declare const broker: WorkspaceStorePortsV1, receipt: WorkspaceStoreReceiptV1;
      const version: typeof receipt.version = (await loadWorkspaceStore(createClusterMeshModules())).WORKSPACE_STORE_VERSION;
      const result = await broker.gc(receipt.scope, 1024, true);
      if (result.ok) { const bytes: number = result.value.bytes; void bytes; }
      const transfer: WorkspaceStorePortsV1['transfer'] = broker.transfer;
      void transfer;
      void version;`, { module: 'NodeNext', skipLibCheck: false });
    expect(result.status, result.stdout || result.stderr).toBe(0);
  });
});
