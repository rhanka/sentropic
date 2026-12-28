import { mountShell } from '#remote-shell';
import type { ShellMount } from '#remote-shell';
import type { PortfolioPaneProps } from '@sentropic/chat-ui/pane';
import type { PaneItem, PaneWords } from '@sentropic/chat-ui/pane';
import type { ChatSession, SessionListProperties } from '../ds/contract.ts';
import { paneSignLabels } from '../i18n/messages.ts';
import { localeOf, t } from '../i18n/text.ts';

function words(doc: Document): PaneWords {
  return {
    title: t(doc, 'pane.title'), navigation: t(doc, 'sessions.title'), expand: t(doc, 'pane.expand'), collapse: t(doc, 'pane.collapse'),
    open: t(doc, 'pane.open'), resize: t(doc, 'pane.resize'), decisions: t(doc, 'pane.decisions'), tracking: t(doc, 'pane.tracking'),
    search: t(doc, 'pane.search'), close: t(doc, 'sessions.close'), more: t(doc, 'pane.more'),
    expandAll: t(doc, 'pane.expandAll'), collapseAll: t(doc, 'pane.collapseAll'), inactive: t(doc, 'pane.inactive'),
    activityTabs: t(doc, 'pane.decisions'),
    decisionsUnavailable: t(doc, 'pane.decisionsUnavailable'), trackingUnavailable: t(doc, 'pane.trackingUnavailable'),
    signLabels: paneSignLabels[localeOf(doc)],
  };
}

// The catalogue supplies a tool identifier, never an image URL.
const marks = new Map([
  ['claude', '0'], ['codex', '1'], ['muse', '2'], ['agy', '3'], ['antigravity', '3'], ['vibe', '4'],
]);

export function markTool(target: HTMLElement, agent?: string) {
  const mark = marks.get(agent?.toLowerCase() ?? '');
  if (mark) target.dataset.tool = mark;
  else delete target.dataset.tool;
}

const item = (kind: PaneItem['kind'], key: string, label: string): PaneItem => ({
  kind, key, label, role: null, status: null, childCount: 0, pinned: false, own: null, decision: null, children: [],
});

