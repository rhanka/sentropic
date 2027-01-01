<script lang="ts">
  import { Button, IconButton } from '@sentropic/design-system-svelte';
  import Headphones from '@lucide/svelte/icons/headphones';
  import Square from '@lucide/svelte/icons/square';
  import Volume from '@lucide/svelte/icons/volume-2';

  /** The three controls of reading aloud. The host gives the words and keeps the state. */
  let { kind, label, on, onclick }: { kind: 'read' | 'hands-free' | 'stop'; label: string; on: boolean; onclick: () => void } = $props();
</script>

{#if kind === 'stop'}
  <!-- It keeps its place while it has the focus. -->
  <div class="reading" class:active={on}>
    <Button variant="secondary" size="sm" aria-disabled={!on} onclick={() => { if (on) onclick(); }}>{label}</Button>
  </div>
{:else}
  <div class="speech-icon">
    <IconButton size="sm" aria-label={label} aria-pressed={on} variant={on && kind === 'hands-free' ? 'secondary' : 'ghost'} {onclick}>
      {#if kind === 'hands-free'}<Headphones size={16}/>{:else if on}<Square size={16} fill="currentColor"/>{:else}<Volume size={16}/>{/if}
    </IconButton>
  </div>
{/if}

<style>
  .reading { display: flex; justify-content: center; padding: .25rem; }
  .reading:not(.active):not(:focus-within) { display: none; }
  @media (any-pointer: coarse) {
    .reading :global(button), .speech-icon :global(button) { min-width: 44px; min-height: 44px; }
  }
</style>
