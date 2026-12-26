<script lang="ts">
  import { tick } from 'svelte';
  import FolderGit2 from '@lucide/svelte/icons/folder-git-2';
  import Layers2 from '@lucide/svelte/icons/layers-2';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import Pin from '@lucide/svelte/icons/pin';
  import { AgentRow, Badge, StatusDot } from '@sentropic/design-system-svelte';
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
  const handle = (key: string) => Array.from(nav?.querySelectorAll<HTMLElement>('[data-row]') ?? [])
    .find(row => row.dataset.row === key)?.querySelector<HTMLButtonElement>(".st-agentRow__toggle:not(.leaf *), .st-agentRow__main, :scope > button") ?? null;
  function walk(list: PaneItem[], up: Map<string, string | null>, rows: PaneItem[], parent: string | null): void {
    for (const n of list) { up.set(n.key, parent); rows.push(n); if (open(n.key)) walk(n.children, up, rows, n.key); }
  }
  function parents(list: PaneItem[], up: Map<string, string | null>, parent: string | null): void {
    for (const n of list) { up.set(n.key, parent); parents(n.children, up, n.key); }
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
      const main = row.querySelector<HTMLButtonElement>(".st-agentRow__main");
      if (main) {
        main.setAttribute("aria-label", node.label);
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
    {#if node.children.length === 0 || open(node.key) ? node.own === 'blocking' : node.decision === 'blocking'}<Badge tone="error">Bloquante</Badge>
    {:else if node.children.length === 0 || open(node.key) ? node.own === 'awaiting' : node.decision === 'awaiting'}<Badge tone="warning">Attendue</Badge>{/if}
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
        signLabels={words.signLabels}
        childCount={node.childCount} decision={open(node.key) || !node.children.length ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)}
        selected={selectedKey === node.key} onActivate={() => activateAgent(node)}
        onToggle={show => { if (!show) pendingFocus = node.key; onToggle?.(node.key, show); }}
        onOpenConversation={node.canOpen !== false && onOpenConversation ? () => openConversation(node) : undefined}
        openConversationLabel={(words?.open ?? "Ouvrir la conversation") + " " + node.label} />
    </div>
    {:else if node.kind === 'agent' && node.role !== null}
      <AgentRow name={node.label} role={node.role} status={node.status ?? 'neutral'} childCount={node.childCount} decision={node.children.length === 0 || open(node.key) ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)} selected={selectedKey === node.key} onToggle={(next) => { if (!next) pendingFocus = node.key; onToggle?.(node.key, next); }} onActivate={() => activateAgent(node)} onOpenConversation={node.canOpen !== false && onOpenConversation ? () => openConversation(node) : undefined} />
    {:else if node.kind === 'agent'}
      {@render agentFallback(node)}
    {:else}
      {#if node.children.length > 0}<button type="button" aria-expanded={open(node.key)} aria-label={(open(node.key) ? words?.collapse ?? 'Collapse' : words?.expand ?? 'Expand') + ' ' + node.label} onclick={() => toggle(node.key)}><span aria-hidden="true">{open(node.key) ? '▾' : '▸'}</span></button>{/if}
      <button type="button" class="group" aria-current={selectedKey === node.key ? 'true' : undefined}
        onclick={() => { onSelect?.(node.key); if (words && node.children.length > 0) toggle(node.key); }}>
        {#if node.kind === 'portfolio'}<Layers2 size={14} aria-hidden="true" />
        {:else if node.kind === 'workspace'}<FolderGit2 size={14} aria-hidden="true" />{/if}
        {node.label}
      </button>
    {/if}
    {#if node.children.length > 0 && open(node.key)}
      <ul>
        {#each node.children as child (child.key)}
          {@render row(child)}
        {/each}
      </ul>
    {/if}
  </li>
{/snippet}
<style>
  nav:has(.remote) { padding-inline-end: var(--st-spacing-3, .75rem); }
  nav:has(.remote) ul { list-style: none; padding: 0; margin: 0; }
  nav:has(.remote) .remote > ul { padding-inline-start: .625rem; }
  .remote > button {
    background: transparent; border: 0; color: inherit; cursor: pointer; font: inherit;
    min-inline-size: 44px; min-block-size: 44px;
  }
  .remote > button[aria-current=true] { font-weight: 650; }
  .group { display: inline-flex; align-items: center; gap: .375rem; }
  .line { min-width: 0; }
  .line :global(.st-agentRow__main) { min-block-size: 44px; }
  .line :global(.st-agentRow__role) { font-size: var(--remote-chat-detail-size, .8125rem); }
  .line :global(.st-agentRow__role)::after { content: " ·"; }
  .line :global(.st-agentRow__toggle), .line :global(.st-agentRow__conversation) { min-width: 44px; min-height: 44px; }
  .leaf:not(.painted) { padding-inline-start: 44px; }
  .leaf :global(.st-agentRow__toggle) { display: none; }
  .painted :global(.st-agentRow__main > .st-statusDot),
  .unknownRole :global(.st-agentRow__role) { display: none; }
</style>
