<script lang="ts">
  import { flushSync, onMount, tick, untrack } from 'svelte';
  import { Button, ChatThread } from '@sentropic/design-system-svelte';
  import ChatTimeline from '@sentropic/chat-ui/components/ChatTimeline.svelte';
  import type { ChatTimelineItem } from '@sentropic/chat-ui/components/ChatTimeline.svelte';
  import type { ChatMessage, ThreadProperties } from '../ds/contract.ts';
  import { focusLog } from '../ds/drawn.ts';
  import { messages } from '../i18n/messages.ts';
  import type { Commands } from './commands.ts';
  import type { ConversationProps } from './contract.ts';
  import { controlState, type ControlState } from './controls.ts';
  import { scrollSurface } from './scroll.ts';
  import { sessionChat } from './session.ts';
  import { speaker, type Speaking } from './speech.ts';
  import { readAloudVoice } from '@sentropic/cluster-mesh/ui/speech';
  import { attach } from './surface.ts';
  import Composer from './Composer.svelte';
  import { words } from './words.ts';
  import Turn from './Turn.svelte';

  let props: ConversationProps = $props();
  let column: HTMLDivElement;
  let status: HTMLDivElement;
  let height = $state(0);
  let composer = $state.raw<Composer>();
  let surface = $state.raw<ReturnType<typeof scrollSurface>>();
  let session: ReturnType<typeof sessionChat> | undefined;
  let actions = $state.raw<Commands>();
  let refresh = $state.raw<() => void>();
  let controls = $state.raw<ControlState>();
  let info = $state.raw<ReturnType<NonNullable<ConversationProps['metadata']>>>();
  let thread = $state.raw<ThreadProperties>();
  let jump = $state(false);
  let unsure = $state(false);
  let doubt = $state(false);
  let retries = $state(false);
  let recoveryId = $state<number>();
  let unavailable = $state(false);
  let news = $state(false);
  const answerNumbers = $derived(new Map(thread?.messages.filter(message => message.role === 'assistant')
    .map(({ id }, index) => [id, index + 1])));
  let jumpButton = $state.raw<HTMLButtonElement>();

  let reader = $state.raw<ReturnType<typeof speaker>>();
  let speech = $state.raw<Speaking>({ missing: false });
  let writing = $state(false);
  let sessionClosed = $state(false);
  let copied = $state('');
  let partial = $state(false);
  let clearReview = $state<{ id: number | undefined }>();
  let clearTrigger = $state.raw<HTMLButtonElement>();

  $effect(() => {
    if (clearReview && (!doubt || clearReview.id !== recoveryId)) clearReview = undefined;
  });

  function focusCancel(button: HTMLButtonElement) { button.focus(); }

  async function cancelClear() {
    clearReview = undefined;
    await tick();
    clearTrigger?.focus();
  }

  async function takeBack() {
    if (controls?.back === 'field') {
      reader?.stop();
      actions?.takeBack();
      await tick();
      composer?.focus();
      return;
    }
    try {
      await column.ownerDocument.defaultView!.navigator.clipboard.writeText(controls!.draft);
      copied = words(props.locale).copied;
    } catch { copied = words(props.locale).failed; }
  }

  function item(message: ChatMessage): ChatTimelineItem {
    const key = message.id;
    if (message.role === 'user') return { kind: 'message', key, message };
    const content = message.blocks.map(block => block.type === 'text' ? block.text : '').join('');
    return {
      kind: 'assistant-segment', key, message, streamId: key,
      isLastAssistantSegment: true, isTerminal: message.status !== 'processing',
      segment: { id: key, kind: 'assistant', events: [], content, steerCountBefore: 0 },
    };
  }

  onMount(() => {
    const log = column.querySelector<HTMLElement>('[role="log"]')!;
    const current = surface = scrollSurface(log, next => thread = next, (visible, changed) => {
      if (!visible && jumpButton && log.ownerDocument.activeElement === jumpButton) focusLog(log);
      jump = visible;
      news = changed;
    });
    const win = log.ownerDocument.defaultView!;
    reader = speaker(win, readAloudVoice(win), () => props.locale, now => speech = now);
    const mount = attach(status, props.terminal, {
      thread: surface.thread,
      composer(parent, commands) {
        actions = commands;
        return {
          focus: () => composer?.focus(),
          render(closed, hasStatus, live, incomplete, approval) {
            sessionClosed = closed;
            if (closed) reader?.close();
            const metadata = props.metadata?.();
            const state = props.terminal.snapshot();
            info = live && !state.refused ? metadata : { ...metadata, model: undefined };
            unsure = state.unsure && state.canAcquire && !commands.seen;
            doubt = commands.doubt;
            retries = commands.retries;
            recoveryId = commands.delivery?.id;
            unavailable = state.refused || commands.blocked() === 'unavailable';
            partial = incomplete && !unavailable;
            refresh = () => { controls = controlState(parent.ownerDocument, commands, closed, hasStatus, approval); };
            if (closed) flushSync(refresh);
            else refresh();
          },
        };
      },
    });
    session = sessionChat(status, { ...props, terminal: mount.terminal, agent: () => '' });
    props.ready(session);
    return () => {
      reader?.dispose();
      current.dispose();
      mount.detach();
      session?.dispose();
      session = undefined;
    };
  });
  $effect(() => { props.locale; session?.changed(); });
  $effect(() => {
    const to = reader, next = thread?.messages ?? [];
    const editing = writing || !!controls?.draft.trim();
    untrack(() => to?.follow(next, editing));
  });
