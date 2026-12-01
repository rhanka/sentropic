import { displayRole, scopeKey, type PaneAgent, type PaneFixture, type PaneRow, type PaneScope, type PaneWorkspace } from './types.js';
export type PaneSignal = 'blocking' | 'awaiting' | null;
export type PaneTreeNode = { key: string; kind: 'portfolio' | 'workspace' | 'agent'; label: string; scope: PaneScope; role: string | null; childCount: number; pinned: boolean; decision: PaneSignal; own: PaneSignal; children: PaneTreeNode[] };
const severity = (impact: PaneRow['impact']): PaneSignal => (impact === 'blocking' ? 'blocking' : impact === 'awaited' ? 'awaiting' : null);
const strongest = (values: ReadonlyArray<PaneSignal>): PaneSignal => (values.includes('blocking') ? 'blocking' : values.includes('awaiting') ? 'awaiting' : null);
export function buildPaneTree(fixture: PaneFixture, decisions: PaneRow[] = fixture.decisions, pins: ReadonlySet<string> = new Set()): PaneTreeNode[] {
  const rows = (match: (r: PaneRow) => boolean): PaneSignal => strongest(decisions.filter(match).map((r) => severity(r.impact)));
  const agentNode = (agent: PaneAgent, workspace: PaneWorkspace): PaneTreeNode => {
    const key = `agent:${agent.tenantId}/${agent.workspaceId}/${agent.ref}`;
    const children = fixture.agents.filter((c) => c.delegator === agent.ref && c.tenantId === agent.tenantId && c.workspaceId === agent.workspaceId).sort((a, b) => (a.ref < b.ref ? -1 : 1)).map((c) => agentNode(c, workspace));
    const own = rows((r) => r.tenantId === agent.tenantId && r.workspaceId === agent.workspaceId && r.agentRef === agent.ref);
    return { key, kind: 'agent', label: agent.ref, scope: { kind: 'agent', tenantId: agent.tenantId, workspaceId: agent.workspaceId, agentRef: agent.ref }, role: displayRole(agent, workspace), childCount: children.length, pinned: pins.has(key), decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  };
  const workspaceNode = (workspace: PaneWorkspace): PaneTreeNode => {
    const scope: PaneScope = { kind: 'workspace', tenantId: workspace.tenantId, workspaceId: workspace.workspaceId };
    const children = fixture.agents.filter((a) => a.delegator === null && a.tenantId === workspace.tenantId && a.workspaceId === workspace.workspaceId).sort((a, b) => ((workspace.conductor === b.ref ? 1 : 0) - (workspace.conductor === a.ref ? 1 : 0)) || (a.ref < b.ref ? -1 : 1)).map((a) => agentNode(a, workspace));
    const own = rows((r) => r.tenantId === workspace.tenantId && r.workspaceId === workspace.workspaceId && r.agentRef === null);
    return { key: scopeKey(scope), kind: 'workspace', label: workspace.label, scope, role: null, childCount: children.length, pinned: false, decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  };
  return [...fixture.portfolios].sort((a, b) => ((b.open ? 1 : 0) - (a.open ? 1 : 0)) || a.order - b.order || (a.ulid < b.ulid ? -1 : 1)).map((p) => {
    const scope: PaneScope = { kind: 'portfolio', portfolioUlid: p.ulid };
    const children = p.members.flatMap((m) => { const w = fixture.workspaces.find((x) => x.tenantId === m.tenantId && x.workspaceId === m.workspaceId); return w === undefined ? [] : [workspaceNode(w)]; });
    const own = rows((r) => r.portfolio === p.ulid && r.workspaceId === null);
    return { key: scopeKey(scope), kind: 'portfolio', label: p.name.replace(/^P[0-5] · /, ''), scope, role: null, childCount: children.length, pinned: false, decision: strongest([own, ...children.map((c) => c.decision)]), own, children };
  });
}
