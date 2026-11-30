import { findCmWorkspace, listCmWorkspaceMembershipsForUser } from '../identity/cm-tenancy';
import type { PaneNodeSource, PaneOwner } from './access';

export const createUnboundPaneSource = (): PaneNodeSource => ({
  listNodes: async () => [],
  readNode: async () => null,
});

export interface ProductPaneDeps extends PaneNodeSource {
  readonly isTenantAuthorized: (owner: PaneOwner, tenantId: string) => Promise<boolean>;
}

export const createProductPaneDeps = (
  userId: string,
  source: PaneNodeSource = createUnboundPaneSource(),
): ProductPaneDeps => ({
  listNodes: (owner) => source.listNodes(owner),
  readNode: (owner, nodeId) => source.readNode(owner, nodeId),
  isTenantAuthorized: async (_owner, tenantId) => {
    const memberships = await listCmWorkspaceMembershipsForUser(userId);
    for (const membership of memberships) {
      const workspace = await findCmWorkspace(membership.workspaceId);
      if (workspace?.tenantId === tenantId) return true;
    }
    return false;
  },
});
