import '../modules/topology-guard.js';
import type { ClusterMeshHonoNamespaceModule } from '../hono/plugin.js';
import type { RoomsService } from '../rooms/index.js';
import { disabledNamespaceModule } from './disabled.js';

export type RoomsNamespaceOptions =
  | { readonly enabled: false }
  /** The host makes the service, keeps it, and closes it when it stops. */
  | { readonly enabled: true; readonly rooms: Pick<RoomsService, 'router' | 'upgrade'> };

/**
 * The `/rooms` namespace. The ticket of a player is the only right in it: the identity ports of the mesh are not read, and a
 * program that hosts the rooms alone may give ports that name nobody but itself.
 */
export function createRoomsNamespaceModule(options: RoomsNamespaceOptions): ClusterMeshHonoNamespaceModule {
  if (!options.enabled) return disabledNamespaceModule('/rooms');
  const { router, upgrade } = options.rooms;
  return { namespace: '/rooms', enabled: true, createRouter: () => router, createUpgrade: () => upgrade };
}
