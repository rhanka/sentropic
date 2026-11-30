import type { DecodedManager, DecodedNode } from './node-provider';

export type PaneScope =
  | { readonly kind: 'portfolio'; readonly portfolioId: string }
  | { readonly kind: 'workspace'; readonly tenantId: string; readonly workspaceId: string }
  | { readonly kind: 'agent'; readonly tenantId: string; readonly workspaceId: string; readonly agentRef: string };

export const parseScopeParam = (value: string | null | undefined): PaneScope | null => {
  if (!value) return null;
  const [kind, ...rest] = value.split('/');
  if (kind === 'portfolio' && rest.length === 1 && rest[0]) return { kind, portfolioId: rest[0] as string };
  if (kind === 'workspace' && rest.length === 2 && rest[0] && rest[1]) {
    return { kind, tenantId: rest[0] as string, workspaceId: rest[1] as string };
  }
  if (kind === 'agent' && rest.length === 3 && rest[0] && rest[1] && rest[2]) {
    return { kind, tenantId: rest[0] as string, workspaceId: rest[1] as string, agentRef: rest[2] as string };
  }
  return null;
};

export interface RosterEntry {
  readonly agentRef: string;
  readonly roleLabel: string;
  readonly tenantId: string;
  readonly workspaceId: string | null;
  readonly assignmentRef: string;
}

export interface BranchPage {
  readonly entries: RosterEntry[];
  readonly nextCursor: string | null;
}

const encodeCursor = (offset: number): string => Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');

const decodeCursor = (cursor: string | null | undefined): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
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
});

export const buildBranchPage = async (
  decoded: DecodedNode,
  scope: PaneScope,
  ports: {
    readonly isMemberAuthorized: (tenantId: string, workspaceId: string) => Promise<boolean>;
    readonly pageSize?: number;
    readonly cursor?: string | null;
  },
): Promise<BranchPage> => {
  const pageSize = ports.pageSize ?? 50;
  let candidates: DecodedManager[] = [];
  if (scope.kind === 'portfolio') {
    const portfolio = decoded.portfolios.find((item) => item.id === scope.portfolioId);
    candidates = portfolio ? [...portfolio.managers] : [];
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
    }
    entries.push(toEntry(manager));
  }
  const offset = decodeCursor(ports.cursor);
  const page = entries.slice(offset, offset + pageSize);
  return { entries: page, nextCursor: offset + pageSize < entries.length ? encodeCursor(offset + pageSize) : null };
};
