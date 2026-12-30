<script lang="ts">
  import { onDestroy } from 'svelte';
  import { ChatMessage, Collapsible } from '@sentropic/design-system-svelte';
  import MessageActions from '@sentropic/chat-ui/components/MessageActions.svelte';
  import type { ChatMessage as Turn } from '../ds/contract.ts';
  import type { Locale } from '../i18n/text.ts';
  import type { scrollSurface } from './scroll.ts';
  import { words } from './words.ts';
  import Arguments from './Arguments.svelte';
  import RequestCard from './RequestCard.svelte';

  let { turn, locale, surface, reuse }: {
    turn: Turn; locale: Locale; surface: ReturnType<typeof scrollSurface>; reuse?: (text: string) => void;
  } = $props();
  const content = $derived(turn.blocks.map(block => block.type === 'text' ? block.text : '').join(''));
  const labels = $derived(words(locale));
  let copied = $state(false);
  let feedback = $state('');
  let timer: ReturnType<typeof setTimeout>;
  onDestroy(() => clearTimeout(timer));
  async function copy() {
    try {
      await navigator.clipboard.writeText(content);
      copied = true;
      feedback = labels.copied;
    } catch {
      copied = false;
      feedback = labels.failed;
    }
    clearTimeout(timer);
    timer = setTimeout(() => { copied = false; feedback = ''; }, 1500);
  }
</script>

{#if turn.notice}<p>{turn.notice}</p>{/if}
{#if turn.role === 'user'}
  <ChatMessage role="user" aria-label={turn.authorLabel}>
    {#snippet children()}
      {#each turn.blocks as block (block.id)}
        {#if block.type === 'text'}
          <span data-message={turn.id} data-part={block.id}><span class="st-chatMessage__text">{block.text}</span></span>
          {#if block.notice}<small>{block.notice}</small>{/if}
        {/if}
      {/each}
    {/snippet}
    {#snippet actions()}
      {#if content}
        {#key locale}
          <MessageActions compact role="user" isCopied={copied} onCopy={copy}
            labels={(key: string) => key === 'common.copy' ? labels.copy : labels.edit}
            onEdit={reuse ? () => reuse?.(content) : undefined}/>
        {/key}
        <span role="status" class="st-visually-hidden">{feedback}</span>
      {/if}
    {/snippet}
  </ChatMessage>
{:else}
  {#each turn.blocks as block (block.id)}
    {#if block.type === 'text'}
      <ChatMessage role="assistant" aria-label={turn.authorLabel}>
        <span data-message={turn.id} data-part={block.id}><span class="st-chatMessage__text">{block.text}</span></span>
        {#if block.notice}<small>{block.notice}</small>{/if}
      </ChatMessage>
    {:else if block.type === 'tool-call'}
      <Collapsible size="sm" data-message={turn.id} data-part={block.id} open={block.expanded}
        title={[block.toolName, block.summary, block.statusLabels[block.status]].filter(Boolean).join(' · ')}
        onToggle={open => surface.toggle(block.toolCallId, open)}>
        {#if block.args.length}<strong>{block.labels.args}</strong><Arguments args={block.args}/>{/if}
        {#if block.result}<strong>{block.labels.result}</strong><pre>{block.result}</pre>{/if}
        {#if block.truncated}<small>{block.labels.truncated}</small>{/if}
      </Collapsible>
    {:else}
      <div data-message={turn.id} data-part={block.id}>
        <RequestCard {block} {locale} intent={surface.intent}/>
      </div>
    {/if}
  {:else}
    {#if turn.status === 'processing'}
    <ChatMessage role="assistant" content="…" aria-label={turn.authorLabel}/>
    {/if}
  {/each}
{/if}
{#if turn.outcome}<p role="status">{turn.outcome}</p>{/if}

<style>
  p, small { display: block; margin: 0; font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: .25rem 0; }
</style>
