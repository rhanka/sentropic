import '../../modules/topology-guard.js';
import type { ClusterMeshModules } from '../../modules/contracts.js';
import { ClusterMeshModuleUnavailableError, isClusterMeshModuleUnavailableError } from '../../modules/errors.js';

export type ExecutionModule = Readonly<Record<string, unknown>>;

/** Acquire the execution leaf lazily; refuse missing, unregistered, or partial modules. */
export async function loadExecution(modules: ClusterMeshModules): Promise<ExecutionModule> {
  let loaded: unknown;
  try {
    loaded = await modules.load('execution');
  } catch (cause) {
    if (isClusterMeshModuleUnavailableError(cause)) throw cause;
    throw new ClusterMeshModuleUnavailableError({
      moduleId: 'execution', packageName: '@sentropic/cluster-mesh', cause,
      reason: modules.isEnabled('execution') ? 'load_failed' : 'source_unavailable',
    });
  }
  if (!modules.isEnabled('execution')) throw new ClusterMeshModuleUnavailableError({ moduleId: 'execution', reason: 'source_unavailable' });
  if (typeof loaded !== 'object' || loaded === null) {
    throw new ClusterMeshModuleUnavailableError({ moduleId: 'execution', reason: 'export_unavailable', packageName: '@sentropic/cluster-mesh' });
  }
  return loaded as ExecutionModule;
}
