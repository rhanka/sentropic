<script lang="ts">
  import { Badge, ScopePanel } from '@sentropic/design-system-svelte';
  import type { PaneWords } from './props.js';
  import { decisionSignal } from './tree.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  /**
   * Pane read model (DESIGN state section). `loading` and `partial` are pane-owned
   * chrome: DS ScopePanel only accepts `ready | unavailable` (F7 DS gap,
   * recorded in the PR #1104 body), so this component maps loading/partial onto
   * `ready` and announces the coverage itself. While `loading`, the panel content
   * is cleared (no stale rows, no live answer actions) and the region is marked
   * busy; the controller owns refetching, this component owns the busy/clear state.
   */
  export type PaneActivityState = 'ready' | 'loading' | 'partial' | 'unavailable';
  type Props = {
    words?: PaneWords; scope: PaneScope | null; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: PaneActivityState;
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (decisionId: string) => void;
    onOpenDossier?: (decisionId: string) => void; onRetry?: () => void;
  };
  let { words, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready', onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();
  const ref = $derived(scope === null ? { kind: 'agent' as const, id: '' } : scope.kind === 'portfolio'
    ? { kind: 'portfolio' as const, id: scope.portfolioUlid }
    : scope.kind === 'workspace'
      ? { kind: 'workspace' as const, id: `${scope.tenantId}/${scope.workspaceId}` }
      : { kind: 'agent' as const, id: `${scope.tenantId}/${scope.workspaceId}/${scope.agentRef}` });
  // ScopePanel only marks qualified decisions: unqualified rows stay out of the answer list.
  const qualified = $derived(decisions.flatMap((r) => {
    const severity = decisionSignal(r.impact);
    return severity === null ? [] : [{ id: r.id, title: r.title, context: r.context, severity }];
  }));
  // F7: undetermined rows are still listed (readable dossier, no answer action).
  // DS ScopeDecision has no undetermined severity, so they render here.
  const unqualified = $derived(decisions.filter((r) => decisionSignal(r.impact) === null));
  const tracks = $derived(tracking.map((r) => ({ id: r.id, title: r.title, context: r.context, sign: r.sign, state: r.state ?? (words ? "" : "open") })));
  // Owner 01/12: done/cancelled tracking hides by default under an expandable
  // group; only open items reach the DS panel. Every other state (including
  // absent) stays visible.
  const openTracks = $derived(tracks.filter((r) => r.state !== 'done' && r.state !== 'cancelled'));
  const finishedTracks = $derived(tracking.filter((r) => r.state === 'done' || r.state === 'cancelled'));
  let showFinished = $state(false);
  // A new scope or tab starts folded again.
  $effect(() => {
    scope; activeTab;
    showFinished = false;
  });
  const forPanel = $derived(sourceState === 'unavailable' ? 'unavailable' as const : 'ready' as const);
  const id = $props.id();
  let panelHost: HTMLDivElement;
  function selectTab(event: KeyboardEvent) {
    if (!words || !(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
    const next = event.key === "Home" ? "decisions" : event.key === "End" ? "tracking"
      : event.key === "ArrowLeft" || event.key === "ArrowRight" ? (activeTab === "decisions" ? "tracking" : "decisions") : null;
    if (!next) return;
    event.preventDefault();
    panelHost.ownerDocument.getElementById(id + "-" + next)?.focus();
    onTabChange?.(next);
  }
  $effect(() => {
    if (!words) return;
    activeTab; sourceState; ref.id; qualified; openTracks;
    const tabs = panelHost.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    if (words && tabs.length === 2) {
      tabs[0].textContent = words.decisions;
      tabs[1].textContent = words.tracking;
    }
    const empty = panelHost.querySelector<HTMLElement>('.st-scopePanel__empty');
    if (empty) empty.hidden = sourceState === 'partial';
    const heading = panelHost.querySelector('.st-scopePanel__listTitle');
    if (heading) heading.textContent = words.decisions;
    if (words.activityTabs) panelHost.querySelector('[role="tablist"]')?.setAttribute('aria-label', words.activityTabs);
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
    for (const [selector, handler] of [
      ['.st-scopePanel__answer', onAnswer],
      ['.st-scopePanel__dossier', onOpenDossier],
    ] as const) {
      panelHost.querySelectorAll<HTMLButtonElement>(selector).forEach(button => {
        button.disabled = !handler;
        button.hidden = !handler && !button.classList.contains("st-scopePanel__line");
      });
    }
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions (delegated DS tab navigation for Remote) -->
<div bind:this={panelHost} class:remote={Boolean(words)} class:noScope={!scopeLabel && Boolean(words)} onkeydown={selectTab} aria-busy={sourceState === 'loading'}>
  {#if sourceState === 'loading'}
    <p role="status">Chargement des éléments…</p>
  {:else}
    {#if sourceState === 'partial'}
      <p role="status">Couverture partielle — certaines sources sont indisponibles.
        {#if !words || onRetry}<button type="button" onclick={() => onRetry?.()}>Réessayer</button>{/if}
      </p>
    {/if}
    {#key words ? ref.id : ''}
      <ScopePanel {words} scope={{ ...ref, label: scopeLabel }} {activeTab} decisions={qualified} tracking={openTracks} sourceState={forPanel} decisionLabels={words?.signLabels} onTabChange={(t) => onTabChange?.(t)} onAnswer={(id) => onAnswer?.(id)} onOpenDossier={(id) => onOpenDossier?.(id)} />
    {/key}
    {#if activeTab === 'tracking' && sourceState !== 'unavailable' && finishedTracks.length > 0}
      <section class="paneDone" aria-label="Éléments faits ou annulés">
        <button type="button" aria-expanded={showFinished} aria-controls="pane-done-list" onclick={() => (showFinished = !showFinished)}>{finishedTracks.length} faits ou annulés</button>
        {#if showFinished}
          <ul id="pane-done-list">
            {#each finishedTracks as row (row.id)}
              <li>
                <span>{row.title}</span>
                <Badge tone="neutral">{row.state}</Badge>
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    {/if}
    {#if activeTab === 'decisions' && sourceState !== 'unavailable' && unqualified.length > 0}
      <section aria-label="Décisions sans qualification">
        <h4>Sans qualification</h4>
        <ul>
          {#each unqualified as row (row.id)}
            <li>
              <span>{row.title}</span>
              {#if !words || onOpenDossier}<button type="button" aria-label={`Ouvrir le dossier « ${row.title} »`} onclick={() => onOpenDossier?.(row.id)}>Dossier</button>{/if}
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  {/if}
</div>

<style>
  .remote { padding: var(--st-spacing-2, .5rem) var(--st-spacing-3, .75rem); }
  .noScope :global(.st-scopePanel__scope), .remote :global([hidden]) { display: none; }
  .remote :global(.st-tabs__tab), .remote button { min-inline-size: 44px; min-block-size: 44px; }
</style>
