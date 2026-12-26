import { displayRole, scopeKey, type PaneAgent, type PaneFixture, type PaneRow, type PaneScope, type PaneWorkspace } from './types.js';
export type PaneSignal = 'halted' | 'blocking' | 'awaiting' | null;
/**
 * Agent liveness tone. Mirrors the DS `AgentRowStatus` (StatusDot tones) structurally
 * without importing the DS package, so this pure projection stays usable in the node
 * suite and under the legacy DS graph. F6 deferral: the frozen fixture types (lots 1-3,
 * merged on main) carry no liveness datum, so callers pass workspace liveness keyed by
 * agent key and unknown agents default to `neutral` (a stopped conductor therefore reads
 * as idle until the fixture contract grows a liveness field).
 */
export type PaneAgentStatus = 'neutral' | 'info' | 'success' | 'warning' | 'error';
export type PaneTreeNode = { key: string; kind: 'portfolio' | 'workspace' | 'agent'; label: string; scope: PaneScope; role: string | null; status: PaneAgentStatus | null; childCount: number; pinned: boolean; decision: PaneSignal; own: PaneSignal; children: PaneTreeNode[] };
export function decisionSignal(impact: PaneRow['impact']): PaneSignal {
  if (impact === 'awaited') return 'awaiting';
  return impact === 'halted' || impact === 'blocking' ? impact : null;
}
const strongest = (values: ReadonlyArray<PaneSignal>): PaneSignal =>
  values.includes('halted') ? 'halted' : values.includes('blocking') ? 'blocking' : values.includes('awaiting') ? 'awaiting' : null;
/** Mirrors `rowsForScope` (types.ts, not exported there): a row counts for an actor via its primary attribution or its shared `also` set. */
const agentRows = (decisions: PaneRow[], t: string, w: string, a: string): PaneRow[] =>
  decisions.filter((r) => (r.tenantId === t && r.workspaceId === w && r.agentRef === a) || (r.also?.some((e) => e.tenantId === t && e.workspaceId === w && e.agentRef === a) ?? false));
/** Workspace rows: unattributed primary rows plus any shared attribution into the workspace (children bubble the rest). */
const workspaceRows = (decisions: PaneRow[], t: string, w: string): PaneRow[] =>
  decisions.filter((r) => (r.tenantId === t && r.workspaceId === w && r.agentRef === null) || (r.also?.some((e) => e.tenantId === t && e.workspaceId === w) ?? false));
export function buildPaneTree(fixture: PaneFixture, decisions: PaneRow[] = fixture.decisions, pins: ReadonlySet<string> = new Set(), statuses: ReadonlyMap<string, PaneAgentStatus> = new Map()): PaneTreeNode[] {
  const signal = (rows: PaneRow[]): PaneSignal => strongest(rows.map((r) => decisionSignal(r.impact)));
  const agentNode = (agent: PaneAgent, workspace: PaneWorkspace): PaneTreeNode => {
    const key = `agent:${agent.tenantId}/${agent.workspaceId}/${agent.ref}`;
    const children = fixture.agents.filter((c) => c.delegator === agent.ref && c.tenantId === agent.tenantId && c.workspaceId === agent.workspaceId).sort((a, b) => (a.ref < b.ref ? -1 : 1)).map((c) => agentNode(c, workspace));
    const own = signal(agentRows(decisions, agent.tenantId, agent.workspaceId, agent.ref));
    return { key, kind: 'agent', label: agent.ref, scope: { kind: 'agent', tenantId: agent.tenantId, workspaceId: agent.workspaceId, agentRef: agent.ref }, role: displayRole(agent, workspace), status: statuses.get(key) ?? 'neutral', childCount: children.length, pinned: pins.has(key), decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  };
  const workspaceNode = (workspace: PaneWorkspace): PaneTreeNode => {
    const scope: PaneScope = { kind: 'workspace', tenantId: workspace.tenantId, workspaceId: workspace.workspaceId };
    const children = fixture.agents.filter((a) => a.delegator === null && a.tenantId === workspace.tenantId && a.workspaceId === workspace.workspaceId).sort((a, b) => ((workspace.conductor === b.ref ? 1 : 0) - (workspace.conductor === a.ref ? 1 : 0)) || (a.ref < b.ref ? -1 : 1)).map((a) => agentNode(a, workspace));
    const own = signal(workspaceRows(decisions, workspace.tenantId, workspace.workspaceId));
    return { key: scopeKey(scope), kind: 'workspace', label: workspace.label, scope, role: null, status: null, childCount: children.length, pinned: false, decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  };
  // Unique-home placement (r4 s3): a workspace renders under its home portfolio only.
  // Secondary memberships stay queryable via rowsForScope but never duplicate the tree.
  // A workspace with no home edge anywhere falls back to its first listing; `placed`
  // keeps even that pathological double listing to a single row.
  const homeOf = new Map<string, string>();
  for (const p of fixture.portfolios) for (const m of p.members) if (m.home) homeOf.set(`${m.tenantId}/${m.workspaceId}`, p.ulid);
  const placed = new Set<string>();
  return [...fixture.portfolios].sort((a, b) => ((b.open ? 1 : 0) - (a.open ? 1 : 0)) || a.order - b.order || (a.ulid < b.ulid ? -1 : 1)).map((p) => {
    const scope: PaneScope = { kind: 'portfolio', portfolioUlid: p.ulid };
    const children = p.members.flatMap((m) => {
      const key = `${m.tenantId}/${m.workspaceId}`;
      const home = homeOf.get(key);
      if (home !== undefined && home !== p.ulid) return [];
      if (placed.has(key)) return [];
      const w = fixture.workspaces.find((x) => x.tenantId === m.tenantId && x.workspaceId === m.workspaceId);
      if (w === undefined) return [];
      placed.add(key);
      return [workspaceNode(w)];
    });
    const own = signal(decisions.filter((r) => r.portfolio === p.ulid && r.workspaceId === null));
    return { key: scopeKey(scope), kind: 'portfolio', label: p.name.replace(/^P[0-5] · /, ''), scope, role: null, status: null, childCount: children.length, pinned: false, decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  });
}
