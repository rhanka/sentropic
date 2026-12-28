<script lang="ts">
  import { tick, untrack } from 'svelte';
  import SquarePen from '@lucide/svelte/icons/square-pen';
  import Search from '@lucide/svelte/icons/search';
  import PanelLeftClose from '@lucide/svelte/icons/panel-left-close';
  import X from '@lucide/svelte/icons/x';
  import { Drawer, NavShell, PanelSection, PanelStack, Switch, OverflowMenu, Input } from '@sentropic/design-system-svelte';
  import PaneActivity from './PaneActivity.svelte';
  import PaneTree from './PaneTree.svelte';
  import { PANE_SPLIT_MAX, PANE_SPLIT_MIN, PANE_SPLIT_STEP, clampSplit, loadSplit, saveSplit, splitFromPointer } from './split.js';
  import type { PortfolioPaneProps } from './props.js';
  let { layout, answerPanel, splitStorage, openSections = $bindable(['portfolios', 'activity']), onClose, onNew, onSearch, onExpandAll, onInactive, showInactive, drawerOpen = true, onDrawerClose, nodes, expanded = [], selectedKey = null, onToggle, onSelect,
    onOpenConversation, openOnActivate, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    words, emptyLabel, legend, omittedLabel, onTabChange, onAnswer, onOpenDossier, onRetry }: PortfolioPaneProps = $props();
  const title = $derived(words?.title ?? 'Portfolios');
  const label = $derived(words?.navigation ?? 'Portfolio pane');
  // Owner 01/12: the activity share defaults to 30 % of the pane height and is
  // resizable by pointer and keyboard between 20 % and 50 %. The value rides
  // the `--pane-split` custom property; the height formula and clamp live in
  // the stylesheet below, so no inline sizing declaration is needed.
  const activityId = $props.id();
  let split = $state(untrack(() => loadSplit(splitStorage)));
  const divided = $derived(openSections.includes('portfolios') && openSections.includes('activity'));
  let portfolios = $state<{ focus(): void }>();
  let activitySection = $state<{ focus(): void }>();

  export async function focusSection(target: 'portfolios' | 'activity' | 'search') {
    const id = target === 'search' ? 'portfolios' : target;
    if (!openSections.includes(id)) openSections = [...openSections, id];
    if (target === 'search') searching = true;
    await tick();
    if (target === 'search') paneEl?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
    else (id === 'activity' ? activitySection : portfolios)?.focus();
  }

  let searching = $state(false);
  let query = $state('');
  $effect(() => {
    if (layout === 'drawer' && !drawerOpen) {
      if (query) onSearch?.('');
      searching = false;
      query = '';
    }
  });
  function changeSearch() {
    if (!searching) void focusSection('search');
    else { searching = false; query = ''; onSearch?.(''); void tick().then(() => paneEl?.querySelector<HTMLButtonElement>("button.search")?.focus()); }
  }
  let treeScroll = 0;
  function restoreTree(element: HTMLElement) {
    void tick().then(() => { element.scrollTop = treeScroll; });
  }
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
    saveSplit(split, splitStorage);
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
    else if (drag.initial !== split) saveSplit(split, splitStorage);
    drag = null;
    try { (event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId); } catch { /* capture already released */ }
  }
</script>

