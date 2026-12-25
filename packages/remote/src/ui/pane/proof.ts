// Proof of pane A0, never for main: the real pane of chat-ui, with made-up data, at `/#pane-proof`.
import { buildPaneTree, mountPortfolioPane, rowsForScope, scopeKey } from '@sentropic/chat-ui/pane';
import type { ActiveTab, PaneFixture, PaneHandle, PaneRow, PaneScope, PaneTreeNode } from '@sentropic/chat-ui/pane';

/** What a hostile workstation could send as a name or a title. */
export const TRAP = '<img src=x onerror="document.title=\'trapped\'"><b>bold</b>';

const row = (id: string, title: string, impact: PaneRow['impact'], agentRef: string | null, state?: string): PaneRow =>
  ({ id, title, impact, portfolio: 'p1', tenantId: 't1', workspaceId: 'w1', agentRef, ...(state && { state }) });
const agent = (workspaceId: string, ref: string, role: string | null, delegator: string | null = null) =>
  ({ tenantId: 't1', workspaceId, ref, role, delegator });

export const paneFixture: PaneFixture = {
  rev: 'proof',
  portfolios: [
    { ulid: 'p1', name: 'Reports', open: true, order: 0, members: [{ tenantId: 't1', workspaceId: 'w1', home: true }] },
    { ulid: 'p2', name: 'Shared sessions', open: true, order: 1, members: [{ tenantId: 't1', workspaceId: 'w2', home: true }] },
  ],
  workspaces: [
    { tenantId: 't1', workspaceId: 'w1', label: 'weekly-report', repo: true, conductor: 'writer' },
    { tenantId: 't1', workspaceId: 'w2', label: TRAP, repo: false, conductor: null },
  ],
  agents: [
    agent('w1', 'writer', null), agent('w1', 'reviewer of the figures', 'review', 'writer'), agent('w1', 'plain-session', null),
    agent('w2', TRAP, null), agent('w2', 'role-trap', TRAP),
  ],
  decisions: [
    row('d1', 'Publish the report on Friday?', 'blocking', 'writer'),
    row('d2', 'Which period do the figures cover?', 'awaited', 'reviewer of the figures'),
    row('d3', TRAP, 'undetermined', 'plain-session'),
  ],
  tracking: [row('k1', 'Collect the figures', 'awaited', 'writer', 'open'), row('k2', TRAP, 'awaited', 'writer', 'done')],
};

export function mountPaneProof(root: HTMLElement): PaneHandle {
  const nodes = buildPaneTree(paneFixture);
  const all: PaneTreeNode[] = [];
  const collect = (list: PaneTreeNode[]) => { for (const node of list) { all.push(node); collect(node.children); } };
  collect(nodes);
  let expanded = all.map((node) => node.key);
  let tab: ActiveTab = 'decisions';
  const view = (scope: PaneScope) => ({
    scope, scopeLabel: all.find((node) => node.key === scopeKey(scope))?.label ?? '', selectedKey: scopeKey(scope),
    decisions: rowsForScope(paneFixture, scope, 'decisions'), tracking: rowsForScope(paneFixture, scope, 'tracking'),
  });
  const host = root.ownerDocument.createElement('div');
  host.id = 'pane-proof';
  root.append(host);
  const pane = mountPortfolioPane(host, {
    layout: 'fullscreen', nodes, expanded, activeTab: tab, ...view(nodes[0].scope),
    onToggle(key, open) {
      expanded = open ? [...expanded, key] : expanded.filter((item) => item !== key);
      pane.update({ expanded });
    },
    onSelect(key) { const node = all.find((item) => item.key === key); if (node) pane.update(view(node.scope)); },
    onTabChange(next) { tab = next; pane.update({ activeTab: tab }); },
    onOpenConversation(key) { host.dataset.opened = key; },
  });
  return pane;
}
