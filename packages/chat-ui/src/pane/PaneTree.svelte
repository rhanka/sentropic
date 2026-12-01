<script lang="ts">
  import { AgentRow } from '@sentropic/design-system-svelte';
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
  const handle = (key: string): HTMLButtonElement | null => nav?.querySelector(`[data-row="${key}"] > button`) ?? null;
  function walk(list: PaneTreeNode[], up: Map<string, string | null>, rows: PaneTreeNode[], parent: string | null): void {
    for (const n of list) { up.set(n.key, parent); rows.push(n); if (open(n.key)) walk(n.children, up, rows, n.key); }
  }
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
    else if (event.key === 'ArrowLeft' && kids && open(node.key)) onToggle?.(node.key, false);
    else if (event.key === 'ArrowLeft') next = up.get(node.key) ?? undefined;
    else return;
    event.preventDefault(); if (next !== undefined) handle(next)?.focus();
  }
</script>

<nav bind:this={nav} aria-label="Portfolios" onkeydown={onKeyDown}>
  <ul>
    {#each nodes as node (node.key)}
      {@render row(node)}
    {/each}
  </ul>
</nav>

{#snippet row(node: PaneTreeNode)}
  <li data-row={node.key}>
    {#if node.kind === 'agent'}
      <AgentRow name={node.label} role={node.role ?? 'agent'} status="neutral" childCount={node.childCount} decision={node.children.length === 0 || open(node.key) ? node.own : node.decision} pinned={node.pinned} expanded={open(node.key)} selected={selectedKey === node.key} onToggle={(next) => onToggle?.(node.key, next)} onActivate={() => onSelect?.(node.key)} onOpenConversation={onOpenConversation ? () => onOpenConversation(node.key) : undefined} />
    {:else}
      {#if node.children.length > 0}<button type="button" aria-expanded={open(node.key)} aria-label={(open(node.key) ? 'Collapse ' : 'Expand ') + node.label} onclick={() => onToggle?.(node.key, !open(node.key))}><span aria-hidden="true">{open(node.key) ? '▾' : '▸'}</span></button>{/if}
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
