<script lang="ts">
  import { Badge } from '@sentropic/design-system-svelte';
  import { scopeKey } from './types.js';
  import type { ActiveTab, PaneRow, PaneScope } from './types.js';
  import type { PaneWords } from './props.js';

  export type PaneActivityState = 'ready' | 'loading' | 'partial' | 'unavailable';
  type Props = {
    words?: PaneWords; scope: PaneScope | null; scopeLabel: string; activeTab: ActiveTab;
    decisions: PaneRow[]; tracking: PaneRow[]; sourceState?: PaneActivityState;
    onTabChange?: (tab: ActiveTab) => void; onAnswer?: (decisionId: string) => void;
    onOpenDossier?: (decisionId: string) => void; onRetry?: () => void;
  };
  let { words, scope, scopeLabel, activeTab, decisions, tracking, sourceState = 'ready',
    onTabChange, onAnswer, onOpenDossier, onRetry }: Props = $props();
  const id = $props.id();
  const tabs: ActiveTab[] = ['decisions', 'tracking'];
  const current = $derived(activeTab === 'decisions' ? decisions : tracking);
  const finished = (row: PaneRow) => activeTab === 'tracking' && (row.state === 'done' || row.state === 'cancelled');
  const done = $derived(current.filter(finished));
  const visible = $derived(current.filter(row => !finished(row)));
  const kind = $derived(scope ? { portfolio: 'Portfolio', workspace: 'Workspace', agent: 'Agent' }[scope.kind] : '');
  let showFinished = $state(false);
  let panel: HTMLElement;
  let tablist: HTMLElement;
  let answered = $state<{ id: string; selection: string | null }>();
  const selected = $derived(scope && scopeKey(scope));
  $effect(() => { selected; activeTab; showFinished = false; });
  $effect(() => {
    if (!answered) return;
    if (selected !== answered.selection || activeTab !== 'decisions') { answered = undefined; return; }
    if (decisions.some(row => row.id === answered?.id)) return;
    answered = undefined;
    (panel.querySelector<HTMLButtonElement>('[data-answer]') ??
      tablist.querySelector<HTMLButtonElement>('[aria-selected=true]'))?.focus();
  });
  function switchTab(event: KeyboardEvent) {
    const next = event.key === 'Home' ? 'decisions' : event.key === 'End' ? 'tracking'
      : ['ArrowLeft', 'ArrowRight'].includes(event.key) ? tabs.find(tab => tab !== activeTab) : undefined;
    if (!next) return;
    event.preventDefault();
    tablist.querySelectorAll('button')[tabs.indexOf(next)].focus();
    onTabChange?.(next);
  }
</script>

<div aria-busy={sourceState === 'loading'}>
  {#if scopeLabel}<h3>{scopeLabel}</h3>{/if}
  <div role="tablist" bind:this={tablist} aria-label={scopeLabel || words?.navigation || 'Portfolios'}>
    {#each tabs as tab}
      <button type="button" role="tab" onkeydown={switchTab} id={id + tab} aria-selected={tab === activeTab} tabindex={tab === activeTab ? 0 : -1}
        aria-controls={id} onclick={() => onTabChange?.(tab)}>{words?.[tab] ?? (tab === 'decisions' ? 'Décisions' : 'Tracking')}</button>
    {/each}
  </div>
  <div {id} role="tabpanel" aria-labelledby={id + activeTab} bind:this={panel}>
    {#if sourceState === 'loading'}
      <p role="status">Chargement des éléments…</p>
    {:else if sourceState === 'unavailable'}
      <p role="status">{(activeTab === 'decisions' ? words?.decisionsUnavailable : words?.trackingUnavailable) ?? 'Indisponible'}</p>
    {:else}
      <section aria-label={(kind + ' ' + scopeLabel).trim()}>
        {#if sourceState === 'partial'}
          <p role="status">Couverture partielle — certaines sources sont indisponibles.
            {#if onRetry}<button type="button" onclick={onRetry}>Réessayer</button>{/if}
          </p>
        {:else if !current.length}
          <p>{activeTab === 'decisions' ? 'Aucune décision' : 'Aucun suivi'}</p>
        {/if}
        {#each visible as row (row.id)}
          <div class="entry">
            <span class="title" title={row.title}>{row.title}</span>
            {#if activeTab === 'decisions'}
              {#if row.impact === 'blocking' || row.impact === 'awaited'}
                <Badge tone={row.impact === 'blocking' ? 'error' : 'warning'}>{row.impact === 'blocking' ? 'Bloquante' : 'Attendue'}</Badge>
                {#if onAnswer}
                  <button type="button" data-answer aria-label={'Répondre à « ' + row.title + ' »'}
                    onclick={() => { answered = { id: row.id, selection: selected }; onAnswer?.(row.id); }}>Répondre</button>
                {/if}
              {/if}
              {#if onOpenDossier}
                <button type="button" aria-label={'Ouvrir le dossier « ' + row.title + ' »'} onclick={() => onOpenDossier?.(row.id)}>Dossier</button>
              {/if}
            {:else if row.state}
              <Badge tone="neutral">{row.state}</Badge>
            {/if}
          </div>
        {/each}
        {#if done.length}
          <button type="button" aria-expanded={showFinished} onclick={() => showFinished = !showFinished}>{done.length} faits ou annulés</button>
          {#if showFinished}
            {#each done as row (row.id)}<div class="entry"><span class="title">{row.title}</span><Badge tone="neutral">{row.state}</Badge></div>{/each}
          {/if}
        {/if}
      </section>
    {/if}
  </div>
</div>

<style>
  h3, p { font-size: .875rem; line-height: 1.45; margin: 0; padding: .5rem .75rem; overflow-wrap: anywhere; }
  h3 { font-weight: 600; text-overflow: ellipsis; white-space: nowrap; overflow: hidden; }
  p { color: var(--st-semantic-text-secondary); }
  [role=tablist] { display: flex; box-shadow: inset 0 -1px var(--st-semantic-border-subtle); }
  button {
    min-width: 44px; min-height: 44px; color: inherit; background: transparent; padding: .375rem .75rem;
    font: inherit; font-size: .875rem; font-weight: 550; cursor: pointer; border: 0; overflow-wrap: anywhere;
  }
  button[role=tab] { flex: 1; color: var(--st-semantic-text-secondary); }
  button[aria-selected=true] { color: var(--st-semantic-text-primary); box-shadow: inset 0 -2px var(--st-semantic-action-primary); }
  button:hover { background: var(--st-semantic-surface-subtle); }
  button:focus-visible { outline: 2px solid var(--st-semantic-action-primary); outline-offset: -2px; }
  .entry { display: flex; align-items: center; flex-wrap: wrap; padding: .5rem .75rem; gap: .25rem; }
  .title {
    flex-basis: 100%; min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; overflow-wrap: anywhere; line-height: 1.4;
  }
</style>
