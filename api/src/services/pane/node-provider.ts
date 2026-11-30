export interface RawMember {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly home: boolean;
  readonly status: 'active' | 'inactive';
}

export interface RawManager {
  readonly tenantId: string;
  readonly agentRef: string;
  readonly roleRef: string;
  readonly assignmentRef: string;
  readonly targetWorkspaceId: string | null;
  readonly pinned: boolean;
}

export interface RawPortfolio {
  readonly id?: string;
  readonly title: string;
  readonly order?: number;
  readonly open?: boolean;
  readonly permanent?: boolean;
  readonly members: readonly RawMember[];
  readonly managers: readonly RawManager[];
}

export interface PaneRoleDirectory {
  declaredConductor(workspaceId: string): string | null;
  registryRole(agentRef: string): string | null;
}

export interface DecodedManager extends RawManager {
  readonly roleLabel: string;
}

export interface DecodedPortfolio {
  readonly id: string;
  readonly title: string;
  readonly order: number;
  readonly open: boolean;
  readonly permanent: boolean;
  readonly members: RawMember[];
  readonly managers: DecodedManager[];
}

export interface QuarantineEntry {
  readonly index: number;
  readonly reason: string;
}

export interface RawNodeRecord {
  readonly nodeId: string;
  readonly tenantId: string;
  readonly revision: string;
  readonly portfolios: readonly RawPortfolio[];
}

export interface DecodedNode {
  readonly headers: Array<{ readonly id: string; readonly title: string; readonly open: boolean }>;
  readonly portfolios: DecodedPortfolio[];
  readonly quarantined: QuarantineEntry[];
}

export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const memberKey = (tenantId: string, workspaceId: string): string => `${tenantId}\n${workspaceId}`;

const resolveRoleLabel = (manager: RawManager, roles: PaneRoleDirectory): string => {
  if (manager.targetWorkspaceId && roles.declaredConductor(manager.targetWorkspaceId) === manager.agentRef) {
    return 'conductor';
  }
  return roles.registryRole(manager.agentRef) ?? 'agent';
};

export const decodeNodeRecord = (
  record: RawNodeRecord,
  ports: { readonly roles: PaneRoleDirectory; readonly revokedRefs: ReadonlySet<string> },
): DecodedNode => {
  const quarantined: QuarantineEntry[] = [];
  const seenIds = new Set<string>();
  const homeWorkspaces = new Set<string>();
  for (const portfolio of record.portfolios) {
    for (const member of portfolio.members ?? []) {
      if (member.home) homeWorkspaces.add(memberKey(member.tenantId, member.workspaceId));
    }
  }
  const portfolios: DecodedPortfolio[] = [];
  record.portfolios.forEach((portfolio, index) => {
    if (!portfolio.id || !ULID_PATTERN.test(portfolio.id)) {
      quarantined.push({ index, reason: 'invalid-id' });
      return;
    }
    if (seenIds.has(portfolio.id)) {
      quarantined.push({ index, reason: 'duplicate-id' });
      return;
    }
    seenIds.add(portfolio.id);
    const seenMembers = new Set<string>();
    const members: RawMember[] = [];
    for (const member of portfolio.members ?? []) {
      const key = memberKey(member.tenantId, member.workspaceId);
      if (seenMembers.has(key)) continue;
      seenMembers.add(key);
      if (!homeWorkspaces.has(key)) {
        quarantined.push({ index, reason: 'orphan-member' });
        continue;
      }
      members.push(member);
    }
    const managers: DecodedManager[] = [];
    for (const manager of portfolio.managers ?? []) {
      if (ports.revokedRefs.has(manager.assignmentRef)) continue;
      if (manager.targetWorkspaceId
        && !homeWorkspaces.has(memberKey(manager.tenantId, manager.targetWorkspaceId))) continue;
      managers.push({ ...manager, roleLabel: resolveRoleLabel(manager, ports.roles) });
    }
    portfolios.push({
      id: portfolio.id,
      title: portfolio.title,
      order: portfolio.order ?? 0,
      open: portfolio.permanent ? true : (portfolio.open ?? true),
      permanent: portfolio.permanent ?? false,
      members,
      managers,
    });
  });
  const ordered = [...portfolios].sort((a, b) =>
    Number(b.permanent) - Number(a.permanent) || a.order - b.order || (a.id < b.id ? -1 : 1));
  return {
    headers: ordered.map(({ id, title, open }) => ({ id, title, open })),
    portfolios: ordered,
    quarantined,
  };
};