/** One tree per connection. The catalogue alone knows what a local row number can open. */
export function sessionPane(host: HTMLElement, open: (key: string) => void,
  paint: (button: HTMLButtonElement, row: ChatSession, props: SessionListProperties) => void, parent?: ShellMount) {
  const shell = parent ?? mountShell(host);
  const doc = host.ownerDocument;
  let serial = 0;
  let aliases = new Map<string, string>();
  let selected: string | null = null;
  let active: string | undefined;
  const folded = new Set<string>();
  let labels = new Map<string, string>();
  const selection = () => ({ selectedKey: selected, scopeLabel: selected && labels.get(selected) || '' });
  let query = '';
  let inactive = true;
  const searchFolded = new Set<string>();
  const collapsed = () => query ? searchFolded : folded;
  const expanded = () => [...labels.keys()].filter(key => !collapsed().has(key));
  const hidden = new Set<string>();
  function filter(nodes: PaneItem[], match = false): PaneItem[] {
    return nodes.flatMap(node => {
      const found = match || [node.role, node.label].some(value => value?.toLocaleLowerCase().includes(query));
      const children = filter(node.children, found);
      if (node.kind === 'agent' && found && (inactive || !hidden.has(node.key))) return [{ ...node, children }];
      return children.length ? [{ ...node, children }] : [];
    });
  }
  const pane = {
    update(patch: Partial<PortfolioPaneProps>) {
      props = { ...props, ...patch };
      const nodes = filter(props.nodes);
      shell.setPane({ ...props, nodes, expanded: expanded(), showInactive: inactive,
        emptyLabel: !nodes.length && props.nodes.length ? t(doc, 'pane.noMatch') : props.emptyLabel }, props.nodes);
    },
  };
  let props: PortfolioPaneProps = {
    splitStorage: {
      getItem: () => doc.defaultView?.localStorage.getItem('sentropic.remote.pane.split') ?? null,
      setItem: (_, value) => doc.defaultView?.localStorage.setItem('sentropic.remote.pane.split', value),
    },
    layout: 'rail', nodes: [], words: words(doc), scope: null, scopeLabel: '', activeTab: 'decisions',
    decisions: [], tracking: [], sourceState: 'unavailable',
    onToggle(key, show) {
      if (show) collapsed().delete(key); else collapsed().add(key);
      pane.update({ expanded: expanded() });
    },
    onSearch(value) { searchFolded.clear(); query = value.trim().toLocaleLowerCase(); pane.update({}); },
    onInactive(value) { inactive = value; pane.update({}); },
    onExpandAll(show) {
      collapsed().clear();
      if (!show) for (const key of labels.keys()) collapsed().add(key);
      pane.update({});
    },
    onSelect(key) { selected = key; pane.update(selection()); },
    onTabChange(activeTab) { pane.update({ activeTab }); },
    onOpenConversation: open,
    openOnActivate: true,
  };
  shell.setPane(props);
  function focusSession(id?: string) {
    if (id && id === active && collapsed().size) {
      // Opening the drawer must also reveal an active child under a folded conductor.
      function reveal(node: PaneItem): boolean {
        if (node.key === id) return true;
        if (!node.children.some(reveal)) return false;
        collapsed().delete(node.key);
        return true;
      }
      const before = collapsed().size;
      props.nodes.some(reveal);
      if (collapsed().size !== before) pane.update({});
    }
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-session-id]:not([aria-disabled])'));
    const target = buttons.find(b => b.dataset.sessionId === id) ?? buttons.find(b => b.dataset.sessionId === active) ?? buttons[0];
    target?.focus();
    return !!target;
  }
  return {
    resetSearch() {
      if (query) { query = ''; pane.update({}); }
    },
    assign(props: SessionListProperties) {
      const nodes: PaneItem[] = [];
      const groups = new Map<string, PaneItem>();
      const next = new Map<string, string>();
      const focused = doc.activeElement?.closest<HTMLElement>('[data-session-id]')?.dataset.sessionId;
      labels = new Map();
      hidden.clear();
      function group(parent: PaneItem[], kind: 'shared' | 'portfolio' | 'workspace', identity: string, label: string) {
        const known = groups.get(identity);
        if (known) return known;
        const key = aliases.get(identity) ?? 'group-' + ++serial;
        next.set(identity, key);
        const node = item(kind, key, label);
        groups.set(identity, node);
        labels.set(key, label);
        parent.push(node);
        return node;
      }
      const sessions = new Map<string, { node: PaneItem; group: PaneItem; parentId?: string }>();
      let omitted = 0;
      for (const section of props.groups) {
        omitted += section.omittedCount ?? 0;
        for (const row of section.sessions) {
          const station = row.portfolioName ? group(nodes, 'portfolio',
            JSON.stringify([row.stationId, 'portfolio', row.portfolioId ?? row.id]), row.portfolioName)
            : group(nodes, 'shared', JSON.stringify([row.stationId]),
            [t(doc, 'pane.shared'), row.stationName].filter(Boolean).join(' · '));
          const published = typeof row.workspaceId === 'string' && row.workspaceId.trim() ? row.workspaceId : undefined;
          // Without a published identifier a label belongs to this share alone. Never use a path or the label as an identity.
          const parent = row.workspaceName ? group(station.children, 'workspace',
            JSON.stringify([station.key, 'workspace', published, published ? null : row.id]), row.workspaceName) : station;
          const session = item('agent', row.id, row.title);
          session.role = row.role ?? null;
          if (row.status === 'finished' || row.status === 'idle') hidden.add(row.id);
          if (row.status === 'waiting') station.decision = parent.decision = session.own = 'awaiting';
          session.canOpen = !row.disabled;
          session.renderSession = button => {
            paint(button, { ...row, agent: undefined }, props);
            button.setAttribute('aria-label', [row.role, row.title].filter(Boolean).join(' · '));
            markTool(button, row.agent);
          };
          labels.set(row.id, row.title);
          sessions.set(row.id, { node: session, group: parent, parentId: row.parentId });
        }
      }
      // Resolve after collecting every row. A malformed cycle must never swallow a session.
      for (const { node, group, parentId } of sessions.values()) {
        const parent = parentId ? sessions.get(parentId) : undefined;
        const seen = new Set([node.key]);
        let target = group;
        for (let ancestor = parent; ancestor && parent; ancestor = ancestor.parentId ? sessions.get(ancestor.parentId) : undefined) {
          if (ancestor.group !== group || seen.has(ancestor.node.key)) { target = group; break; }
          seen.add(ancestor.node.key);
          target = parent.node;
        }
        target.children.push(node);
        if (target.kind === 'agent') target.childCount = target.children.length;
      }
      aliases = next;
      for (const set of [folded, searchFolded]) for (const key of set) if (!labels.has(key)) set.delete(key);
      if (props.activeId && active !== props.activeId) selected = props.activeId;
      active = props.activeId;
      if (selected && !labels.has(selected)) selected = null;
      pane.update({ nodes, ...selection(), expanded: expanded(), words: words(doc), emptyLabel: props.emptyLabel,
        legend: props.legend, omittedLabel: omitted ? props.labels.omitted(omitted) : '' });
      if (focused && !host.contains(doc.activeElement)) focusSession(focused);
    },
    focusSession,
    dispose() { if (parent) parent.setPane(); else shell.dispose(); },
  };
}
