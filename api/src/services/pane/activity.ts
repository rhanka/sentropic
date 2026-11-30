import { isPaneTrackSourceBound, type PaneTrackJournalPort } from './track-provider';
import type { PaneScope } from './tree';

export type ActivityTab = 'decisions' | 'tracking';

export interface DecisionRecord {
  readonly authority: string;
  readonly ref: string;
  readonly title: string;
  readonly tenantId: string;
  readonly workspaceId: string | null;
  readonly agentRef: string | null;
  readonly revision: string;
  readonly impact: 'blocking' | 'awaited' | 'undetermined';
  readonly options: readonly string[];
  readonly portfolioId: string | null;
}

export interface DecisionSource {
  listDecisions(input: { tenantId: string; workspaceId: string }): Promise<readonly DecisionRecord[]>;
}

export type ActivityRow =
  | ({ readonly kind: 'decision' } & DecisionRecord)
  | {
    readonly kind: 'tracking';
    readonly authority: string;
    readonly ref: string;
    readonly title: string;
    readonly state: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly actorRefs: readonly string[];
  };

export type ActivityCoverage = 'complete' | 'partial' | 'unavailable';

export interface ActivityResult {
  readonly coverage: ActivityCoverage;
  readonly rows: ActivityRow[];
  readonly nextCursor: string | null;
}

interface AttributedRow {
  readonly tenantId: string;
  readonly workspaceId: string | null;
  readonly actorRefs: readonly string[];
  readonly portfolioId: string | null;
}

const attribute = (row: ActivityRow): AttributedRow => row.kind === 'decision'
  ? { tenantId: row.tenantId, workspaceId: row.workspaceId, actorRefs: row.agentRef ? [row.agentRef] : [], portfolioId: row.portfolioId }
  : { tenantId: row.tenantId, workspaceId: row.workspaceId, actorRefs: row.actorRefs, portfolioId: null };

const matchesScope = (
  row: AttributedRow,
  scope: PaneScope,
  scopeWorkspaces: readonly { tenantId: string; workspaceId: string }[],
): boolean => {
  if (scope.kind === 'portfolio') {
    if (row.portfolioId === scope.portfolioId) return true;
    return !!row.workspaceId && scopeWorkspaces.some((item) =>
      item.tenantId === row.tenantId && item.workspaceId === row.workspaceId);
  }
  if (!row.workspaceId || row.tenantId !== scope.tenantId || row.workspaceId !== scope.workspaceId) return false;
  return scope.kind === 'workspace' || row.actorRefs.includes(scope.agentRef);
};

const decodeCursor = (cursor: string | null | undefined): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown };
    return typeof parsed.o === 'number' && parsed.o >= 0 ? Math.floor(parsed.o) : 0;
  } catch {
    return 0;
  }
};

export const readActivity = async (input: {
  readonly scope: PaneScope;
  readonly scopeWorkspaces: readonly { tenantId: string; workspaceId: string }[];
  readonly tab: ActivityTab;
  readonly decisions: DecisionSource | null | undefined;
  readonly track: PaneTrackJournalPort | null | undefined;
  readonly authorizedScopes: readonly { tenantId: string; workspaceId: string }[];
  readonly pageSize?: number;
  readonly cursor?: string | null;
}): Promise<ActivityResult> => {
  const pageSize = input.pageSize ?? 50;
  const slices: Array<() => Promise<ActivityRow[]>> = [];
  if (input.tab === 'decisions' && input.decisions) {
    const source = input.decisions;
    for (const workspace of input.scopeWorkspaces) {
      slices.push(async () => (await source.listDecisions(workspace))
        .map((record): ActivityRow => ({ kind: 'decision', ...record })));
    }
  } else if (input.tab === 'tracking' && isPaneTrackSourceBound(input.track)) {
    const journal = input.track;
    for (const workspace of input.scopeWorkspaces) {
      slices.push(async () => {
        const result = await journal.readItems(workspace);
        if (result.journalMissing) throw new Error('pane_journal_missing');
        return result.items.map((item): ActivityRow => ({ kind: 'tracking', ...item }));
      });
    }
  } else {
    return { coverage: 'unavailable', rows: [], nextCursor: null };
  }
  const permitted = new Set(input.authorizedScopes.map((item) => `${item.tenantId}\n${item.workspaceId}`));
  const seen = new Set<string>();
  const rows: ActivityRow[] = [];
  let partial = false;
  let readOk = false;
  for (const slice of slices) {
    try {
      for (const row of await slice()) {
        const attributed = attribute(row);
        if (attributed.workspaceId && !permitted.has(`${attributed.tenantId}\n${attributed.workspaceId}`)) continue;
        if (!matchesScope(attributed, input.scope, input.scopeWorkspaces)) continue;
        const key = `${row.authority}\n${row.ref}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(row);
      }
      readOk = true;
    } catch {
      partial = true;
    }
  }
  const ordered = [...rows].sort((a, b) => (a.authority < b.authority ? -1 : a.authority > b.authority ? 1 : (a.ref < b.ref ? -1 : 1)));
  const offset = decodeCursor(input.cursor);
  const page = ordered.slice(offset, offset + pageSize);
  const coverage: ActivityCoverage = ordered.length > 0
    ? (partial ? 'partial' : 'complete')
    : (readOk ? 'complete' : 'unavailable');
  return {
    coverage,
    rows: page,
    nextCursor: offset + pageSize < ordered.length
      ? Buffer.from(JSON.stringify({ o: offset + pageSize }), 'utf8').toString('base64url')
      : null,
  };
};
