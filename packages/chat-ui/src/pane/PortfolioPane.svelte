<script lang="ts">
  import { Drawer, NavShell, PanelSection, PanelStack } from '@sentropic/design-system-svelte';
  import PaneActivity from './PaneActivity.svelte';
  import PaneTree from './PaneTree.svelte';
  import { PANE_SPLIT_MAX, PANE_SPLIT_MIN, PANE_SPLIT_STEP, clampSplit, loadSplit, saveSplit, splitFromPointer } from './split.js';
  import type { PortfolioPaneProps } from './props.js';
  let { layout, drawerOpen = true, onDrawerClose, nodes, expanded = [], selectedKey = null, onToggle, onSelect,
    onOpenConversation, openOnActivate, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    words, emptyLabel, legend, omittedLabel, onTabChange, onAnswer, onOpenDossier, onRetry }: PortfolioPaneProps = $props();
  const title = $derived(words?.title ?? 'Portfolios');
  const label = $derived(words?.navigation ?? 'Portfolio pane');
  // Owner 01/12: the activity share defaults to 30 % of the pane height and is
  // resizable by pointer and keyboard between 20 % and 50 %. The value rides
  // the `--pane-split` custom property; the height formula and clamp live in
  // the stylesheet below, so no inline sizing declaration is needed.
  const activityId = $props.id();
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
    {#if !nodes.length && emptyLabel}<p>{emptyLabel}</p>{/if}
    <PaneTree {words} {nodes} {expanded} {selectedKey} {onToggle} {onSelect} {onOpenConversation} {openOnActivate} />
    {#if omittedLabel}<p>{omittedLabel}</p>{/if}
    {#if legend}<p class="st-chatSessionList__legend">{legend}</p>{/if}
  </div>
{/snippet}
{#snippet activity()}
  <div id={activityId} data-zone="activity" class="paneActivity">
    <PaneActivity {words} {scope} {scopeLabel} {activeTab} {decisions} {tracking} {sourceState} {onTabChange} {onAnswer} {onOpenDossier} {onRetry} />
  </div>
{/snippet}
{#snippet chrome()}
  {#if words}
    {@render tree()}
  {:else}
    <PanelStack shape="split-primary" primary="portfolios" label="Portfolios">
      <PanelSection id="portfolios" label="Portfolios">
        {@render tree()}
      </PanelSection>
    </PanelStack>
  {/if}
{/snippet}
{#snippet paneFooter()}
  <!-- A focusable ARIA window splitter is interactive and reports the size of the region it controls. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (WAI-ARIA window splitter pattern) -->
  <div role="separator" aria-controls={activityId} aria-valuetext={split + '%'} tabindex="0" aria-orientation="horizontal" aria-label={words?.resize ?? "Redimensionner la zone d'activité"}
    aria-valuemin={PANE_SPLIT_MIN} aria-valuemax={PANE_SPLIT_MAX} aria-valuenow={split} class="paneSplit"
    onkeydown={onSplitKeyDown} onpointerdown={onSplitPointerDown} onpointermove={onSplitPointerMove} onpointerup={onSplitPointerUp} onpointercancel={onSplitPointerUp}></div>
  {@render activity()}
{/snippet}

{#if layout === 'drawer'}
  <!-- Bounded overlay: the qualified DS Drawer `contained` surface keeps the backdrop
    inside this positioned pane (no private-DOM reach). Fullscreen uses rail chrome;
    the host places it beside the conversation (F9 deferral, recorded in the PR #1104 body). -->
  <div data-layout="drawer" class="pane" class:remote={Boolean(words)} bind:this={paneEl} style:--pane-split={split}>
    <Drawer open={drawerOpen} contained side="left" {title} onclose={() => onDrawerClose?.()}>
      {#snippet children()}
        <NavShell variant="rail" {label}>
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
  <div data-layout={layout} class="pane" class:remote={Boolean(words)} bind:this={paneEl} style:--pane-split={split}>
    <NavShell variant="rail" {title} {label}>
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
  .remote { --st-component-navShell-width: 100%; }
  .remote :global(.st-navShell--rail) {
    box-sizing: border-box; padding: 0; grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr) auto;
    border: none; background: transparent;
  }
  .remote :global(.st-navShell__body) { grid-row: 2; padding: 0; overflow: hidden; }
  .remote :global(.st-navShell__footer) { grid-row: 3; margin: 0; padding: 0; border: none; min-width: 0; }
  .paneTree { min-height: 0; overflow-y: auto; }
  .remote .paneTree { flex: 1; overscroll-behavior: contain; }
  .paneTree p { margin: 0; padding: .625rem .75rem; font-size: .8125rem; color: var(--st-semantic-text-secondary); overflow-wrap: anywhere; }
  .paneActivity { height: calc(clamp(20, var(--pane-split, 30), 50) * 1cqh); min-height: 0; overflow-y: auto; }
  .remote .paneActivity { overscroll-behavior: contain; }
  .paneSplit {
    flex: none; block-size: .75rem; min-inline-size: 0; cursor: row-resize; touch-action: none;
    background: transparent; border-block-start: 1px solid var(--st-semantic-border-subtle, #e5e7eb);
  }
  .remote .paneSplit { block-size: 44px; display: grid; place-items: center; }
  .remote .paneSplit::before { content: ''; width: 2.5rem; height: 4px; border-radius: 2px; background: var(--st-semantic-border-strong); }
  .paneSplit:focus-visible {
    outline: 2px solid var(--st-semantic-action-primary, #2563eb); outline-offset: -2px;
  }
</style>
