<script lang="ts">
  import { MousePointer2, Highlighter, Lasso, SquareDashed } from '@lucide/svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { translate } from '../locale.ts';
  import type { Tool } from './port.ts';

  import { limitedLabel } from './labels.ts';

  let { tool, change, invalid, drafting, limited, loading = false, pageLabel, onPage }: {
    pageLabel?: string;
    onPage?: () => void;
    loading?: boolean;
    limited: boolean;
    tool?: Tool; change: (tool: Tool) => void; invalid: boolean; drafting: boolean;
  } = $props();
  const tools = $derived([
    ['block', MousePointer2, $translate('Bloc','Block')],
    ['text', Highlighter, $translate('Texte','Text')],
    ['lasso', Lasso, $translate('Cercler','Lasso')],
    ['rect', SquareDashed, $translate('Rectangle','Rectangle')],
  ] as const);
  const mobile = new MediaQuery('(max-width:47.999rem)');
  const hint = $derived(loading ? $translate(
    'La sélection se charge. Vous pouvez commenter la page entière.',
    'Selection is loading. You can comment on the whole page.') :
    !tool ? $translate(
    'La sélection est indisponible. Les nouveaux commentaires portent sur la page entière.',
    'Selection is unavailable. New comments apply to the whole page.') :
    invalid ? $translate('Sélectionnez une zone plus précise.','Select a smaller area.') :
    limited ? limitedLabel($translate) :
    drafting ? $translate('Mode commentaire','Comment mode') :
    tool === 'block' && mobile.current ? $translate('Touchez un bloc à commenter.','Tap a block to comment on.') :
    tool === 'block' ? $translate('Cliquez sur un bloc ou sélectionnez du texte.','Click a block or select text.') :
    tool === 'text' ? $translate('Sélectionnez un passage à commenter.','Select a passage to comment on.') :
    $translate('Tracez une zone. Échap pour annuler.','Draw an area. Escape to cancel.'));
</script>

<div class="review-tools" role="group" aria-label={$translate('Outils de commentaire','Comment tools')}>
  {#each tools as [kind, Icon, label]}
    <button disabled={drafting || !tool} aria-pressed={tool === kind} onclick={() => change(kind)}><Icon size={15}/>{label}</button>
  {/each}
  <span role="status" class:review-announcement={!tool}>{hint}{#if invalid && !drafting && onPage}
    <span class="review-announcement">{pageLabel}</span>{/if}</span>
  {#if invalid && !drafting && onPage}
    <button class="whole-page" onclick={onPage}>{pageLabel}</button>
  {/if}
</div>
