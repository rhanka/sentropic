import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { remoteMounts } from '../ports/remote.ts';
import { assertUnambiguousClaims, createRemoteMeshRouterFromHandler, type RemoteRequestHandler, type RemoteSharedAuthority } from './mesh.ts';
import type { RemoteMeshUpgradeSurface } from './mesh-upgrade.ts';

/**
 * The remote feature's namespace module: the single `/apps` namespace the
 * mutualized Cluster Mesh instance carries next to Pages, mounted at the root
 * of the Remote public origin (`/apps` -> `/`), exactly the mount map
 * `composeRemoteRoot` validates. The upgrade surface carries `/ws/v1` and
 * `/trunk/v1` through the mesh's `upgrade` seam.
 */
export type RemoteFeatureInput = Parameters<ClusterMeshHonoNamespaceModule['createRouter']>[0];

export type RemoteFeatureModule = ClusterMeshHonoNamespaceModule & {
  readonly createUpgrade?: (input: RemoteFeatureInput) => RemoteMeshUpgradeSurface | undefined;
};

export interface RemoteFeatureOptions {
  readonly enabled: boolean;
  // Public path prefixes this namespace owns on the shared instance, on top of
  // the ones the relocated root always declares (site login and both upgrade
  // paths). Anything else belongs to the neighbouring namespaces.
  readonly claims?: readonly string[];
  // Builds the native remote handler on first plugin routing only: disabled
  // preparation and disabled routing never invoke it. The mesh hands it the
  // instance's shared account ports, which the router enforces.
  readonly createHandler: (authority: RemoteFeatureInput) => RemoteRequestHandler;
  // Builds the websocket/trunk surface on first bridge resolution only.
  readonly createUpgrade?: (authority: RemoteFeatureInput) => RemoteMeshUpgradeSurface | undefined;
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
  // Ownership is validated at preparation: an unrestricted or overlapping
  // claim fails before the mesh ever mounts the namespace (B4, round 2).
  const claims = assertUnambiguousClaims([...rootClaims, ...(options.claims ?? [])]);
  return {
    namespace,
    enabled: true,
    createRouter: (input) => {
      handler ??= options.createHandler(input);
      // The ports pass through under the mesh's own typed contract: the
      // compiler proves the published module input is the shared authority
      // this router enforces (B5, round 2 — no cast).
      const authority: RemoteSharedAuthority = input;
      return createRemoteMeshRouterFromHandler(handler, claims, authority);
    },
    createUpgrade: options.createUpgrade
      ? (input) => {
        upgrade ??= options.createUpgrade?.(input);
        return upgrade;
      }
      : undefined,
  };
}
