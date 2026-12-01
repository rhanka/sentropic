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
  readonly assignmentRef: string | null;
  readonly revision: string;
  readonly impact: 'blocking' | 'awaited' | 'undetermined';
  readonly options: readonly string[];
  readonly portfolioId: string | null;
  readonly answerForm: 'choice' | 'none';
  readonly dossierLink: string | null;
}

export interface DecisionSource {
  listDecisions(input: { tenantId: string; workspaceId: string }): Promise<readonly DecisionRecord[]>;
  listPortfolioDecisions?(input: { tenantId: string; portfolioId: string }): Promise<readonly DecisionRecord[]>;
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
  readonly assignmentRef: string | null;
  readonly portfolioId: string | null;
}

const attribute = (row: ActivityRow): AttributedRow => row.kind === 'decision'
  ? {
    tenantId: row.tenantId, workspaceId: row.workspaceId,
    actorRefs: row.agentRef ? [row.agentRef] : [], assignmentRef: row.assignmentRef ?? null,
    portfolioId: row.portfolioId,
  }
  : {
    tenantId: row.tenantId, workspaceId: row.workspaceId, actorRefs: row.actorRefs,
    assignmentRef: null, portfolioId: null,
  };

const matchesScope = (
  row: AttributedRow,
  scope: PaneScope,
  scopeWorkspaces: readonly { tenantId: string; workspaceId: string }[],
): boolean => {
  const scopeTenants = new Set(scopeWorkspaces.map((item) => item.tenantId));
  if (scope.kind === 'portfolio') {
    // Portfolio-level rows carry no workspace: they match only through the
    // exact portfolio id plus the portfolio's tenant.
    if (row.portfolioId === scope.portfolioId) return scopeTenants.has(row.tenantId);
    return !!row.workspaceId && scopeWorkspaces.some((item) =>
      item.tenantId === row.tenantId && item.workspaceId === row.workspaceId);
  }
  if (!row.workspaceId || row.tenantId !== scope.tenantId || row.workspaceId !== scope.workspaceId) return false;
  if (scope.kind === 'workspace') return true;
  if (!row.actorRefs.includes(scope.agentRef)) return false;
  // An assignment-qualified scope selects one binding: rows without that
  // exact ref never match, even when the actor overlaps.
  if (scope.assignmentRef) return scope.assignmentRef === row.assignmentRef;
  return true;
};

const encodeActivityCursor = (offset: number, scopeKey: string, revision: string, tab: ActivityTab): string =>
  Buffer.from(JSON.stringify({ o: offset, scope: scopeKey, rev: revision, tab }), 'utf8').toString('base64url');

const decodeActivityCursor = (
  cursor: string | null | undefined,
  scopeKey: string | null | undefined,
  revision: string | null | undefined,
  tab: ActivityTab,
): number => {
  if (!cursor) return 0;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { o?: unknown; scope?: unknown; rev?: unknown; tab?: unknown };
    // Cursors bind the scope, visibility revision and tab that produced them.
    // A cursor minted for another scope, tab, revision, or the legacy
    // scope-free shape restarts at zero instead of skipping entries.
    if (scopeKey != null && revision != null) {
      if (parsed.scope !== scopeKey || parsed.rev !== revision || parsed.tab !== tab) return 0;
    }
    return typeof parsed.o === 'number' && parsed.o >= 0 ? Math.floor(parsed.o) : 0;
  } catch {
    return 0;
  }
};

const normalizeDecision = (record: DecisionRecord): DecisionRecord => ({
  ...record,
  assignmentRef: record.assignmentRef ?? null,
  answerForm: record.answerForm ?? 'none',
  dossierLink: record.dossierLink ?? null,
});

