<script lang="ts">
  import type { Snippet } from 'svelte';
  export let labels: (key: string) => string;
  export let stopLabel = 'Stopper';
  export let showStopButton = false;
  export let stopInFlight = false;
  export let onStopAssistant: () => void = () => {};
  export let primaryDisabled = true;
  export let primaryShowsSteer = false;
  export let onPrimaryAction: () => void = () => {};
  export let renderStopIcon: Snippet | undefined = undefined;
  export let renderSteerIcon: Snippet | undefined = undefined;
  export let renderSendIcon: Snippet | undefined = undefined;
</script>

{#if showStopButton}
  <button
    class="chat-composer-stop-button rounded text-slate-600 w-8 h-8 flex items-center justify-center hover:bg-slate-100 disabled:opacity-60"
    on:click={onStopAssistant}
    disabled={stopInFlight}
    type="button"
    aria-label={stopLabel}
    title={stopLabel}
  >
    {#if renderStopIcon}{@render renderStopIcon()}{/if}
  </button>
{/if}
<button
  class="rounded bg-primary hover:bg-primary/90 text-white w-8 h-8 flex items-center justify-center disabled:opacity-60"
  on:click={onPrimaryAction}
  disabled={primaryDisabled}
  type="button"
  aria-label={primaryShowsSteer
    ? labels('chat.steer.submit')
    : labels('common.send')}
  title={primaryShowsSteer
    ? labels('chat.steer.submit')
    : labels('common.send')}
  data-testid={primaryShowsSteer
    ? 'chat-composer-steer-button'
    : 'chat-composer-send-button'}
>
  {#if primaryShowsSteer}
    {#if renderSteerIcon}{@render renderSteerIcon()}{/if}
  {:else}
    {#if renderSendIcon}{@render renderSendIcon()}{/if}
  {/if}
</button>