</script>

{#snippet reclaim()}
  {#if controls?.back}<button type="button" onclick={takeBack}>{messages['chat.takeBack'][props.locale]}</button>{/if}
{/snippet}
{#snippet recovery(id: number)}
  {#if id === recoveryId && (doubt || unsure || controls?.back)}{@render recoveryButtons()}{/if}
{/snippet}
{#snippet recoveryButtons()}
  <div class="doubt">
    {#if doubt && clearReview && clearReview.id === recoveryId}
      <h2>{messages['chat.clearTitle'][props.locale]}</h2>
      <button type="button" class="danger" onclick={() => { clearReview = undefined; actions?.clear(); }}>
        {messages['confirmation.confirm'][props.locale]}
      </button>
      <button type="button" use:focusCancel onclick={cancelClear}>{messages['confirmation.cancel'][props.locale]}</button>
    {:else if doubt}
      <button type="button" disabled={!retries} onclick={() => actions?.retry()}>{messages['chat.retry'][props.locale]}</button>
      {@render reclaim()}
      <button type="button" bind:this={clearTrigger} onclick={() => clearReview = { id: recoveryId }}>{messages['chat.clear'][props.locale]}</button>
    {:else}
      {#if unsure}<button type="button" onclick={() => { if (props.terminal.snapshot().unsure) props.terminal.acquire(); }}>
        {messages['control.checked'][props.locale]}
      </button>{/if}
      {@render reclaim()}
    {/if}
  </div>
{/snippet}

{#snippet renderTurn(entry: ChatTimelineItem)}
  {#if surface}
    {@const deliveryText = entry.message.delivery?.refused
      ? actions?.deliveries.find(({ id }) => id === entry.message.delivery?.id)?.content : undefined}
    <Turn turn={entry.message} locale={props.locale} {surface} {deliveryText}
      reading={speech.reading === entry.message.id} read={sessionClosed ? undefined : reader?.toggle} number={answerNumbers.get(entry.message.id)}
      retryFile={controls && actions?.canRetryFile(entry.message.delivery?.id)
        ? () => actions?.retryFile(entry.message.delivery!.id) : undefined}
      reuse={controls?.readOnly ? undefined : (text, refused) => composer?.reuse(text, refused)} {recovery}/>
  {/if}
{/snippet}

<div class="column" bind:this={column} bind:clientHeight={height}>
  <div class="status" bind:this={status}></div>
  <div class="timeline">
    <ChatThread autoScroll={false} label={messages['pane.conversation'][props.locale]} tabindex={0}>
      {#if thread?.hasOlder}
        <button type="button" class="older" aria-disabled={thread.loadingOlder || undefined} onclick={() => surface?.older(true)}>
          {thread.loadingOlder ? thread.labels.loadingOlder : thread.labels.older}
        </button>
      {/if}
      {#if info?.title}<h1 title={info.title}>{info.title}</h1>{/if}
      <ChatTimeline items={thread?.messages.map(item) ?? []} renderUserMessage={renderTurn}
        renderAssistantSegment={renderTurn} renderRuntimeSegment={renderTurn}/>
    </ChatThread>
    {#if jump && thread}
      <button type="button" class="latest" bind:this={jumpButton}
        onclick={() => surface?.thread.scrollToLatest({ focus: true })}>{news ? thread.labels.newActivity : thread.labels.latest}</button>
    {/if}
  </div>
  <div>{#if reader}<div class="reading" class:active={speech.reading !== undefined}>
      <Button variant="secondary" size="sm" aria-disabled={speech.reading === undefined}
        onclick={() => { if (speech.reading !== undefined) reader?.stop(); }}>{words(props.locale).stopReading}</Button>
    </div>{/if}{#if recoveryId === undefined && (doubt || unsure || controls?.back)}{@render recoveryButtons()}{/if}</div>
  <p class="note" role="status">{#if controls?.stopNotice}{controls.stopNotice}{#if controls.controlNotice} <span>{messages[controls.controlNotice][props.locale]}</span>{/if}
    {:else if controls?.back === 'copy' && copied}{copied}{:else if partial}{messages['chat.partial'][props.locale]}
    {:else if speech.missing}{words(props.locale).noVoice}{/if}</p>
  {#if controls && actions && refresh && (!unavailable || controls.draft)}
    <Composer bind:this={composer} state={controls} commands={actions} {refresh} {height} {info} locale={props.locale}
      handsFree={!sessionClosed && !controls.disabled && !controls.fieldWhy && reader ? { on: !!speech.handsFree, toggle: reader.toggleHandsFree } : undefined}
      write={active => { writing = active; if (active) reader?.stop(); }}/>
  {/if}
</div>

<style>
  .column {
    --st-component-chatThread-maxHeight: none;
    --st-component-chatThread-minHeight: 0;
    --st-component-chatThread-padding: .75rem;
    --st-component-chatThread-gap: .75rem;
    --st-component-chatMessage-maxWidth: 85%;
    --st-component-chatMessage-padding: .5rem .75rem;
    --st-component-chatMessage-radius: .25rem;
    --st-component-field-maxWidth: none;
    margin: 0 auto; width: min(100%, 840px); min-height: 0; flex: auto;
    display: grid; grid-template-columns: minmax(0,1fr); grid-template-rows: auto minmax(0,1fr) auto auto auto;
  }
  .status :global(p) { margin: .5rem; text-align: center; font: var(--remote-chat-secondary) var(--st-font-sans); }
  .status :global(p[data-empty]) { white-space: pre-line; }
  .status :global(p:empty) { display: none; }
  .column:has(> .status > :global(p[data-empty]:not(:empty))) {
    grid-template-rows: minmax(0, 1fr) 0 auto auto auto;
  }
  .status :global(p[data-empty]:not(:empty)) {
    display: grid; height: 100%; box-sizing: border-box; padding: 0 .75rem; place-content: center; margin: 0;
  }
  @media (any-pointer: coarse) {
    .timeline :global(.compact:has(.chat-message-action-button)) { gap: 18px; }
    .timeline :global(.chat-message-action-button) { position: relative; }
    .timeline :global(.chat-message-action-button)::after {
      content: ''; position: absolute; inset: -10px -9px; min-width: 44px; min-height: 44px;
    }
  }
  .timeline { position: relative; min-height: 0; }
  .timeline :global(.st-chatThread) { height: 100%; box-sizing: border-box; overflow-anchor: none; scroll-behavior: auto; }
  .timeline :global(.st-chatThread__list) { flex: none; }
  .timeline :global(.st-chatMessage__body), .timeline :global(.st-chatMessage__bubble) { width: 100%; box-sizing: border-box; }
  .timeline :global(.st-chatMessage__bubble) { overflow-wrap: anywhere; }
  .timeline :global(.st-chatMessage__text) { white-space: pre-wrap; }
  .timeline :global(.st-chatMessage--user .st-chatMessage__bubble) { border: 0; }
  .timeline :global(.st-collapsible) {
    --st-component-collapsible-sm-paddingBlock: 2px;
    --st-component-collapsible-sm-paddingInline: 0;
    --st-component-accordion-text: var(--st-semantic-text-secondary);
    width: 85%; font: var(--remote-chat-secondary) var(--st-font-sans); overflow-wrap: anywhere;
  }
  h1 { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 600 var(--remote-chat-session) var(--st-font-sans); margin: 0; }
  /* Keep the heading for navigation when the header already shows the session name. */
  :global(#main-panel:has(> [slot=header-actions]:not([hidden]) .remote-name)) .timeline h1 {
    position: absolute; width: 1px; height: 1px; clip-path: inset(50%);
  }
  button { border: 1px solid var(--st-semantic-border-subtle); padding: .5rem; color: inherit;
    background: var(--st-semantic-surface-default); cursor: pointer; }
  .latest { position: absolute; right: 1rem; bottom: .5rem; }
  .older { align-self: center; }
  .reading { display: flex; justify-content: center; padding: .25rem; }
  .reading:not(.active):not(:focus-within) { display: none; }
  @media (any-pointer: coarse) { .reading :global(.st-button) { min-height: 44px; } }
  .doubt { display: flex; flex-wrap: wrap; }
  .doubt h2 { flex-basis: 100%; font: 600 var(--remote-chat-button) var(--st-font-sans); }
  .doubt button { flex: 1 0 auto; }
  .doubt .danger { color: var(--st-semantic-text-inverse); background: var(--st-semantic-action-danger); }
  .note:empty { position: absolute; }
  .note { margin: 0; padding: 0 1rem; font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-secondary); }
  @media (any-pointer: coarse) { .doubt button { min-height: 44px; } }
</style>
