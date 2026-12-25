<script lang="ts">
  import { tick } from 'svelte';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import Pin from '@lucide/svelte/icons/pin';
  import { AgentRow, Badge, StatusDot } from '@sentropic/design-system-svelte';
  import type { PaneTreeNode } from './tree.js';
  type Props = {
    nodes: PaneTreeNode[];
    expanded?: string[];
    selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void;
    onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
  };
  let { nodes, expanded = [], selectedKey = null, onToggle, onSelect, onOpenConversation }: Props = $props();
  let nav: HTMLElement | undefined = $state();
  const open = (key: string): boolean => expanded.includes(key);
  // Keys may contain quotes, brackets or escapes. They never become part of a selector.
  const handle = (key: string) => Array.from(nav?.querySelectorAll<HTMLElement>('[data-row]') ?? [])
    .find(row => row.dataset.row === key)?.querySelector('button') ?? null;
  function walk(list: PaneTreeNode[], up: Map<string, string | null>, rows: PaneTreeNode[], parent: string | null): void {
    for (const n of list) { up.set(n.key, parent); rows.push(n); if (open(n.key)) walk(n.children, up, rows, n.key); }
  }
  function parents(list: PaneTreeNode[], up: Map<string, string | null>, parent: string | null): void {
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
    const rows: PaneTreeNode[] = [];
    const up = new Map<string, string | null>();
    walk(nodes, up, rows, null);
    const keys = new Set(rows.map((n) => n.key));
    const full = new Map<string, string | null>();
    parents(nodes, full, null);
    const request = pendingFocus;
    pendingFocus = null;
    void tick().then(() => {
      if (request !== null) {
        (keys.has(request) ? handle(request) : null ?? (rows[0] !== undefined ? handle(rows[0].key) : null))?.focus();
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
    const rows: PaneTreeNode[] = []; const up = new Map<string, string | null>(); walk(nodes, up, rows, null);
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
</script>

<nav bind:this={nav} aria-label="Portfolios" onkeydown={onKeyDown} onfocusin={noteFocus} onfocusout={noteBlur}>
  <ul>
    {#each nodes as node (node.key)}
      {@render row(node)}
    {/each}
  </ul>
</nav>

{#snippet agentFallback(node: PaneTreeNode)}
  <!-- Owner 01/12: unknown roles show no placeholder word. The row keeps the
    native disclosure/name pattern with a discreet DS StatusDot tint instead. -->
  {#if node.children.length > 0}<button type="button" aria-expanded={open(node.key)} aria-label={(open(node.key) ? 'Collapse ' : 'Expand ') + node.label} onclick={() => { if (open(node.key)) pendingFocus = node.key; onToggle?.(node.key, !open(node.key)); }}><span aria-hidden="true">{open(node.key) ? '▾' : '▸'}</span></button>{/if}
  <button type="button" aria-current={selectedKey === node.key ? 'true' : undefined} onclick={() => onSelect?.(node.key)}>
    <StatusDot tone={node.status ?? 'neutral'} />
    <span title={node.label}>{node.label}</span>
    {#if node.childCount > 0}<Badge shape="circle" size="sm" aria-label={`${node.childCount} sub-agents`}>{node.childCount}</Badge>{/if}
    {#if node.children.length === 0 || open(node.key) ? node.own === 'blocking' : node.decision === 'blocking'}<Badge tone="error">Bloquante</Badge>
    {:else if node.children.length === 0 || open(node.key) ? node.own === 'awaiting' : node.decision === 'awaiting'}<Badge tone="warning">Attendue</Badge>{/if}
    {#if node.pinned}<span role="img" aria-label={`Pinned ${node.label}`}><Pin size={12} aria-hidden="true" /></span>{/if}
  </button>
  {#if onOpenConversation}<button type="button" aria-label={`Ouvrir la conversation ${node.label}`} onclick={() => onOpenConversation(node.key)}><MessageCircle size={14} aria-hidden="true" /></button>{/if}
{/snippet}

{#snippet row(node: PaneTreeNode)}
  <li data-row={node.key}>
    {#if node.kind === 'agent' && node.role !== null}
      <AgentRow name={node.label} role={node.role} status={node.status ?? 'neutral'} childCount={node.childCount} decision={node.children.length === 0 || open(node.key) ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)} selected={selectedKey === node.key} onToggle={(next) => { if (!next) pendingFocus = node.key; onToggle?.(node.key, next); }} onActivate={() => onSelect?.(node.key)} onOpenConversation={onOpenConversation ? () => onOpenConversation(node.key) : undefined} />
    {:else if node.kind === 'agent'}
      {@render agentFallback(node)}
    {:else}
      {#if node.children.length > 0}<button type="button" aria-expanded={open(node.key)} aria-label={(open(node.key) ? 'Collapse ' : 'Expand ') + node.label} onclick={() => { if (open(node.key)) pendingFocus = node.key; onToggle?.(node.key, !open(node.key)); }}><span aria-hidden="true">{open(node.key) ? '▾' : '▸'}</span></button>{/if}
      <button type="button" aria-current={selectedKey === node.key ? 'true' : undefined} onclick={() => onSelect?.(node.key)}>{node.label}</button>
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
