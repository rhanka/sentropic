import type { AuthUser } from '../../middleware/auth';

export interface PaneOwner {
  readonly iss: string;
  readonly sub: string;
}

export interface PaneNodeBinding {
  readonly nodeId: string;
  readonly tenantId: string;
}

export interface PanePortfolioHeader {
  readonly id: string;
  readonly title: string;
  readonly open: boolean;
}

export interface PaneNodeRecord extends PaneNodeBinding {
  readonly revision: string;
  readonly portfolios: readonly PanePortfolioHeader[];
}

export interface PaneNodeSource {
  /**
   * False while the product source is unbound. Readers refuse explicitly
   * (pane_source_unavailable) instead of serving an empty-looking result.
   * Undefined means bound, so injected test doubles keep working unchanged.
   */
  readonly bound?: boolean;
  listNodes(owner: PaneOwner): Promise<readonly PaneNodeBinding[]>;
  readNode(owner: PaneOwner, nodeId: string): Promise<PaneNodeRecord | null>;
}

export const isPaneSourceBound = (source: PaneNodeSource): boolean => source.bound !== false;

export const resolvePaneOwner = (user: AuthUser): PaneOwner => ({ iss: 'sentropic', sub: user.userId });

export const filterAuthorizedBindings = async (
  bindings: readonly PaneNodeBinding[],
  isTenantAuthorized: (tenantId: string) => Promise<boolean>,
): Promise<PaneNodeBinding[]> => {
  const kept: PaneNodeBinding[] = [];
  for (const binding of bindings) {
    if (await isTenantAuthorized(binding.tenantId)) kept.push(binding);
  }
  return kept;
};

export const authorizeNodeRecord = async (
  node: PaneNodeRecord | null,
  isTenantAuthorized: (tenantId: string) => Promise<boolean>,
): Promise<PaneNodeRecord | null> => {
  if (!node) return null;
  if (!(await isTenantAuthorized(node.tenantId))) return null;
  return node;
};
