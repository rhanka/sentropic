<script lang="ts">
  import { Drawer, NavShell, PanelSection, PanelStack } from '@sentropic/design-system-svelte';
  import PaneActivity from './PaneActivity.svelte';
  import PaneTree from './PaneTree.svelte';
  import { PANE_SPLIT_MAX, PANE_SPLIT_MIN, PANE_SPLIT_STEP, clampSplit, loadSplit, saveSplit, splitFromPointer } from './split.js';
  import type { PaneTreeNode } from './tree.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  export type PortfolioPaneLayout = 'rail' | 'drawer' | 'fullscreen';
  type Props = {
    layout: PortfolioPaneLayout; drawerOpen?: boolean; onDrawerClose?: () => void;
    nodes: PaneTreeNode[]; expanded?: string[]; selectedKey?: string | null;
    onToggle?: (key: string, expanded: boolean) => void; onSelect?: (key: string) => void;
    onOpenConversation?: (key: string) => void;
    scope: PaneScope; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: 'ready' | 'loading' | 'partial' | 'unavailable';
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (id: string) => void;
    onOpenDossier?: (id: string) => void; onRetry?: () => void;
  };
  let { layout, drawerOpen = true, onDrawerClose, nodes, expanded = [], selectedKey = null, onToggle, onSelect,
    onOpenConversation, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();
  // Owner 01/12: the activity share defaults to 30 % of the pane height and is
  // resizable by pointer and keyboard between 20 % and 50 %. The value rides
  // the `--pane-split` custom property; the height formula and clamp live in
  // the stylesheet below, so no inline sizing declaration is needed.
  let split = $state(loadSplit());

  let paneEl: HTMLElement | undefined = $state();
  let drag: { top: number; height: number; initial: number; id: number } | null = null;
  function onSplitKeyDown(event: KeyboardEvent): void {
    let next: number | null = null;
    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') next = split + PANE_SPLIT_STEP;
    else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') next = split - PANE_SPLIT_STEP;
    else if (event.key === 'Home') next = PANE_SPLIT_MIN;
    else if (event.key === 'End') next = PANE_SPLIT_MAX;
    else return;
    event.preventDefault();
    split = clampSplit(next);
    saveSplit(split);
  }
  function onSplitPointerDown(event: PointerEvent): void {
    const rect = paneEl?.getBoundingClientRect();
    if (rect === undefined || rect.height <= 0) return;
    if (drag || event.button > 0) return;
    // Preserve the offset between the finger and the boundary of the activity zone.
    drag = { top: event.clientY - rect.height * (1 - split / 100), height: rect.height, initial: split, id: event.pointerId };
    (event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }
  function onSplitPointerMove(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    split = splitFromPointer(event.clientY, drag.top, drag.height);
  }
  function onSplitPointerUp(event: PointerEvent): void {
    if (!drag || drag.id !== event.pointerId) return;
    if (event.type === 'pointercancel') split = drag.initial;
    else if (drag.initial !== split) saveSplit(split);
    drag = null;
    try { (event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId); } catch { /* capture already released */ }
  }
</script>

{#snippet tree()}
  <div data-zone="tree" class="paneTree">
    <PaneTree {nodes} {expanded} {selectedKey} {onToggle} {onSelect} {onOpenConversation} />
  </div>
{/snippet}
{#snippet activity()}
  <div data-zone="activity" class="paneActivity">
    <PaneActivity {scope} {scopeLabel} {activeTab} {decisions} {tracking} {sourceState} {onTabChange} {onAnswer} {onOpenDossier} {onRetry} />
  </div>
{/snippet}
{#snippet chrome()}
  <PanelStack shape="split-primary" primary="portfolios" label="Portfolios">
    <PanelSection id="portfolios" label="Portfolios">
      {@render tree()}
    </PanelSection>
  </PanelStack>
{/snippet}
{#snippet paneFooter()}
  <div role="separator" tabindex="0" aria-orientation="horizontal" aria-label="Redimensionner la zone d'activité"
    aria-valuemin={PANE_SPLIT_MIN} aria-valuemax={PANE_SPLIT_MAX} aria-valuenow={split} class="paneSplit"
    onkeydown={onSplitKeyDown} onpointerdown={onSplitPointerDown} onpointermove={onSplitPointerMove} onpointerup={onSplitPointerUp} onpointercancel={onSplitPointerUp}></div>
  {@render activity()}
{/snippet}

{#if layout === 'drawer'}
  <!-- Bounded overlay: the qualified DS Drawer `contained` surface keeps the backdrop
    inside this positioned pane (no private-DOM reach). Fullscreen uses rail chrome;
    the host places it beside the conversation (F9 deferral, recorded in the PR #1104 body). -->
  <div data-layout="drawer" class="pane" bind:this={paneEl} style:--pane-split={split}>
    <Drawer open={drawerOpen} contained side="left" title="Portfolios" onclose={() => onDrawerClose?.()}>
      {#snippet children()}
        <NavShell variant="rail" label="Portfolio pane">
          {#snippet children()}
            {@render chrome()}
          {/snippet}
          {#snippet footer()}
            {@render paneFooter()}
          {/snippet}
        </NavShell>
      {/snippet}
    </Drawer>
  </div>
{:else}
  <div data-layout={layout} class="pane" bind:this={paneEl} style:--pane-split={split}>
    <NavShell variant="rail" title="Portfolios" label="Portfolio pane">
      {#snippet children()}
        {@render chrome()}
      {/snippet}
      {#snippet footer()}
        {@render paneFooter()}
      {/snippet}
    </NavShell>
  </div>
{/if}

<style>
  /* Owner 01/12: the activity zone keeps 30% of the pane height by default and
    resizes between 20% and 50% via the separator (pointer and keyboard). Sizing
    lives here (never inline) against this positioned container, so every layout
    (rail, bounded drawer, fullscreen) shares the same split. The tree and
    activity keep independent scroll; the separator is a clean full-width bar
    that cannot overflow the pane. */
  .pane { position: relative; overflow: hidden; height: 100%; container-type: size; }
  .paneTree { min-height: 0; overflow-y: auto; }
  .paneActivity { height: calc(clamp(20, var(--pane-split, 30), 50) * 1cqh); min-height: 0; overflow-y: auto; }
  .paneSplit {
    flex: none; block-size: 44px; display: grid; place-items: center; min-inline-size: 0; cursor: row-resize; touch-action: none;
    background: transparent; border-block-start: 1px solid var(--st-semantic-border-subtle, #e5e7eb);
  }
  .paneSplit::before { content: ''; width: 2.5rem; height: 4px; border-radius: 2px; background: var(--st-semantic-border-strong); }
  .paneSplit:focus-visible {
    outline: 2px solid var(--st-semantic-action-primary, #2563eb); outline-offset: -2px;
  }
</style>
