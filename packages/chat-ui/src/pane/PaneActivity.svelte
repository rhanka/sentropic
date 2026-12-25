<script lang="ts">
  import { ScopePanel } from '@sentropic/design-system-svelte';
  import { scopeKey } from './types.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  import type { PaneWords } from './props.js';

  export type PaneActivityState = 'ready' | 'loading' | 'partial' | 'unavailable';
  type Props = {
    words?: PaneWords; scope: PaneScope | null; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: PaneActivityState;
    onTabChange?: (tab: ActiveTab) => void;
    onAnswer?: (decisionId: string) => void; onOpenDossier?: (decisionId: string) => void; onRetry?: () => void;
  };
  let { words, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();

  const ref = $derived({
    kind: scope?.kind ?? 'agent' as const,
    id: scope ? scopeKey(scope) : '',
    label: scopeLabel,
  });
  const finished = (row: PaneRow) => row.state === 'done' || row.state === 'cancelled';
  const done = $derived(tracking.filter(finished));
  let showFinished = $state(false);
  $effect(() => { ref.id; activeTab; showFinished = false; });

  const panelDecisions = $derived(decisions.map(({ id, title, impact }) => ({
    id, title, severity: impact === 'blocking' ? 'blocking' as const : 'awaiting' as const,
  })));
  const panelTracking = $derived(tracking.filter(row => showFinished || !finished(row))
    .map(({ id, title, state }) => ({ id, title, state: state ?? '' })));

  // ScopePanel 0.56/0.74 own the markup, but do not expose labels or per-row
  // action availability. Adapt those semantics on the existing controls.
  const id = $props.id();
  let panelHost: HTMLDivElement;
  function selectTab(event: KeyboardEvent) {
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
    const next = event.key === "Home" ? "decisions" : event.key === "End" ? "tracking"
      : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (activeTab === "decisions" ? "tracking" : "decisions") : null;
    if (!next) return;
    event.preventDefault();
    panelHost.ownerDocument.getElementById(id + "-" + next)?.focus();
    onTabChange?.(next);
  }
  $effect(() => {
    activeTab; sourceState; ref.id; panelDecisions; panelTracking;
    const tabs = panelHost.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (words && tabs.length === 2) {
      tabs[0].textContent = words.decisions;
      tabs[1].textContent = words.tracking;
    }
    const tabPanel = panelHost.querySelector<HTMLElement>('[role="tabpanel"]');
    if (tabPanel) {
      tabPanel.id = id + "-panel";
      tabPanel.setAttribute("aria-labelledby", id + "-" + activeTab);
    }
    tabs.forEach((tab, index) => {
      const key = index === 0 ? "decisions" : "tracking";
      tab.id = id + "-" + key;
      tab.tabIndex = key === activeTab ? 0 : -1;
      tab.setAttribute("aria-controls", id + "-panel");
    });
    const unavailable = panelHost.querySelector('.st-scopePanel__unavailable');
    if (unavailable) {
      unavailable.setAttribute('role', 'status');
      if (words) unavailable.textContent = activeTab === 'decisions' ? words.decisionsUnavailable : words.trackingUnavailable;
    }
    panelHost.querySelectorAll('.st-scopePanel__decision').forEach((element, index) => {
      const qualified = decisions[index]?.impact !== 'undetermined';
      element.querySelector<HTMLElement>('.st-scopePanel__severity')!.hidden = !qualified;
      const answer = element.querySelector<HTMLButtonElement>('.st-scopePanel__answer')!;
      answer.hidden = answer.disabled = !qualified || !onAnswer;
      const dossier = element.querySelector<HTMLButtonElement>('.st-scopePanel__dossier')!;
      dossier.hidden = dossier.disabled = !onOpenDossier;
    });
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions (delegated navigation for the DS tabs) -->
<div bind:this={panelHost} class="activity" class:noScope={!scopeLabel} class:partial={sourceState === "partial"} onkeydown={selectTab} aria-busy={sourceState === 'loading'}>
  {#if sourceState === 'loading'}
    <p role="status">Chargement des éléments…</p>
  {:else}
    {#if sourceState === 'partial'}
      <p role="status">Couverture partielle — certaines sources sont indisponibles.
        {#if onRetry}<button type="button" onclick={onRetry}>Réessayer</button>{/if}
      </p>
    {/if}
    {#key ref.id}
      <ScopePanel scope={ref} {activeTab} decisions={panelDecisions} tracking={panelTracking}
        sourceState={sourceState === 'unavailable' ? 'unavailable' : 'ready'}
        {onTabChange} {onAnswer} {onOpenDossier} />
    {/key}
    {#if activeTab === 'tracking' && sourceState !== 'unavailable' && done.length}
      <button type="button" aria-expanded={showFinished} onclick={() => showFinished = !showFinished}>
        {done.length} faits ou annulés
      </button>
    {/if}
  {/if}
</div>

<style>
  .activity { padding: var(--st-spacing-2, .5rem) var(--st-spacing-3, .75rem); }
  .noScope :global(.st-scopePanel__scope), .partial :global(.st-scopePanel__empty),
  .activity :global([hidden]) { display: none; }
  .activity :global(.st-tabs__tab), .activity button { min-inline-size: 44px; min-block-size: 44px; }
</style>
