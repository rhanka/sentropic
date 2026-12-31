import { mountShell } from '#remote-shell';
import type { ShellMount } from '#remote-shell';
import type { PortfolioPaneProps } from '@sentropic/chat-ui/pane';
import type { PaneItem, PaneWords } from '@sentropic/chat-ui/pane';
import type { ChatSession, SessionListProperties } from '../ds/contract.ts';
import { paneSignLabels } from '../i18n/messages.ts';
import { saidBelow } from './below.ts';
import { isConductor } from './naming.ts';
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

/** What this browser keeps of the list: the identifiers of the open portfolios, never a name nor a session. */
const KEPT = 'sentropic.remote.pane.view';
function kept(doc: Document): { open: string[]; inactive: boolean } {
  try {
    const { open, inactive } = JSON.parse(doc.defaultView?.localStorage.getItem(KEPT) ?? '{}');
    return { open: Array.isArray(open) ? open.filter((id) => typeof id === 'string') : [], inactive: inactive !== false };
  } catch { return { open: [], inactive: true }; }
}

/** Case and accents never hide a session from the person who types its name on a phone. */
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
/** What a group says of its folded sessions: first the one that waits for the person, then the ones that are held up. */
const strongest = (signals: readonly PaneItem['decision'][]) => (['awaiting', 'blocking'] as const).find(one => signals.includes(one)) ?? null;

const item = (kind: PaneItem['kind'], key: string, label: string): PaneItem => ({
  kind, key, label, role: null, status: null, childCount: 0, pinned: false, own: null, decision: null, children: [],
});
const targetSelector = ':is([data-session-id], [data-repository-id])';
const targetKey = (button?: HTMLElement | null) => button?.dataset.sessionId ?? button?.dataset.repositoryId;

interface Repository {
  readonly name: string;
  readonly stationId?: string;
  readonly away: boolean;
  readonly rolesReported: boolean;
  readonly claims: readonly string[];
}

/** Writes at the end of a row what its sign cannot say. */
function markRow(button: HTMLButtonElement, mark: ChatSession['mark']) {
  let node = button.querySelector<HTMLElement>('.remote-mark');
  button.toggleAttribute('data-marked', !!mark?.alone);
  if (!mark) { node?.remove(); return; }
  if (!node) {
    node = Object.assign(button.ownerDocument.createElement('span'), { className: 'remote-mark', id: button.dataset.sessionId + '-mark' });
    button.append(node);
  }
  if (node.textContent !== mark.text) node.textContent = mark.text;
  if (mark.shown) node.dataset.shown = mark.shown; else delete node.dataset.shown;
  const said = button.getAttribute('aria-describedby') ?? '';
  if (!said.split(' ').includes(node.id)) button.setAttribute('aria-describedby', (said + ' ' + node.id).trim());
}

