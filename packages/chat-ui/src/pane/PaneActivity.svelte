<script lang="ts">
  import { Badge, ScopePanel } from '@sentropic/design-system-svelte';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  /**
   * Pane read model (DESIGN state section). `loading` and `partial` are pane-owned
   * chrome: DS ScopePanel 0.56.0 only accepts `ready | unavailable` (F7 DS gap,
   * recorded in the PR #1104 body), so this component maps loading/partial onto
   * `ready` and announces the coverage itself. While `loading`, the panel content
   * is cleared (no stale rows, no live answer actions) and the region is marked
   * busy; the controller owns refetching, this component owns the busy/clear state.
   */
  export type PaneActivityState = 'ready' | 'loading' | 'partial' | 'unavailable';
  type Props = {
    scope: PaneScope; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: PaneActivityState;
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (decisionId: string) => void;
    onOpenDossier?: (decisionId: string) => void; onRetry?: () => void;
  };
  let { scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready', onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();
  const ref = $derived(scope.kind === 'portfolio'
    ? { kind: 'portfolio' as const, id: scope.portfolioUlid }
    : scope.kind === 'workspace'
      ? { kind: 'workspace' as const, id: `${scope.tenantId}/${scope.workspaceId}` }
      : { kind: 'agent' as const, id: `${scope.tenantId}/${scope.workspaceId}/${scope.agentRef}` });
  // ScopePanel only marks qualified decisions: unqualified rows stay out of the answer list.
  const qualified = $derived(decisions
    .filter((r) => r.impact === 'blocking' || r.impact === 'awaited')
    .map((r) => ({ id: r.id, title: r.title, severity: (r.impact === 'blocking' ? 'blocking' : 'awaiting') as 'blocking' | 'awaiting' })));
  // F7: undetermined rows are still listed (readable dossier, no answer action).
  // DS ScopeDecision 0.56.0 has no undetermined severity, so they render here.
  const unqualified = $derived(decisions.filter((r) => r.impact !== 'blocking' && r.impact !== 'awaited'));
  const tracks = $derived(tracking.map((r) => ({ id: r.id, title: r.title, state: r.state ?? 'open' })));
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
</script>

<div aria-busy={sourceState === 'loading'}>
  {#if sourceState === 'loading'}
    <p role="status">Chargement des éléments…</p>
  {:else}
    {#if sourceState === 'partial'}
      <p role="status">Couverture partielle — certaines sources sont indisponibles.
        <button type="button" onclick={() => onRetry?.()}>Réessayer</button>
      </p>
    {/if}
    <ScopePanel scope={{ ...ref, label: scopeLabel }} {activeTab} decisions={qualified} tracking={openTracks} sourceState={forPanel} onTabChange={(t) => onTabChange?.(t)} onAnswer={(id) => onAnswer?.(id)} onOpenDossier={(id) => onOpenDossier?.(id)} />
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
              <button type="button" aria-label={`Ouvrir le dossier « ${row.title} »`} onclick={() => onOpenDossier?.(row.id)}>Dossier</button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}
  {/if}
</div>
