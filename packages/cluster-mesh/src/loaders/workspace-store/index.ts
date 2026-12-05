import '../../modules/topology-guard.js';
import type { ClusterMeshModules } from '../../modules/contracts.js';

/** Acquire the contract leaf through the lazy registry. */
export async function loadWorkspaceStore(modules: ClusterMeshModules): Promise<typeof import('../../workspace-store/index.js')> {
  return await modules.load('workspace-store') as typeof import('../../workspace-store/index.js');
}
