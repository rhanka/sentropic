<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte';
  import { messages } from '../i18n/messages.ts';
  import { ChatMessage, Collapsible } from '@sentropic/design-system-svelte';
  import MessageActions from '@sentropic/chat-ui/components/MessageActions.svelte';
  import MessageAttachments from '@sentropic/chat-ui/documents/MessageAttachments.svelte';
  import ImageLightbox from '@sentropic/chat-ui/documents/ImageLightbox.svelte';
  import FileIcon from '@lucide/svelte/icons/file';
  import SpeechControl from '@sentropic/chat-ui/speech/SpeechControl.svelte';
  import type { Line } from '@sentropic/chat-ui/speech';
  import type { ChatMessage as Turn } from '../ds/contract.ts';
  import type { Locale } from '../i18n/text.ts';
  import type { scrollSurface } from './scroll.ts';
  import { linesOf } from './speech.ts';
  import { words } from './words.ts';
  import Arguments from './Arguments.svelte';
  import AssistantMarkdown from './AssistantMarkdown.svelte';
  import RequestCard from './RequestCard.svelte';

  let { turn, locale, surface, reuse, recovery, deliveryText, retryFile, reading = false, read, number }: {
    turn: Turn; locale: Locale; surface: ReturnType<typeof scrollSurface>; reuse?: (text: string, refused: boolean) => void;
    recovery?: Snippet<[number]>;
    deliveryText?: string;
    retryFile?: () => void;
    reading?: boolean;
    number?: number;
    /** Reads this answer, or stops. Absent in a browser without speech. */
    read?: (id: string, lines: readonly Line[]) => void;
  } = $props();
  const content = $derived(turn.blocks.map(block => block.type === 'text' ? block.text : '').join(''));
  const original = $derived(deliveryText ?? content);
  const labels = $derived(words(locale));
  const editLabel = $derived(turn.delivery?.refused ? messages['chat.takeBackLabel'][locale] : labels.edit);
  const answer = $derived(turn.blocks.flatMap(block => block.type === 'text' ? block.text : []).join('\n\n'));
  const lines = $derived(read && turn.role === 'assistant' && turn.status === 'completed' && !turn.outcome ? linesOf(answer, locale) : []);
  const lastText = $derived(lines.length ? turn.blocks.filter(block => block.type === 'text').at(-1)?.id : undefined);
  let copied = $state(false);
  let preview = $state<{ src: string; alt: string } | null>(null);
  let feedback = $state('');
  let timer: ReturnType<typeof setTimeout>;
  onDestroy(() => clearTimeout(timer));
  async function copy() {
    try {
      await navigator.clipboard.writeText(original);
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

{#snippet aloud()}
  <SpeechControl kind="read" on={reading} label={`${reading ? labels.stopReading : labels.read} · ${turn.authorLabel} ${number}`}
    onclick={() => read?.(turn.id, lines)}/>
{/snippet}
{#if turn.notice}<p>{turn.notice}</p>{/if}
{#if turn.role === 'user'}
  <ChatMessage role="user" aria-label={turn.authorLabel}>
    {#snippet children()}
      {#if turn.files?.length}
        <ul class="sent-files">
          {#each turn.files as file (file.id)}
            <li>
              {#if file.previewUrl}
                <MessageAttachments attachments={[{ ...file, kind: 'image' }]}
                  enlargeLabel={messages['chat.files.enlarge'][locale]}
                  onEnlarge={(src, alt) => (preview = { src, alt })}/>
              {:else}
                <FileIcon size={16} aria-hidden="true"/>
              {/if}
              <span>{file.fileName}</span>
            </li>
          {/each}
        </ul>
      {/if}
      {#each turn.blocks as block (block.id)}
        {#if block.type === 'text' && block.text}
          <span data-message={turn.id} data-part={block.id}><span class="st-chatMessage__text">{block.text}</span></span>
          {#if block.notice}<small>{block.notice}</small>{/if}
        {/if}
      {/each}
    {/snippet}
    {#snippet actions()}
      {#if content || turn.delivery}
        <div class="message-actions">
          {#if turn.delivery}
            <span class="delivery" role="status">
              <span class="delivery-label">{turn.delivery.label}</span>
              {#if turn.delivery.reason}<span>{turn.delivery.reason}</span>{/if}
              {#if turn.delivery.notice}<span>{turn.delivery.notice}</span>{/if}
            </span>
          {/if}
          {#if retryFile}<button type="button" class="retry-file" onclick={retryFile}>{messages['chat.retry'][locale]}</button>{/if}
          {#if content}
            {#key editLabel}
              <MessageActions compact role="user" isCopied={copied} onCopy={copy}
                labels={(key: string) => key === 'common.copy' ? labels.copy : editLabel}
                onEdit={reuse ? () => reuse?.(original, !!turn.delivery?.refused) : undefined}/>
            {/key}
          {/if}
          <span role="status" class="st-visually-hidden">{feedback}</span>
        </div>
        {#if turn.delivery && recovery}{@render recovery(turn.delivery.id)}{/if}
      {/if}
    {/snippet}
  </ChatMessage>
  {#if preview}
    <ImageLightbox image={preview} onClose={() => preview = null} closeLabel={messages['chat.files.close'][locale]}
      downloadLabel={messages['chat.files.download'][locale]}/>
  {/if}
{:else}
  {#each turn.blocks as block, index (block.id)}
    {#if block.type === 'text'}
      <ChatMessage role="assistant" aria-label={turn.authorLabel} actions={block.id === lastText ? aloud : undefined}>
        <div data-message={turn.id} data-part={block.id}>
          <AssistantMarkdown text={block.text} streaming={turn.status === 'processing' && index === turn.blocks.length - 1}/>
        </div>
        {#if block.notice}<small>{block.notice}</small>{/if}
      </ChatMessage>
    {:else if block.type === 'tool-call'}
      {#if !block.coveredByQuestion && !block.question}
        <Collapsible size="sm" data-message={turn.id} data-part={block.id} open={block.expanded}
          title={[block.toolName, block.summary, block.statusLabels[block.status]].filter(Boolean).join(' · ')}
          onToggle={open => surface.toggle(block.toolCallId, open)}>
          {#if block.args.length}<strong>{block.labels.args}</strong><Arguments args={block.args}/>{/if}
          {#if block.result}<strong>{block.labels.result}</strong><pre>{block.result}</pre>{/if}
          {#if block.truncated}<small>{block.labels.truncated}</small>{/if}
        </Collapsible>
      {/if}
      {#if block.question}
        <div class="told" data-message={turn.id} data-part={block.id}><Arguments args={block.question.args}/><p>{block.question.instruction}</p></div>
      {/if}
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
  .message-actions { display: flex; align-items: center; justify-content: flex-end; gap: .5rem; min-width: 0; }
  .delivery { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 0 .375rem; text-align: end;
    overflow-wrap: anywhere; font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  .sent-files { display: flex; flex-wrap: wrap; gap: .25rem; list-style: none; padding: 0; margin: 0; }
  .sent-files li { display: flex; align-items: center; gap: .375rem; padding: .25rem .375rem; border-radius: .25rem;
    background: var(--st-semantic-surface-default); color: var(--st-semantic-text-primary); min-width: 0; max-width: 100%; }
  .sent-files li span { font: var(--remote-chat-detail) var(--st-font-sans); overflow-wrap: anywhere; }
  .sent-files li :global(svg) { flex: none; }
  .retry-file { font: var(--remote-chat-detail) var(--st-font-sans); border: 0; color: var(--st-semantic-text-interactive);
    background: transparent; cursor: pointer; padding: .375rem; }
  @media (any-pointer: coarse) { .retry-file { min-height: 44px; } }
  @media (any-pointer: coarse) { .message-actions { gap: 12px; } }
  p, small { display: block; margin: 0; font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: .25rem 0; }
</style>
