<script lang="ts">
  import { tick } from 'svelte';
  import FolderGit2 from '@lucide/svelte/icons/folder-git-2';
  import Layers2 from '@lucide/svelte/icons/layers-2';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import Pin from '@lucide/svelte/icons/pin';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Lock from '@lucide/svelte/icons/lock-keyhole';
  import Folder from '@lucide/svelte/icons/folder';
  import { AgentRow, Badge, StatusDot, PaneSign } from '@sentropic/design-system-svelte';
  import type { PaneItem, PaneWords } from './props.js';
  type Props = {
    nodes: PaneItem[];
    words?: PaneWords;
    expanded?: string[];
    selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void;
    onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
    openOnActivate?: boolean;
  };
  let { nodes, words, expanded = [], selectedKey = null, onToggle, onSelect, onOpenConversation, openOnActivate = false }: Props = $props();
  let nav: HTMLElement | undefined = $state();
  const open = (key: string): boolean => expanded.includes(key);
  function activateAgent(node: PaneItem): void {
    onSelect?.(node.key);
    if (openOnActivate && node.canOpen !== false) onOpenConversation?.(node.key);
  }
  function openConversation(node: PaneItem): void {
    if (openOnActivate) onSelect?.(node.key);
    onOpenConversation?.(node.key);
  }
  function toggle(key: string): void {
    if (open(key)) pendingFocus = key;
    onToggle?.(key, !open(key));
  }
  // AgentRow nests its buttons inside its own root, so the first focusable control
  // of a row is a descendant button, not a direct child.
  // Keys may contain quotes, brackets or escapes. They never become part of a selector.
  function handle(key: string): HTMLButtonElement | null {
    const row = Array.from(nav?.querySelectorAll<HTMLElement>('[data-row]') ?? []).find(row => row.dataset.row === key);
    return row?.querySelector<HTMLButtonElement>(':scope > .groupLine > .group[data-lead]')
      ?? row?.querySelector<HTMLButtonElement>(':scope > .groupLine > button, :scope > .line .st-agentRow__main, :scope > .st-agentRow button, :scope > button')
      ?? null;
  }
  function walk(list: PaneItem[], up: Map<string, string | null>, rows: PaneItem[], parent: string | null): void {
    for (const n of list) { up.set(n.key, parent); rows.push(n); if (open(n.key)) walk(n.children, up, rows, n.key); }
  }
  function parents(list: PaneItem[], up: Map<string, string | null>, parent: string | null): void {
    for (const n of list) {
      up.set(n.key, parent);
      if (n.lead) up.set(n.lead.key, n.key);
      parents(n.children, up, n.key);
    }
  }
  // Focus rescue (review F5): folding an ancestor unmounts the focused descendant and
  // drops focus to the document body. Track the last focused row; after the visible
  // rows change, restore focus to the collapse requester, the still-visible row, or
  // its nearest visible ancestor — never the body.
  let pendingFocus: string | null = null;
  let lastKey: string | null = null;
  let focusInside = false;
  function noteFocus(event: FocusEvent): void {
    focusInside = true;
    lastKey = (event.target as HTMLElement | null)?.closest?.('[data-row]')?.getAttribute('data-row') ?? lastKey;
  }
  function noteBlur(event: FocusEvent): void {
    if (!((event.currentTarget as HTMLElement).contains(event.relatedTarget as Node | null))) focusInside = false;
  }
  $effect(() => {
    const rows: PaneItem[] = [];
    const up = new Map<string, string | null>();
    walk(nodes, up, rows, null);
    const keys = new Set(rows.map((n) => n.key));
    const full = new Map<string, string | null>();
    parents(nodes, full, null);
    const request = pendingFocus;
    pendingFocus = null;
    void tick().then(() => {
      if (request !== null) {
        ((keys.has(request) ? handle(request) : null) ?? (rows[0] !== undefined ? handle(rows[0].key) : null))?.focus();
        return;
      }
      if (!focusInside || (document.activeElement !== document.body && document.activeElement !== null)) return;
      if (lastKey !== null && keys.has(lastKey)) { handle(lastKey)?.focus(); return; }
      let ancestor: string | null | undefined = lastKey === null ? undefined : full.get(lastKey);
      while (ancestor !== null && ancestor !== undefined && !keys.has(ancestor)) ancestor = full.get(ancestor);
      const target = typeof ancestor === 'string' ? ancestor : rows[0]?.key;
      if (target !== undefined) handle(target)?.focus();
    });
  });
  function onKeyDown(event: KeyboardEvent): void {
    const rows: PaneItem[] = []; const up = new Map<string, string | null>(); walk(nodes, up, rows, null);
    const here = (document.activeElement as HTMLElement | null)?.closest('[data-row]')?.getAttribute('data-row');
    const at = rows.findIndex((n) => n.key === here); if (at < 0) return;
    const node = rows[at]; const kids = node.children.length > 0; let next: string | undefined;
    if (event.key === 'ArrowDown') next = rows[at + 1]?.key;
    else if (event.key === 'ArrowUp') next = rows[at - 1]?.key;
    else if (event.key === 'Home') next = rows[0]?.key;
    else if (event.key === 'End') next = rows[rows.length - 1]?.key;
    else if (event.key === 'ArrowRight' && kids && !open(node.key)) onToggle?.(node.key, true);
    else if (event.key === 'ArrowRight' && kids) next = node.children[0]?.key;
    else if (event.key === 'ArrowLeft' && kids && open(node.key)) { pendingFocus = node.key; onToggle?.(node.key, false); }
    else if (event.key === 'ArrowLeft') next = up.get(node.key) ?? undefined;
    else return;
    event.preventDefault(); if (next !== undefined) handle(next)?.focus();
  }
  function decorate(row: HTMLElement, options: { node: PaneItem; words?: PaneWords; expanded: boolean }) {
    function update({ node, words, expanded }: typeof options) {
      const toggle = row.querySelector<HTMLButtonElement>(".st-agentRow__toggle");
      if (toggle && words) toggle.setAttribute("aria-label", (expanded ? words.collapse : words.expand) + " " + node.label);
      const main = row.querySelector<HTMLButtonElement>(".st-agentRow__main, .group[data-lead]");
      if (!main) row.removeAttribute('title');
      if (main) {
        const sign = node.renderSession ? null : main.querySelector(".st-paneSign")?.getAttribute("aria-label");
        main.setAttribute("aria-label", [node.role, node.label, sign].filter(Boolean).join(" · "));
        // Painted session rows already carry the host's measured state and description.
        if (node.renderSession) main.querySelector('.st-paneSign')?.remove();
        node.renderSession?.(main);
      }
    }
    update(options);
    return { update };
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions (delegated row navigation) -->
<nav bind:this={nav} aria-label={words?.navigation ?? 'Portfolios'} onkeydown={onKeyDown} onfocusin={noteFocus} onfocusout={noteBlur}>
  <ul>
    {#each nodes as node (node.key)}
      {@render row(node)}
    {/each}
  </ul>
</nav>

{#snippet agentFallback(node: PaneItem)}
  <!-- Owner 01/12: unknown roles show no placeholder word. The row keeps the
    native disclosure/name pattern with a discreet DS StatusDot tint instead. -->
  {#if node.children.length > 0}<button type="button" aria-expanded={open(node.key)} aria-label={(open(node.key) ? words?.collapse ?? 'Collapse' : words?.expand ?? 'Expand') + ' ' + node.label} onclick={() => { if (open(node.key)) pendingFocus = node.key; onToggle?.(node.key, !open(node.key)); }}><span aria-hidden="true">{open(node.key) ? '▾' : '▸'}</span></button>{/if}
  <button type="button" aria-current={selectedKey === node.key ? 'true' : undefined} onclick={() => activateAgent(node)}>
    <StatusDot tone={node.status ?? 'neutral'} />
    <span title={node.label}>{node.label}</span>
    {#if node.childCount > 0}<Badge shape="circle" size="sm" aria-label={`${node.childCount} sub-agents`}>{node.childCount}</Badge>{/if}
    <PaneSign state={(open(node.key) || !node.children.length ? node.own : node.decision) ?? 'neutral'} labels={words?.signLabels} />
    {#if node.pinned}<span role="img" aria-label={`Pinned ${node.label}`}><Pin size={12} aria-hidden="true" /></span>{/if}
  </button>
  {#if onOpenConversation && node.canOpen !== false}<button type="button" aria-label={(words?.open ?? 'Ouvrir la conversation') + ' ' + node.label} onclick={() => openConversation(node)}><MessageCircle size={14} aria-hidden="true" /></button>{/if}
{/snippet}

{#snippet row(node: PaneItem)}
  <li data-row={node.key} class:remote={Boolean(words)}>
    {#if words && node.kind === 'agent' && (node.role !== null || node.renderSession || words.signLabels)}
    <div class="line" class:leaf={!node.children.length}
      class:unknownRole={!node.role} class:painted={Boolean(node.renderSession)} use:decorate={{ node, words, expanded: open(node.key) }}>
      <AgentRow name={node.label} role={node.role ?? undefined} status={node.status ?? "neutral"}
        compact={!node.renderSession} tool={node.tool} activity={node.activity} signLabels={words.signLabels}
        childCount={node.childCount} decision={open(node.key) || !node.children.length ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)}
        selected={selectedKey === node.key} onActivate={() => activateAgent(node)}
        onToggle={show => { if (!show) pendingFocus = node.key; onToggle?.(node.key, show); }}
        onOpenConversation={!openOnActivate && node.canOpen !== false && onOpenConversation ? () => openConversation(node) : undefined}
        openConversationLabel={(words?.open ?? "Ouvrir la conversation") + " " + node.label} />
    </div>
    {:else if node.kind === 'agent' && node.role !== null}
      {@const decision = node.children.length === 0 || open(node.key) ? node.own : node.decision}
      <!-- In the unpainted view a decision occupies AgentRow's only sign. Keep liveness alongside it. -->
      {#if decision}<StatusDot tone={node.status ?? 'neutral'} />{/if}
      <AgentRow name={node.label} role={node.role} status={node.status ?? 'neutral'} childCount={node.childCount} decision={node.children.length === 0 || open(node.key) ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)} selected={selectedKey === node.key} onToggle={(next) => { if (!next) pendingFocus = node.key; onToggle?.(node.key, next); }} onActivate={() => activateAgent(node)} onOpenConversation={node.canOpen !== false && onOpenConversation ? () => openConversation(node) : undefined} />
    {:else if node.kind === 'agent'}
      {@render agentFallback(node)}
    {:else}
      <div class="groupLine" class:repo={node.kind === 'workspace'} use:decorate={{ node, words, expanded: open(node.key) }}>
        {#if node.children.length > 0}
          <button class="disclose" type="button" aria-expanded={open(node.key)}
            aria-label={(open(node.key) ? words?.collapse ?? 'Collapse' : words?.expand ?? 'Expand') + ' ' + node.label}
            onclick={() => toggle(node.key)}><ChevronRight size={12} aria-hidden="true" /></button>
        {:else if node.lead}
          <span class="discloseSpace" aria-hidden="true"></span>
        {/if}
        {#key node.lead?.key}
        <button type="button" class="group" data-lead={node.lead ? '' : undefined} aria-label={node.label}
          aria-disabled={node.lead?.canOpen === false ? 'true' : undefined} aria-current={selectedKey === node.key ? 'true' : undefined}
          onclick={() => {
            if (node.lead) {
              if (node.lead.canOpen !== false) openConversation(node.lead);
            } else {
              onSelect?.(node.key);
              if (words && node.children.length > 0) toggle(node.key);
            }
          }}>
          {#if node.kind === 'portfolio'}<Layers2 size={14} aria-hidden="true" />
          {:else if node.kind === 'workspace'}<FolderGit2 size={14} aria-hidden="true" />{/if}
          <span class:st-agentRow__name={!!node.lead}>{node.label}</span>
          {#if node.locked}<Lock size={14} aria-label={words?.locked} />
          {:else if node.folder}<Folder size={14} aria-hidden="true" />
          {:else if !node.lead && !open(node.key) && node.decision}<PaneSign state={node.decision} labels={words?.signLabels} />{/if}
        </button>
        {/key}
      </div>
    {/if}
    {#if node.children.length > 0 && open(node.key)}
      <ul class:agents={node.kind === "agent" || !!node.lead}>
        {#each node.children as child (child.key)}
          {@render row(child)}
        {/each}
      </ul>
    {/if}
  </li>
{/snippet}
<style>
  nav { padding: 0 6px 4px; font: 14px/1.4 var(--st-font-sans); }
  ul { list-style: none; padding: 0; margin: 0; }
  .agents { position: relative; }
  .agents::before { content:""; position: absolute; inset-block: 0; left: 31px; width: 1px; background: var(--st-semantic-border-strong); opacity: .45; pointer-events: none; }
  .groupLine { display: flex; align-items: center; min-height: 1.875rem; padding-right: 6px; }
  .repo { padding-left: 10px; }
  .groupLine:hover { background: var(--st-component-selectableRow-hoverBackground); }
  .groupLine:has([aria-current=true]) { background: var(--st-component-selectableRow-selectedBackground); }
  .groupLine button {
    background: transparent; border: 0; color: inherit; cursor: pointer; font: inherit; min-height: 1.875rem;
    padding: 0; border-radius: 0; display: inline-flex; align-items: center;
  }
  .groupLine button:focus-visible { outline: 2px solid var(--st-semantic-border-interactive); outline-offset: -2px; }
  .groupLine :is(.disclose, .discloseSpace) { flex: 0 0 var(--st-pane-disclose-width, 24px); }
  .groupLine .disclose { color: var(--st-semantic-text-secondary); justify-content: center; }
  .disclose :global(svg) { opacity: .62; }
  .disclose[aria-expanded=true] :global(svg) { transform: rotate(90deg); }
  .groupLine .group { min-width: 0; flex: 1; gap: 5px; font-size: .90625rem; font-weight: 660; }
  .groupLine .group:only-child { padding-left: 24px; }
  .repo .group { font-size: .875rem; font-weight: 520; }
  .group :global(svg) { color: var(--st-semantic-text-secondary); flex: none; opacity: .83; }
  .group > span:first-of-type { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; margin-right: auto; }
  .line { min-width: 0; }
  .leaf :global(.st-agentRow__toggle) { display: none; }
  .painted :global(.st-agentRow__main > .st-statusDot),
  .unknownRole :global(.st-agentRow__role) { display: none; }
</style>
