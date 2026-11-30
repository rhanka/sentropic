import type { DecodedManager, DecodedNode } from './node-provider';

export type PaneScope =
  | { readonly kind: 'portfolio'; readonly portfolioId: string }
  | { readonly kind: 'workspace'; readonly tenantId: string; readonly workspaceId: string }
  | { readonly kind: 'agent'; readonly tenantId: string; readonly workspaceId: string; readonly agentRef: string; readonly assignmentRef?: string };

export const parseScopeParam = (value: string | null | undefined): PaneScope | null => {
  if (!value) return null;
  const [kind, ...rest] = value.split('/');
  if (kind === 'portfolio' && rest.length === 1 && rest[0]) return { kind, portfolioId: rest[0] as string };
  if (kind === 'workspace' && rest.length === 2 && rest[0] && rest[1]) {
    return { kind, tenantId: rest[0] as string, workspaceId: rest[1] as string };
  }
  if (kind === 'agent' && (rest.length === 3 || rest.length === 4) && rest[0] && rest[1] && rest[2]) {
    return rest.length === 4 && rest[3]
      ? { kind, tenantId: rest[0] as string, workspaceId: rest[1] as string, agentRef: rest[2] as string, assignmentRef: rest[3] as string }
      : { kind, tenantId: rest[0] as string, workspaceId: rest[1] as string, agentRef: rest[2] as string };
  }
  return null;
};

export interface RosterEntry {
  readonly agentRef: string;
  readonly roleLabel: string;
  readonly tenantId: string;
  readonly workspaceId: string | null;
  readonly assignmentRef: string;
  readonly pinned: boolean;
}

export interface BranchPage {
  readonly entries: RosterEntry[];
  readonly nextCursor: string | null;
}

const encodeCursor = (offset: number, scopeKey: string, revision: string): string =>
  Buffer.from(JSON.stringify({ o: offset, scope: scopeKey, rev: revision }), 'utf8').toString('base64url');

const decodeCursor = (
  cursor: string | null | undefined,
  scopeKey: string | null | undefined,
  revision: string | null | undefined,
): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; scope?: unknown; rev?: unknown };
    // Cursors bind the scope and visibility revision that produced them. A
    // cursor minted for another scope, another revision, or the legacy
    // scope-free shape restarts at zero instead of skipping entries.
    if (scopeKey != null && revision != null) {
      if (parsed.scope !== scopeKey || parsed.rev !== revision) return 0;
    }
    return typeof parsed.o === 'number' && parsed.o >= 0 ? Math.floor(parsed.o) : 0;
  } catch {
    return 0;
  }
};

const toEntry = (manager: DecodedManager): RosterEntry => ({
  agentRef: manager.agentRef,
  roleLabel: manager.roleLabel,
  tenantId: manager.tenantId,
  workspaceId: manager.targetWorkspaceId,
  assignmentRef: manager.assignmentRef,
  pinned: manager.pinned,
});

export const buildBranchPage = async (
  decoded: DecodedNode,
  scope: PaneScope,
  ports: {
    readonly isMemberAuthorized: (tenantId: string, workspaceId: string) => Promise<boolean>;
    readonly pageSize?: number;
    readonly cursor?: string | null;
    readonly scopeKey?: string | null;
    readonly revision?: string | null;
  },
): Promise<BranchPage> => {
  const pageSize = ports.pageSize ?? 50;
  let candidates: DecodedManager[] = [];
  let portfolioMembers: readonly { tenantId: string; workspaceId: string }[] = [];
  if (scope.kind === 'portfolio') {
    const portfolio = decoded.portfolios.find((item) => item.id === scope.portfolioId);
    candidates = portfolio ? [...portfolio.managers] : [];
    portfolioMembers = portfolio ? portfolio.members : [];
  } else {
    for (const portfolio of decoded.portfolios) {
      for (const manager of portfolio.managers) {
        if (manager.targetWorkspaceId !== scope.workspaceId || manager.tenantId !== scope.tenantId) continue;
        if (scope.kind === 'agent' && manager.agentRef !== scope.agentRef) continue;
        candidates.push(manager);
      }
    }
  }
  const entries: RosterEntry[] = [];
  for (const manager of candidates) {
    if (manager.targetWorkspaceId) {
      if (!(await ports.isMemberAuthorized(manager.tenantId, manager.targetWorkspaceId))) continue;
    } else {
      // Null-target placement managers carry no workspace of their own: they
      // are visible only through an authorized member workspace of the same
      // tenant in the same portfolio.
      let visible = false;
      for (const member of portfolioMembers) {
        if (member.tenantId !== manager.tenantId) continue;
        if (await ports.isMemberAuthorized(member.tenantId, member.workspaceId)) {
          visible = true;
          break;
        }
      }
      if (!visible) continue;
    }
    entries.push(toEntry(manager));
  }
  entries.sort((a, b) => (a.agentRef < b.agentRef ? -1 : a.agentRef > b.agentRef ? 1 : 0));
  const offset = decodeCursor(ports.cursor, ports.scopeKey, ports.revision);
  const page = entries.slice(offset, offset + pageSize);
  return {
    entries: page,
    nextCursor: offset + pageSize < entries.length
      ? encodeCursor(offset + pageSize, ports.scopeKey ?? '', ports.revision ?? '')
      : null,
  };
};