export const readActivity = async (input: {
  readonly scope: PaneScope;
  readonly scopeWorkspaces: readonly { tenantId: string; workspaceId: string }[];
  readonly tab: ActivityTab;
  readonly decisions: DecisionSource | null | undefined;
  readonly track: PaneTrackJournalPort | null | undefined;
  readonly authorizedScopes: readonly { tenantId: string; workspaceId: string }[];
  readonly pageSize?: number;
  readonly cursor?: string | null;
  readonly scopeKey?: string | null;
  readonly revision?: string | null;
}): Promise<ActivityResult> => {
  const pageSize = input.pageSize ?? 50;
  const permitted = new Set(input.authorizedScopes.map((item) => `${item.tenantId}\n${item.workspaceId}`));
  const permittedTenant = new Set(input.authorizedScopes.map((item) => item.tenantId));
  // Query authorized slices only: unauthorized workspaces are never read, so
  // their failures cannot flip coverage and their rows cannot leak.
  const queryWorkspaces = input.scopeWorkspaces.filter((item) => permitted.has(`${item.tenantId}\n${item.workspaceId}`));
  const slices: Array<() => Promise<ActivityRow[]>> = [];
  if (input.tab === 'decisions' && input.decisions) {
    const source = input.decisions;
    const scope = input.scope;
    // Portfolio scopes query both families: the portfolio port for
    // portfolio-level rows plus every authorized workspace slice. Shared items
    // deduplicate by authority plus ref below, so overlap is harmless and
    // neither family can silently suppress the other.
    const listPortfolio = scope.kind === 'portfolio' ? source.listPortfolioDecisions : undefined;
    if (listPortfolio && scope.kind === 'portfolio') {
      const tenants = [...new Set(queryWorkspaces.map((item) => item.tenantId))].sort();
      for (const tenantId of tenants) {
        slices.push(async () => (await listPortfolio({ tenantId, portfolioId: scope.portfolioId }))
          .map((record): ActivityRow => ({ kind: 'decision', ...normalizeDecision(record) })));
      }
    }
    for (const workspace of queryWorkspaces) {
      slices.push(async () => (await source.listDecisions(workspace))
        .map((record): ActivityRow => ({ kind: 'decision', ...normalizeDecision(record) })));
    }
  } else if (input.tab === 'tracking' && isPaneTrackSourceBound(input.track)) {
    const journal = input.track;
    for (const workspace of queryWorkspaces) {
      slices.push(async () => {
        const result = await journal.readItems(workspace);
        if (result.journalMissing) throw new Error('pane_journal_missing');
        return result.items.map((item): ActivityRow => ({ kind: 'tracking', ...item }));
      });
    }
  } else {
    return { coverage: 'unavailable', rows: [], nextCursor: null };
  }
  // A valid scope with zero authorized workspaces (an empty portfolio)
  // reads no slice: that vacuous success is complete with zero rows.
  // Unauthorized non-empty scopes never reach this call: the route refuses
  // them opaquely before querying.
  if (slices.length === 0) return { coverage: 'complete', rows: [], nextCursor: null };
  const seen = new Set<string>();
  const rows: ActivityRow[] = [];
  let partial = false;
  let readOk = false;
  for (const slice of slices) {
    try {
      for (const row of await slice()) {
        const attributed = attribute(row);
        if (attributed.workspaceId) {
          if (!permitted.has(`${attributed.tenantId}\n${attributed.workspaceId}`)) continue;
        } else if (!permittedTenant.has(attributed.tenantId)) {
          // Portfolio-level rows skip the workspace set: they still require a
          // grant in the row's tenant within this scope.
          continue;
        }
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
  const offset = decodeActivityCursor(input.cursor, input.scopeKey, input.revision, input.tab);
  const page = ordered.slice(offset, offset + pageSize);
  // A failed authorized slice marks the view partial even when no rows
  // survive; a clean read with no rows is complete, and with no successful
  // slice the source is unavailable.
  const coverage: ActivityCoverage = !readOk ? 'unavailable' : (partial ? 'partial' : 'complete');
  return {
    coverage,
    rows: page,
    nextCursor: offset + pageSize < ordered.length
      ? encodeActivityCursor(offset + pageSize, input.scopeKey ?? '', input.revision ?? '', input.tab)
      : null,
  };
};
