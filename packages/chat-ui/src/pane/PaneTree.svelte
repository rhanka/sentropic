<script lang="ts">
  import { tick } from 'svelte';
  import MessageCircle from '@lucide/svelte/icons/message-circle';
  import Pin from '@lucide/svelte/icons/pin';
  import { Badge, StatusDot } from '@sentropic/design-system-svelte';
  import type { PaneItem, PaneWords } from './props.js';
  type Props = {
    nodes: PaneItem[];
    words?: PaneWords;
    expanded?: string[];
    selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void;
    onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
  };
  let { nodes, words, expanded = [], selectedKey = null, onToggle, onSelect, onOpenConversation }: Props = $props();
  let nav: HTMLElement | undefined = $state();
  const open = (key: string): boolean => expanded.includes(key);
  // Keys may contain quotes, brackets or escapes. They never become part of a selector.
  const handle = (key: string) => Array.from(nav?.querySelectorAll<HTMLElement>('[data-row]') ?? [])
    .find(row => row.dataset.row === key)?.querySelector('button') ?? null;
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
        ((keys.has(request) ? handle(request) : null) ?? (rows[0] && handle(rows[0].key)))?.focus();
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
  function paint(button: HTMLButtonElement, item: PaneItem) {
    const update = (next: PaneItem) => next.renderSession?.(button);
    update(item);
    return { update };
  }
</script>

<nav bind:this={nav} aria-label={words?.navigation ?? 'Portfolios'} onfocusin={noteFocus} onfocusout={noteBlur}>
  <ul>
    {#each nodes as node (node.key)}
      {@render row(node)}
    {/each}
  </ul>
</nav>

{#snippet row(node: PaneItem)}
  {@const expanded = open(node.key)}
  {@const decision = expanded || !node.children.length ? node.own : node.decision}
  <li data-row={node.key}>
    <div class="line" class:st-agentRow={node.kind === 'agent'} class:group={node.kind !== 'agent'}>
      {#if node.children.length}
        <button type="button" onkeydown={onKeyDown} aria-expanded={expanded}
          aria-label={(expanded ? words?.collapse ?? 'Collapse' : words?.expand ?? 'Expand') + ' ' + node.label}
          onclick={() => { if (expanded) pendingFocus = node.key; onToggle?.(node.key, !expanded); }}>
          <span aria-hidden="true" class="chevron">{expanded ? '⌄' : '›'}</span>
        </button>
      {/if}
      {#if node.renderSession}
        <button type="button" onkeydown={onKeyDown} use:paint={node} aria-label={node.label} aria-current={selectedKey === node.key ? 'true' : undefined}
          onclick={() => onSelect?.(node.key)}></button>
      {:else}
        <button type="button" onkeydown={onKeyDown} class="name" aria-label={node.label} aria-current={selectedKey === node.key ? 'true' : undefined} onclick={() => onSelect?.(node.key)}>
          {#if node.kind === 'agent'}<StatusDot tone={node.status ?? 'neutral'} />{/if}
          {#if node.role}<span class="st-agentRow__role">{node.role}</span>{/if}
          <span class="label" title={node.label}>{node.label}</span>
          {#if node.kind === 'agent' && node.childCount}
            <Badge shape="circle" size="sm" aria-label={node.childCount + ' sub-agents'}>{node.childCount}</Badge>
          {/if}
          {#if decision}<Badge tone={decision === 'blocking' ? 'error' : 'warning'}>{decision === 'blocking' ? 'Bloquante' : 'Attendue'}</Badge>{/if}
          {#if node.pinned}<span role="img" aria-label={'Pinned ' + node.label}><Pin size={14} aria-hidden="true" /></span>{/if}
        </button>
      {/if}
      {#if node.kind === 'agent' && node.canOpen !== false && onOpenConversation}
        {@const openLabel = (words?.open ?? 'Ouvrir la conversation') + ' ' + node.label}
        <button type="button" onkeydown={onKeyDown} class="open" title={openLabel} aria-label={openLabel} onclick={() => onOpenConversation(node.key)}>
          <MessageCircle size={19} aria-hidden="true" />
        </button>
      {/if}
    </div>
    {#if node.children.length && expanded}
      <ul>{#each node.children as child (child.key)}{@render row(child)}{/each}</ul>
    {/if}
  </li>
{/snippet}

<style>
  ul { list-style: none; padding: 0; margin: 0; }
  li > ul { padding-inline-start: .875rem; }
  .line { display: flex; align-items: center; min-width: 0; border-radius: var(--st-radius-md, .375rem); }
  .line.st-agentRow { padding-inline-start: 1.25rem; }
  .line:has([aria-current]) {
    background: var(--st-component-sideNav-activeBackground, var(--st-semantic-surface-subtle));
    box-shadow: inset 3px 0 var(--st-semantic-action-primary);
  }
  button:not([data-session-id]) {
    font: inherit; font-size: .875rem; display: flex; align-items: center; justify-content: center;
    min-width: 44px; min-height: 44px; padding: .25rem; color: inherit; border: 0; background: transparent;
    border-radius: var(--st-radius-md, .375rem); cursor: pointer;
  }
  button.name { justify-content: start; gap: .375rem; flex: 1; text-align: start; }
  button.name .label { overflow-wrap: anywhere; }
  .group button.name { font-weight: 600; }
  .chevron { font-size: 1.375rem; line-height: 1; }
  button.open { color: var(--st-semantic-action-primary); flex: none; }
  button:hover { background: var(--st-semantic-surface-subtle); }
  button:focus-visible { outline: 2px solid var(--st-semantic-action-primary); outline-offset: -2px; }
</style>
