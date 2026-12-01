import { findCmTenant, isCmApprovedMember } from '../identity/cm-tenancy';
import type { PaneNodeSource, PaneOwner } from './access';

export interface PaneTenantPorts {
  readonly isApprovedMember: (userId: string, tenantId: string) => Promise<boolean>;
  readonly findTenant: (tenantId: string) => Promise<{ readonly status: string } | null>;
}

export const createDefaultTenantPorts = (): PaneTenantPorts => ({
  isApprovedMember: (userId, tenantId) => isCmApprovedMember(userId, tenantId),
  findTenant: (tenantId) => findCmTenant(tenantId),
});

/**
 * Tenant binding for one owner: approved tenant membership plus an active
 * tenant record. Workspace rights are enforced per returned member, never at
 * the node gate, so an approved owner with empty portfolios still reads.
 */
export const isTenantBindingAuthorized = async (
  userId: string,
  tenantId: string,
  ports: PaneTenantPorts = createDefaultTenantPorts(),
): Promise<boolean> => {
  if (!(await ports.isApprovedMember(userId, tenantId))) return false;
  const tenant = await ports.findTenant(tenantId);
  if (!tenant || tenant.status !== 'active') return false;
  return true;
};

export const createUnboundPaneSource = (): PaneNodeSource => ({
  bound: false,
  listNodes: async () => [],
  readNode: async () => null,
});

export interface ProductPaneDeps extends PaneNodeSource {
  readonly isTenantAuthorized: (owner: PaneOwner, tenantId: string) => Promise<boolean>;
}

export const createProductPaneDeps = (
  userId: string,
  source: PaneNodeSource = createUnboundPaneSource(),
  tenants: PaneTenantPorts = createDefaultTenantPorts(),
): ProductPaneDeps => ({
  bound: source.bound,
  listNodes: (owner) => source.listNodes(owner),
  readNode: (owner, nodeId) => source.readNode(owner, nodeId),
  isTenantAuthorized: async (_owner, tenantId) => isTenantBindingAuthorized(userId, tenantId, tenants),
});