{#snippet tools()}
  {#if words && onClose}
    <div class="actions">
      {#if searching}
        <Input size="sm" type="search" aria-label={words.search} placeholder={words.search} bind:value={query}
          oninput={(event) => onSearch?.(event.currentTarget.value)}
          onkeydown={(event) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); changeSearch(); } }} />
        <button class="end" type="button" onclick={changeSearch} aria-label={words.close}><X size={16}/></button>
      {:else}
        {#if onNew}<button type="button" onclick={onNew}><SquarePen size={15}/>{words.newSession}</button>{/if}
        {#if onSearch}<button class="search" type="button" onclick={changeSearch}><Search size={15}/>{words.search}</button>{/if}
        <button class="end" type="button" onclick={onClose} title={words.close} aria-label={words.close}><PanelLeftClose size={17}/></button>
      {/if}
    </div>
  {/if}
{/snippet}
{#snippet tree()}
  <div data-zone="tree" use:restoreTree onscroll={e=>treeScroll=e.currentTarget.scrollTop} class="paneTree">
    {#if !nodes.length && emptyLabel}<p>{emptyLabel}</p>{/if}
    <PaneTree {words} {nodes} {expanded} {selectedKey} {onToggle} {onSelect} {onOpenConversation} {openOnActivate} />
    {#if omittedLabel}<p>{omittedLabel}</p>{/if}
    {#if legend}<p class="st-chatSessionList__legend">{legend}</p>{/if}
  </div>
  {#if onInactive && words?.inactive}
    <div class="inactive"><Switch label={words.inactive} checked={showInactive} onchange={event => onInactive?.(event.currentTarget.checked)} /></div>
  {/if}
{/snippet}
{#snippet activity()}
  <div id={activityId} data-zone="activity" class="paneActivity" class:reply={!!answerPanel}>
    {#if answerPanel}{@render answerPanel()}{:else}
    <PaneActivity {words} {scope} {scopeLabel} {activeTab} {decisions} {tracking} {sourceState} {onTabChange} {onAnswer} {onOpenDossier} {onRetry} />
    {/if}
  </div>
{/snippet}
{#snippet chrome()}
  {#if words}
    {@render tools()}
    <PanelStack shape="independent" banded bind:openSections {label}>
      <PanelSection compact id="portfolios" label={title} bind:this={portfolios}>
        {#snippet actions()}
          {#if onExpandAll && words}
            <OverflowMenu label={title} triggerLabel={words.more} dense
              items={[{label:words.expandAll ?? 'Expand all',value:'all'},{label:words.collapseAll ?? 'Collapse all',value:'none'}]}
              onselect={value => { if (value === 'all') void focusSection('portfolios'); onExpandAll?.(value === 'all'); }} />
          {/if}
        {/snippet}
        {@render tree()}
      </PanelSection>
      {#if divided}{@render splitter()}{/if}
      <PanelSection compact id="activity" label={words.activityTabs ?? words.decisions + ' / ' + words.tracking}
        bind:this={activitySection} basis={divided ? (answerPanel ? 'min(56cqh, 29rem)' : split + 'cqh') : undefined}>
        {@render activity()}
      </PanelSection>
    </PanelStack>
  {:else}
    <PanelStack shape="split-primary" primary="portfolios" label="Portfolios">
      <PanelSection id="portfolios" label="Portfolios">
        {@render tree()}
      </PanelSection>
    </PanelStack>
  {/if}
{/snippet}
{#snippet splitter()}
  <!-- A focusable ARIA window splitter is interactive and reports the size of the region it controls. -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (WAI-ARIA window splitter pattern) -->
  <div role="separator" aria-controls={activityId} aria-valuetext={split + '%'} tabindex="0" aria-orientation="horizontal" aria-label={words?.resize ?? "Redimensionner la zone d'activité"}
    aria-valuemin={PANE_SPLIT_MIN} aria-valuemax={PANE_SPLIT_MAX} aria-valuenow={split} class="paneSplit"
    onkeydown={onSplitKeyDown} onpointerdown={onSplitPointerDown} onpointermove={onSplitPointerMove} onpointerup={onSplitPointerUp} onpointercancel={onSplitPointerUp}></div>
{/snippet}
{#snippet paneFooter()}
  {@render splitter()}
  {@render activity()}
{/snippet}
{#snippet navigation()}
  <NavShell variant="rail" title={onClose || layout === 'drawer' ? undefined : title} {label}
    flush={!!words} footer={words ? undefined : paneFooter}>
    {@render chrome()}
  </NavShell>
{/snippet}

{#if layout === 'drawer'}
  <!-- Bounded overlay: the qualified DS Drawer `contained` surface keeps the backdrop
    inside this positioned pane (no private-DOM reach). Fullscreen uses rail chrome;
    the host places it beside the conversation (F9 deferral, recorded in the PR #1104 body). -->
  <div data-layout="drawer" class="pane" class:remote={Boolean(words)} bind:this={paneEl} style:--pane-split={split}>
    <Drawer open={drawerOpen} fullBleed={!!onClose} contained side="left" {title} onclose={() => onDrawerClose?.()}>
      {@render navigation()}
    </Drawer>
  </div>
{:else}
  <div data-layout={layout} class="pane" class:remote={Boolean(words)} bind:this={paneEl} style:--pane-split={split}>
    {@render navigation()}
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
  .remote {
    --st-component-navShell-width: 100%;
    --st-component-drawer-width: min(24rem, calc(100vw - 26px));
    --st-component-drawer-surface: var(--st-semantic-surface-subtle);
  }
  .remote:not([data-layout=drawer]) { background: var(--st-semantic-surface-subtle); }
  .actions { display:flex; align-items:center; flex:none; }
  .actions { height: 47px; padding: 0 10px; gap: 4px; border-bottom: 1px solid var(--st-semantic-border-subtle); }
  .actions button {
    display:inline-flex; align-items:center; border:0; background:transparent; color:inherit;
    gap:6px; padding:5px 7px; min-height: 30px; cursor:pointer;
    font: 560 .84375rem/1.4 var(--st-font-sans);
  }
  .actions button:hover { background:var(--st-component-selectableRow-hoverBackground); }
  .actions button:focus-visible { outline: 2px solid var(--st-semantic-border-interactive); }
  .actions button :global(svg) { color:var(--st-semantic-text-secondary); }
  .actions .end { margin-left:auto; padding-inline:5.5px; }
  .inactive { display: flex; align-items: center; flex: none; padding: 6px 12px; }
  .inactive :global(.st-switch) { cursor: pointer; gap: 8px; }
  .inactive :global(.st-switch__label) { font-size: .875rem; }
  .actions :global(.st-field) { flex:1; min-width: 0; }
  .paneTree { min-height: 0; overflow-y: auto; }
  .remote .paneTree { flex: 1; overscroll-behavior: contain; }
  .paneTree p { margin: 0; padding: .625rem .75rem; font-size: .8125rem; color: var(--st-semantic-text-secondary); overflow-wrap: anywhere; }
  .paneActivity { height: calc(clamp(20, var(--pane-split, 30), 50) * 1cqh); min-height: 0; overflow-y: auto; }
  .remote .paneActivity { flex: 1; height: auto; overscroll-behavior: contain; }
  .paneActivity.reply { height: min(56cqh, 29rem); padding: 0 10px 12px; }
  .paneSplit {
    flex: none; block-size: .75rem; min-inline-size: 0; cursor: row-resize; touch-action: none;
    background: transparent; border-block-start: 1px solid var(--st-semantic-border-subtle, #e5e7eb);
  }
  .remote .paneSplit { block-size: 14px; display: grid; place-items: center; }
  .remote .paneSplit::before { content: ''; width: 2rem; height: 3px; border-radius: 2px; background: var(--st-semantic-border-strong); }
  .paneSplit:focus-visible {
    outline: 2px solid var(--st-semantic-action-primary, #2563eb); outline-offset: -2px;
  }
</style>
