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
  <div class="argument" class:question={'lines' in arg && arg.lines.some(line => line.prompt)}>
    {#if arg.name}<strong>{@render exact(arg.name)}</strong>{/if}
    {#if 'text' in arg}
      <code>{@render exact(arg.text)}</code>
    {:else}
      {#each arg.lines as line}
        <code class="line" class:prompt={line.prompt} class:removed={line.change === 'removed'} class:added={line.change === 'added'}
          >{line.change === 'removed' ? '− ' : line.change === 'added' ? '+ ' : ''}{@render exact(line.text)}{#if line.description}
            <span class="description">{@render exact(line.description)}</span>{/if}</code>
      {/each}
    {/if}
  </div>
{/each}

<style>
  .argument { margin-block: .375rem; font: var(--remote-chat-secondary) var(--st-font-sans); white-space: pre-wrap; overflow-wrap: anywhere; }
  code { display: block; font: var(--remote-chat-code) var(--st-font-mono, monospace); unicode-bidi: isolate; tab-size: 4; }
  .line { min-height: 1lh; }
  .question { margin: 0; }
  .question > strong { font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  :global(#conversation) .question > .line { font: var(--remote-chat-message) var(--st-font-sans); }
  :global(#conversation) .question > .prompt { font-weight: 600; margin-block-end: var(--st-spacing-2); }
  :global(#conversation) .question > .prompt:has(+ .prompt) { margin-block-end: 0; }
  .question .description { font: var(--remote-chat-secondary) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  .question + .question { margin-block-start: var(--st-spacing-3); padding-block-start: calc(var(--st-spacing-3) - 1px);
    border-block-start: 1px solid var(--st-semantic-border-subtle); }
  .removed { background: color-mix(in srgb, #ef4444 15%, transparent); }
  .added { background: color-mix(in srgb, #22c55e 15%, transparent); }
  mark { outline: 1px solid currentColor; padding-inline: .125rem; }
</style>