/** One tree per connection. The catalogue alone knows what a local row number can open. */
export function sessionPane(host: HTMLElement, open: (key: string) => void,
  paint: (button: HTMLButtonElement, row: ChatSession, props: SessionListProperties) => void, parent?: ShellMount) {
  const shell = parent ?? mountShell(host);
  const doc = host.ownerDocument;
  let serial = 0;
  let aliases = new Map<string, string>();
  let active: string | undefined;
  const folded = new Set<string>();
  let labels = new Map<string, string>();
  const repositories = new Map<string, Repository>();
  /** The open session, or the topmost folded line above it. */
  function shown(nodes: PaneItem[]): string | null {
    for (const node of nodes) {
      if (node.key === active || (active && node.lead?.key === active)) return node.key;
      const below = shown(node.children);
      if (below) return collapsed().has(node.key) ? node.key : below;
    }
    return null;
  }
  /** Unfolds what hides a session. */
  function reveal(node: PaneItem, id: string): boolean {
    if (node.key === id || node.lead?.key === id) return true;
    if (!node.children.some(child => reveal(child, id))) return false;
    // A search has its own folds: the session stays in sight once it is cleared.
    folded.delete(node.key);
    searchFolded.delete(node.key);
    return true;
  }
  let query = '';
  let { open: wanted, inactive } = kept(doc);
  /** The portfolio of each line that has one. */
  let folios = new Map<string, string>();
  function keep() {
    // A portfolio that is not in the list now keeps its place.
    const now = new Set(folios.values());
    const open = [...folios].filter(([key]) => !folded.has(key)).map(([, id]) => id);
    wanted = [...new Set([...wanted.filter(id => !now.has(id)), ...open])];
    try { doc.defaultView?.localStorage.setItem(KEPT, JSON.stringify({ open: wanted, inactive })); } catch { /* it lasts as long as this page */ }
  }
  const searchFolded = new Set<string>();
  const collapsed = () => query ? searchFolded : folded;
  const expanded = () => [...labels.keys()].filter(key => !collapsed().has(key));
  const hidden = new Set<string>();
  let tools = new Map<string, string>();
  const visible = (node: PaneItem) => inactive || node.key === active || !hidden.has(node.key);
  // Search across the portfolio, repository, role, title and tool of each session.
  function filter(nodes: PaneItem[], missing = fold(query).split(/\s+/).filter(Boolean)): PaneItem[] {
    return nodes.flatMap(node => {
      const said = fold([node.role, node.label, tools.get(node.key)].join(' '));
      const left = missing.filter(word => !said.includes(word));
      const children = filter(node.children, left);
      if (node.lead) {
        const { lead } = node;
        const words = fold([lead.label, lead.role, tools.get(lead.key)].join(' '));
        if (visible(lead) && left.every(word => words.includes(word))) return [{ ...node, children }];
      }
      if (node.kind === 'agent' && !left.length && visible(node)) return [{ ...node, children }];
      return children.length ? [{ ...node, children }] : [];
    });
  }
  const pane = {
    update(patch: Partial<PortfolioPaneProps>) {
      props = { ...props, ...patch };
      const nodes = filter(props.nodes);
      const selectedKey = shown(nodes);
      shell.setPane({ ...props, nodes, expanded: expanded(), showInactive: inactive, selectedKey,
        scopeLabel: selectedKey && labels.get(selectedKey) || '',
        emptyLabel: !nodes.length && props.nodes.length ? t(doc, inactive ? 'pane.noMatch' : 'pane.noActive') : props.emptyLabel }, props.nodes);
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
      keep();
      pane.update({ expanded: expanded() });
    },
    onSearch(value) { searchFolded.clear(); query = value.trim(); pane.update({}); },
    onInactive(value) { inactive = value; keep(); pane.update({}); },
    onExpandAll(show) {
      collapsed().clear();
      if (!show) for (const key of labels.keys()) collapsed().add(key);
      keep();
      pane.update({});
    },
    // A line that is tapped folds or opens. Only the open session is highlighted.
    onSelect() {},
    onTabChange(activeTab) { pane.update({ activeTab }); },
    onOpenConversation: open,
    openOnActivate: true,
  };
  shell.setPane(props);
  function focusSession(id?: string) {
    if (id && id === active && collapsed().size) {
      // Opening the drawer must also reveal an active child under a folded conductor.
      const before = collapsed().size;
      props.nodes.some(node => reveal(node, id));
      if (collapsed().size !== before) pane.update({});
    }
    const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>(targetSelector + ':not([aria-disabled])'));
    const target = buttons.find(b => targetKey(b) === id) ?? buttons.find(b => targetKey(b) === active) ?? buttons[0];
    target?.focus();
    return !!target;
  }
  return {
    resetSearch() {
      if (query) { query = ''; pane.update({}); }
    },
    repository: (key: string) => repositories.get(key),
    assign(props: SessionListProperties, away: (stationId: string | undefined) => boolean = () => false) {
      const nodes: PaneItem[] = [];
      const groups = new Map<string, PaneItem>();
      const next = new Map<string, string>();
      const orders = new Map<PaneItem, number>();
      const arrivals = new Map<PaneItem, number>();
      tools = new Map();
      const focusedButton = doc.activeElement?.closest<HTMLElement>(targetSelector);
      const focused = targetKey(focusedButton);
      const focusedLine = focusedButton?.matches('[data-lead]') ? focusedButton.closest('[data-row]') : null;
      labels = new Map();
      repositories.clear();
      hidden.clear();
      folios = new Map();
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
      const sessions = new Map<string, { node: PaneItem; group: PaneItem; parentId?: string; claims: boolean }>();
      const stations = new Map<PaneItem, string | undefined>();
      const rows = props.groups.flatMap(({ sessions }) => sessions);
      const roles = new Set(rows.filter(row => row.role).map(row => row.stationId));
      // Once a workstation has a portfolio, its other sessions are outside of them all.
      const placed = new Set(rows.filter(row => row.portfolioName).map(row => row.stationId));
      let omitted = 0;
      for (const section of props.groups) {
        omitted += section.omittedCount ?? 0;
        for (const row of section.sessions) {
          const stationIdentity = JSON.stringify(row.portfolioName
            ? [row.stationId, 'portfolio', row.portfolioId ?? row.id] : [row.stationId]);
          const station = row.portfolioName ? group(nodes, 'portfolio', stationIdentity, row.portfolioName)
            : group(nodes, 'shared', stationIdentity,
            [t(doc, placed.has(row.stationId) ? 'pane.outside' : 'pane.shared'), row.stationName].filter(Boolean).join(' · '));
          if (row.portfolioName && row.portfolioId) folios.set(station.key, row.portfolioId);
          // A folder name groups rows for display when no repository ID was reported.
          const parent = row.workspaceName ? group(station.children, 'workspace',
            JSON.stringify([stationIdentity, 'workspace', row.repoId ? { repo: row.repoId } : { folder: row.workspaceName }]), row.workspaceName) : station;
          if (parent !== station) stations.set(parent, row.stationId);
          const conductor = isConductor(row.role);
          const session = item('agent', row.id, row.title);
          session.role = conductor ? null : row.role ?? null;
          if (row.status === 'finished' || row.status === 'idle' || row.unshared) hidden.add(row.id);
          const held = placed.has(row.stationId) && (row.status === 'blocked' || row.status === 'stuck');
          session.own = row.status === 'waiting' ? 'awaiting' : held ? 'blocking' : null;
          const least = (known: Map<PaneItem, number>, node: PaneItem, value = 1000) => known.set(node, Math.min(value, known.get(node) ?? value));
          if (row.portfolioName) least(orders, station, row.portfolioOrder);
          if (parent !== station) least(orders, parent, row.repoOrder);
          for (const node of [station, parent, session]) least(arrivals, node, row.received);
          if (row.agent) tools.set(row.id, row.agent);
          session.canOpen = !row.disabled;
          session.renderSession = button => {
            const repository = parent.lead === session ? parent : undefined;
            const line = repository ?? session;
            // The same words are not read twice.
            paint(button, { ...row, title: line.label, agent: undefined, ...(row.mark?.text === row.note && { note: undefined }) }, props);
            markRow(button, row.mark);
            // The row cuts a long name: it is whole here, then what its sign says.
            const title = repository ? row.title : [session.role, row.title].filter(Boolean).join(' · ');
            const name = repository ? [line.label, title === line.label ? '' : title].filter(Boolean).join(' · ') : title;
            const state = row.mark?.alone ? row.mark.text : props.statusLabels[row.status ?? ''] ?? row.status;
            const said = [name, state].filter(Boolean).join(' · ');
            button.setAttribute('aria-label', said);
            // The state ends the name: the description does not say it again.
            const about = (button.getAttribute('aria-describedby') ?? '').split(' ').filter(id =>
              id && !id.endsWith('-state') && !(row.mark?.alone && id.endsWith('-mark')));
            // Without a description, a browser reads the tooltip in its place: it then belongs to the line around the button.
            const [seen, other] = about.length ? [button, button.parentElement] : [button.parentElement, button];
            if (about.length) button.setAttribute('aria-describedby', about.join(' ')); else button.removeAttribute('aria-describedby');
            other?.removeAttribute('title');
            const tip = (repository ? [title, state] : [
              ...(placed.has(row.stationId) ? [title] : []), state, row.mark?.shown && !row.mark.alone ? row.mark.text : '',
            ]).filter(Boolean).join('\n');
            if (tip) seen?.setAttribute('title', tip); else seen?.removeAttribute('title');
            markTool(button, row.agent);
            // A folded conductor keeps its own sign, and says in front of it what waits below.
            const below = collapsed().has(line.key) ? strongest(line.children.map(({ decision }) => decision)) : null;
            if (below) {
              button.dataset.below = below;
              button.setAttribute('aria-label', saidBelow(said, line.children, below, localeOf(doc)));
            } else delete button.dataset.below;
          };
          labels.set(row.id, row.title);
          sessions.set(row.id, { node: session, group: parent, parentId: row.parentId, claims: conductor && row.status !== 'finished' });
        }
      }
      // Resolve after collecting every row. A malformed cycle must never swallow a session.
      const conductors = new Map<PaneItem, { node: PaneItem; target: PaneItem }[]>();
      for (const { node, group, parentId, claims } of sessions.values()) {
        // A parent counts in the same group only. What is wrong further up changes nothing for this session.
        const above = (id?: string) => { const found = id ? sessions.get(id) : undefined; return found?.group === group ? found : undefined; };
        const parent = above(parentId);
        const seen = new Set<string>();
        let looped = false;
        for (let ancestor = parent; ancestor && !seen.has(ancestor.node.key); ancestor = above(ancestor.parentId)) {
          seen.add(ancestor.node.key);
          looped ||= ancestor.node === node;
        }
        const target = parent && !looped ? parent.node : group;
        target.children.push(node);
        if (target.kind === 'agent') target.childCount = target.children.length;
        if (claims && group.kind === 'workspace') conductors.set(group, [...(conductors.get(group) ?? []), { node, target }]);
      }
      for (const [group, station] of stations) {
        const claims = conductors.get(group) ?? [];
        const offline = away(station);
        const key = group.key + '-lead';
        repositories.set(key, { name: group.label, stationId: station, away: offline, rolesReported: roles.has(station), claims: claims.map(({ node }) => node.key) });
        const conductor = claims.length === 1 && claims[0].node.canOpen && !offline ? claims[0] : undefined;
        if (!conductor) {
          const lead = group.lead = item('agent', key, group.label);
          hidden.add(key);
          group.renderSession = (button: HTMLButtonElement) => {
            const state = t(doc, offline ? 'repository.away' : claims.length > 1 ? 'repository.disputed' : 'repository.noConductor');
            paint(button, { id: lead.key, title: group.label, status: 'unknown' }, props);
            delete button.dataset.sessionId;
            button.dataset.repositoryId = lead.key;
            button.toggleAttribute('data-repository-away', offline);
            const said = `${group.label} · ${state}`;
            const below = !offline && collapsed().has(group.key) ? strongest(group.children.map(({ decision }) => decision)) : null;
            if (below) button.dataset.below = below; else delete button.dataset.below;
            button.setAttribute('aria-label', saidBelow(said, group.children, below, localeOf(doc)));
            button.removeAttribute('aria-describedby');
            button.removeAttribute('title');
            if (button.parentElement) button.parentElement.title = state;
          };
          continue;
        }
        const { node, target } = conductor;
        node.role = 'conductor';
        target.children.splice(target.children.indexOf(node), 1);
        if (target.kind === 'agent') target.childCount = target.children.length;
        group.children.push(...node.children);
        node.children = [];
        node.childCount = 0;
        group.lead = node;
        group.renderSession = node.renderSession;
      }
      // With a portfolio, every line has a place that no state changes. Without one, the sessions that wait come first.
      const rank = ({ kind }: PaneItem) => ['portfolio', 'workspace', 'agent', 'shared'].indexOf(kind);
      const collator = new Intl.Collator(localeOf(doc), { numeric: true, sensitivity: 'base' });
      const inOrder = (list: PaneItem[]) => list.sort((left, right) => rank(left) - rank(right) ||
        (orders.get(left) ?? 0) - (orders.get(right) ?? 0) ||
        (left.kind === 'portfolio' || left.kind === 'workspace' ? collator.compare(left.label, right.label) : 0) ||
        arrivals.get(left)! - arrivals.get(right)!);
      function settle(node: PaneItem): PaneItem['decision'] {
        if (placed.size) inOrder(node.children);
        return node.decision = strongest([node.own, node.lead?.own ?? null, ...node.children.map(settle)]);
      }
      if (placed.size) inOrder(nodes);
      nodes.forEach(settle);
      // Nine portfolios open at once are a hundred lines and more: only the one in use begins open.
      const known = new Set(aliases.values());
      const fresh = nodes.filter(({ kind }) => kind === 'portfolio').length > 1 ? nodes.filter(({ key }) => !known.has(key)) : [];
      for (const { key } of fresh) if (!wanted.includes(folios.get(key) ?? '')) folded.add(key);
      // Keep the open panel linked to its repository even when its last share leaves the list.
      for (const [identity, key] of aliases) if (props.activeId === key + '-lead') next.set(identity, key);
      aliases = next;
      for (const set of [folded, searchFolded]) for (const key of set) if (!labels.has(key)) set.delete(key);
      const { activeId } = props;
      const opens = activeId !== undefined && activeId !== active;
      active = activeId;
      if (activeId && (opens || fresh.length)) nodes.some(node => reveal(node, activeId));
      pane.update({ nodes, words: words(doc), emptyLabel: props.emptyLabel,
        legend: props.legend, omittedLabel: omitted ? props.labels.omitted(omitted) : '' });
      if (opens) host.querySelector(`:is([data-session-id="${activeId}"], [data-repository-id="${activeId}"])`)?.scrollIntoView?.({ block: 'nearest' });
      if (focused && !host.contains(doc.activeElement)) {
        const name = focusedLine?.querySelector<HTMLElement>('.group');
        if (name?.isConnected) name.focus();
        else focusSession(focused);
      }
    },
    focusSession,
    dispose() { if (parent) parent.setPane(); else shell.dispose(); },
  };
}
