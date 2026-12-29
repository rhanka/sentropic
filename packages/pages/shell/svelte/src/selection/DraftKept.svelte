<script lang="ts">
  import { Button } from '@sentropic/design-system-svelte';
  import { translate } from '../locale.ts';

  let { open, disabled = false }: { open: () => void; disabled?: boolean } = $props();
</script>

<div class="kept">
  <span role="status">{$translate('Votre brouillon est conservé', 'Your draft is kept')}</span>
  <Button size="sm" variant="secondary" {disabled} onclick={open}>
    {$translate('Reprendre le brouillon', 'Return to draft')}
  </Button>
</div>

<style>
  .kept {display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px;
    padding:4px 14px; font-size:12px; color:var(--muted);
    --st-component-button-anatomy-density-sm-controlHeight:30px;
    --st-component-button-anatomy-density-sm-fontSize:12px}
</style>
