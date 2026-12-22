import '../modules/topology-guard.js';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import { loadFeedbacks } from '../loaders/feedbacks/index.js';
import type { FeedbacksRouterOptions } from '../feedbacks/index.js';

export interface FeedbacksNamespaceOptions {
  readonly enabled: boolean;
  readonly router: FeedbacksRouterOptions;
}

/** Preflight the local feedbacks module before the host listens, then hand its router to the namespace. */
export async function createFeedbacksNamespaceModule(
  modules: ClusterMeshModules,
  options: FeedbacksNamespaceOptions,
): Promise<ClusterMeshHonoNamespaceModule> {
  if (!options.enabled) {
    return {
      namespace: '/feedbacks',
      enabled: false,
      createRouter: () => {
        throw new Error('Cluster Mesh namespace /feedbacks is disabled');
      },
    };
  }
  const feedbacks = await loadFeedbacks(modules);
  return {
    namespace: '/feedbacks',
    enabled: true,
    createRouter: () => feedbacks.createFeedbacksRouter(options.router),
  };
}
