<script lang="ts">
  import type { ChatArgument, ChatText } from '../ds/contract.ts';
  let { args }: { args: readonly ChatArgument[] } = $props();
</script>

{#snippet exact(value: ChatText)}
  {#if typeof value === 'string'}{value}{:else}
    {#each value as piece}
      {#if piece.name}<mark aria-label={piece.name} title={piece.name}>{piece.text}</mark>{:else}{piece.text}{/if}
    {/each}
  {/if}
{/snippet}

{#each args as arg}
  <div class="argument">
    {#if arg.name}<strong>{@render exact(arg.name)}</strong>{/if}
    {#if 'text' in arg}
      <code>{@render exact(arg.text)}</code>
    {:else}
      {#each arg.lines as line}
        <code class="line" class:removed={line.change === 'removed'} class:added={line.change === 'added'}
          >{line.change === 'removed' ? '− ' : line.change === 'added' ? '+ ' : ''}{@render exact(line.text)}</code>
      {/each}
    {/if}
  </div>
{/each}

<style>
  .argument { margin-block: .375rem; font: var(--remote-chat-secondary) var(--st-font-sans); white-space: pre-wrap; overflow-wrap: anywhere; }
  code { display: block; font: var(--remote-chat-code) var(--st-font-mono, monospace); unicode-bidi: isolate; tab-size: 4; }
  .line { min-height: 1lh; }
  .removed { background: color-mix(in srgb, #ef4444 15%, transparent); }
  .added { background: color-mix(in srgb, #22c55e 15%, transparent); }
  mark { outline: 1px solid currentColor; padding-inline: .125rem; }
</style>
