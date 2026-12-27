<script lang="ts">
  import { MousePointer2, Highlighter, Lasso, SquareDashed } from '@lucide/svelte';
  import { translate } from '../locale.ts';
  import type { Tool } from './port.ts';

  let { tool, change, invalid, drafting }: {
    tool: Tool; change: (tool: Tool) => void; invalid: boolean; drafting: boolean;
  } = $props();
  const tools = $derived([
    ['block', MousePointer2, $translate('Bloc','Block')],
    ['text', Highlighter, $translate('Texte','Text')],
    ['lasso', Lasso, $translate('Cercler','Lasso')],
    ['rect', SquareDashed, $translate('Rectangle','Rectangle')],
  ] as const);
  const hint = $derived(invalid ? $translate('Sélectionnez une zone plus précise.','Select a smaller area.') :
    drafting ? $translate('Mode commentaire','Comment mode') :
    tool === 'block' ? $translate('Cliquez sur un bloc ou sélectionnez du texte.','Click a block or select text.') :
    tool === 'text' ? $translate('Sélectionnez un passage à commenter.','Select a passage to comment on.') :
    $translate('Tracez une zone. Échap pour annuler.','Draw an area. Escape to cancel.'));
</script>

<div class="review-tools" role="group" aria-label={$translate('Outils de commentaire','Comment tools')}>
  {#each tools as [kind, Icon, label]}
    <button disabled={drafting} aria-pressed={tool === kind} onclick={() => change(kind)}><Icon size={15}/>{label}</button>
  {/each}
  <span role="status">{hint}</span>
</div>
