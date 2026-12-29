<script lang="ts">
  import { Button } from '@sentropic/design-system-svelte';
  import { translate } from '../locale.ts';

  let { draftKey, open, disabled = false }: { draftKey: string; open: () => void; disabled?: boolean } = $props();
</script>

<div class="kept">
  <span role="status">{#key draftKey}<span>{$translate('Votre brouillon est conservé', 'Your draft is kept')}</span>{/key}</span>
  <Button size="sm" variant="secondary" {disabled} onclick={open}>
    {$translate('Reprendre le brouillon', 'Return to draft')}
  </Button>
</div>

<style>
  .kept {display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px;
    padding-inline:14px; font-size:12px; color:var(--muted);
    --st-component-button-anatomy-density-sm-paddingBlock:0px;
    --st-component-button-anatomy-density-sm-fontSize:12px}
  .kept :global(button.st-button--sm) {min-height:30px}
</style>
