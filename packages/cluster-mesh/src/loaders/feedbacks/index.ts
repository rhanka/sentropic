import '../../modules/topology-guard.js';
import type { ClusterMeshModules } from '../../modules/contracts.js';
/** Acquire the local feedbacks module only after registry preflight. */
export async function loadFeedbacks(modules: ClusterMeshModules): Promise<typeof import('../../feedbacks/index.js')> {
  return await modules.load('feedbacks') as typeof import('../../feedbacks/index.js');
}
