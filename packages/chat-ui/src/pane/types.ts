export type ActiveTab = 'decisions' | 'tracking';
export type DecisionImpact = 'halted' | 'blocking' | 'awaited' | 'undetermined';
export type PortfolioScope = { kind: 'portfolio'; portfolioUlid: string };
export type WorkspaceScope = { kind: 'workspace'; tenantId: string; workspaceId: string };
export type AgentScope = { kind: 'agent'; tenantId: string; workspaceId: string; agentRef: string };
export type PaneScope = PortfolioScope | WorkspaceScope | AgentScope;
export type ActorAttribution = { tenantId: string; workspaceId: string; agentRef: string };
export type PaneRow = { id: string; context?: string; sign?: 'neutral' | 'success' | 'done' | 'paused' | 'background'; title: string; impact: DecisionImpact; state?: string; portfolio: string; tenantId: string | null; workspaceId: string | null; agentRef: string | null; also?: ActorAttribution[] };
export type PaneAgent = { tenantId: string; workspaceId: string; ref: string; role: string | null; delegator: string | null };
export type PaneWorkspace = { tenantId: string; workspaceId: string; label: string; repo: boolean; conductor: string | null };
export type PanePortfolio = { ulid: string; name: string; open: boolean; order: number; members: { tenantId: string; workspaceId: string; home: boolean }[] };
export type PaneFixture = { rev: string; portfolios: PanePortfolio[]; workspaces: PaneWorkspace[]; agents: PaneAgent[]; decisions: PaneRow[]; tracking: PaneRow[] };
export function scopeKey(scope: PaneScope): string {
  if (scope.kind === 'portfolio') return `portfolio:${scope.portfolioUlid}`;
  if (scope.kind === 'workspace') return `workspace:${scope.tenantId}/${scope.workspaceId}`;
  return `agent:${scope.tenantId}/${scope.workspaceId}/${scope.agentRef}`;
}
/**
 * Owner 01/12: a real role or nothing — never the `agent` placeholder. The
 * conductor resolves from the workspace declaration first, then the declared
 * registry/config role; unknown roles resolve to null and the tree renders
 * those rows with a discreet status tint instead of a placeholder word.
 */
export function displayRole(agent: PaneAgent, workspace: PaneWorkspace): string | null {
  if (workspace.conductor !== null && workspace.conductor === agent.ref) return 'conductor';
  const declared = agent.role?.trim();
  return declared === undefined || declared === '' ? null : declared;
}
function agentMatches(row: PaneRow, t: string, w: string, a: string): boolean {
  if (row.tenantId === t && row.workspaceId === w && row.agentRef === a) return true;
  return row.also?.some((e) => e.tenantId === t && e.workspaceId === w && e.agentRef === a) ?? false;
}
function workspaceMatches(row: PaneRow, t: string, w: string): boolean {
  if (row.tenantId === t && row.workspaceId === w) return true;
  return row.also?.some((e) => e.tenantId === t && e.workspaceId === w) ?? false;
}
export function rowsForScope(data: PaneFixture, scope: PaneScope, tab: ActiveTab): PaneRow[] {
  const rows = tab === 'decisions' ? data.decisions : data.tracking;
  if (scope.kind === 'agent') return rows.filter((r) => agentMatches(r, scope.tenantId, scope.workspaceId, scope.agentRef));
  if (scope.kind === 'workspace') return rows.filter((r) => workspaceMatches(r, scope.tenantId, scope.workspaceId));
  const portfolio = data.portfolios.find((p) => p.ulid === scope.portfolioUlid);
  if (portfolio === undefined) return [];
  const member = (t: string | null, w: string | null): boolean =>
    t !== null && w !== null && portfolio.members.some((m) => m.tenantId === t && m.workspaceId === w);
  const attributed = (row: PaneRow): boolean => {
    if (member(row.tenantId, row.workspaceId)) return true;
    return row.also?.some((e) => member(e.tenantId, e.workspaceId)) ?? false;
  };
  return rows.filter((r) => (r.workspaceId === null && r.portfolio === scope.portfolioUlid) || attributed(r));
}
