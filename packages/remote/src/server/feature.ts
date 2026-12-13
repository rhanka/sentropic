import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { remoteMounts } from '../ports/remote.ts';
import { createRemoteMeshRouterFromHandler, type RemoteRequestHandler } from './mesh.ts';
import type { RemoteMeshUpgradeSurface } from './mesh-upgrade.ts';

/**
 * The remote feature's namespace module: the single `/apps` namespace the
 * mutualized Cluster Mesh instance carries next to Pages, mounted at the root
 * of the Remote public origin (`/apps` -> `/`), exactly the mount map
 * `composeRemoteRoot` validates. The upgrade surface carries `/ws/v1` and
 * `/trunk/v1` through the mesh's `upgrade` seam.
 */
export type RemoteFeatureModule = ClusterMeshHonoNamespaceModule & {
  readonly createUpgrade?: () => RemoteMeshUpgradeSurface | undefined;
};

export interface RemoteFeatureOptions {
  readonly enabled: boolean;
  // Public path prefixes this namespace owns on the shared instance, on top of
  // the ones the relocated root always declares (site login and both upgrade
  // paths). Anything else belongs to the neighbouring namespaces.
  readonly claims?: readonly string[];
  // Builds the native remote handler on first plugin routing only: disabled
  // preparation and disabled routing never invoke it.
  readonly createHandler: () => RemoteRequestHandler;
  // Builds the websocket/trunk surface on first bridge resolution only.
  readonly createUpgrade?: () => RemoteMeshUpgradeSurface | undefined;
}

// The paths the relocated Remote root answers by itself, taken from the same
// mount map the rest of the composition uses.
const rootClaims = [remoteMounts.siteLogin.path, '/ws/v1', remoteMounts.trunk] as const;

export function createRemoteFeatureModule(options: RemoteFeatureOptions): RemoteFeatureModule {
  const namespace = Object.keys(remoteMounts.clusterMesh.mounts)[0] as '/apps';
  if (!options.enabled) {
    return {
      namespace,
      enabled: false,
      createRouter() {
        throw new Error(`Cluster Mesh namespace ${namespace} is disabled`);
      },
    };
  }
  let handler: RemoteRequestHandler | undefined;
  let upgrade: RemoteMeshUpgradeSurface | undefined;
  const claims = [...rootClaims, ...(options.claims ?? [])];
  return {
    namespace,
    enabled: true,
    createRouter: () => {
      handler ??= options.createHandler();
      return createRemoteMeshRouterFromHandler(handler, claims);
    },
    createUpgrade: options.createUpgrade
      ? () => {
        upgrade ??= options.createUpgrade?.();
        return upgrade;
      }
      : undefined,
  };
}
