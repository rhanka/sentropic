import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { createPagesMeshRouterFromHandler, type PagesRequestHandler } from './mesh.ts';

export interface PagesFeatureOptions {
  readonly enabled: boolean;
  // Builds the native Pages handler on first plugin routing only. Disabled
  // preparation and disabled routing never invoke it (design section 3.1).
  readonly createHandler: () => PagesRequestHandler;
}

// Registers Pages under the internal /pages namespace. The dedicated Pages
// deployment mounts the feature at /, preserving public URLs. The mesh
// invocation context and receipts are reserved for the post-cutover emitter
// attestation seam (M6); OIDC sessions remain the identity authority here.
export function createPagesFeatureModule(options: PagesFeatureOptions): ClusterMeshHonoNamespaceModule {
  const namespace = '/pages' as ClusterMeshHonoNamespaceModule['namespace'];
  if (!options.enabled) {
    return {
      namespace,
      enabled: false,
      createRouter() {
        throw new Error('Cluster Mesh namespace /pages is disabled');
      },
    };
  }
  let handler: PagesRequestHandler | undefined;
  return {
    namespace,
    enabled: true,
    createRouter: ({ context, receipts }) => {
      void context;
      void receipts;
      handler ??= options.createHandler();
      return createPagesMeshRouterFromHandler(handler);
    },
  };
}
