<script lang="ts">
  import { flushSync, tick } from 'svelte';
  import Send from '@lucide/svelte/icons/send';
  import Square from '@lucide/svelte/icons/square';
  import ChatComposer from '@sentropic/chat-ui/components/ChatComposer.svelte';
  import ChatComposerActions from '@sentropic/chat-ui/components/ChatComposerActions.svelte';
  import { messages } from '../i18n/messages.ts';
  import type { Commands } from './commands.ts';
  import type { ControlState } from './controls.ts';
  import type { ConversationProps } from './contract.ts';
  import ModelMark from './ModelMark.svelte';
  import ModelSettings from './ModelSettings.svelte';
  import { words } from './words.ts';
  type Props = Pick<ConversationProps, 'locale'> & {
    height: number;
    state: ControlState;
    commands: Commands;
    refresh(): void;
    info?: ReturnType<NonNullable<ConversationProps['metadata']>>;
  };
  let { locale, state, commands, height, refresh, info }: Props = $props();
  let input: HTMLTextAreaElement;
  let composing = false;
  const touch = () => input.ownerDocument.defaultView!.matchMedia('(hover: none) and (pointer: coarse)').matches;
  const label = $derived(messages[state.actionKey][locale]);
  const actionLabels = $derived.by(() => {
    const sendLabel = state.running ? messages['chat.send'][locale] : label;
    return () => sendLabel;
  });
  const writing = $derived(words(locale).write);
  export function focus() { input.focus(); }
  export async function reuse(text: string) {
    if (state.readOnly || state.disabled) return;
    // Preserve an unsent draft when bringing a previous turn back into it.
    const value = state.draft ? state.draft + '\n' + text : text;
    commands.edit(value);
    refresh();
    await tick();
    focus();
    input.setSelectionRange(value.length, value.length);
  }
  function send() {
    if (composing || state.running || state.blocked || commands.blocked()) return;
    commands.send(input.value);
    if (!touch()) focus();
  }
  function key(event: KeyboardEvent) {
    if (event.target !== input || event.key !== 'Enter' || event.shiftKey || event.isComposing || composing || touch()) return;
    event.preventDefault();
    if (!event.repeat) send();
  }
  function fit() {
    if (!input || input.ownerDocument.defaultView!.CSS?.supports?.('field-sizing', 'content')) return;
    input.rows = 1;
    while (input.rows < 5 && input.scrollHeight > input.clientHeight) input.rows++;
  }
  $effect(() => { state.draft; state.why; height; fit(); });
  $effect(() => {
    const win = input.ownerDocument.defaultView!;
    if (win.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = new win.ResizeObserver(fit);
    resize.observe(input);
    return () => resize.disconnect();
  });
</script>
{#snippet empty()}{/snippet}
<div class="compose" class:shut={!!state.why}>
  <ChatComposer mode="ai" value={state.draft} disabled={state.disabled} ariaLabel={writing}
    surfaceRole="group" tabIndex={-1} autoGrow containerHeight={height} onKeyDown={key} renderFloatingLayer={empty}>
    {#snippet renderComposerSurface()}
      <textarea bind:this={input} value={state.draft} rows={1} autocomplete="off" spellcheck={false}
        placeholder={state.why || writing} aria-label={writing} aria-description={state.why || undefined} readonly={state.readOnly} disabled={state.disabled}
        oncompositionstart={() => composing = true} oncompositionend={() => composing = false}
        oninput={() => {
          if (state.readOnly || state.disabled) return;
          commands.edit(input.value);
          flushSync(refresh);
        }}></textarea>
    {/snippet}
    {#snippet renderLeftControls()}
      {#if info?.settings}
        <ModelSettings {locale} settings={info.settings} locked={state.running || state.disabled || state.readOnly || !!commands.blocked()}/>
      {:else if info?.model}
        {@const label = words(locale).lastModel}
        <span class="model" role="group" aria-label={label} title={label}>
          <ModelMark model={info.model}/><span>{info.model}</span>
        </span>
      {/if}
    {/snippet}
    {#snippet renderRightActions()}
      <ChatComposerActions labels={actionLabels}
        showStopButton={state.running} stopLabel={label} stopInFlight={state.blocked}
        onStopAssistant={() => commands.stop()} primaryDisabled={state.running || state.blocked} onPrimaryAction={send}>
        {#snippet renderStopIcon()}<Square size={16} fill="currentColor"/>{/snippet}
        {#snippet renderSendIcon()}<Send size={16}/>{/snippet}
      </ChatComposerActions>
    {/snippet}
  </ChatComposer>
  <p role="status">{state.hint}{#if state.controlNotice} <span>{messages[state.controlNotice][locale]}</span>{/if}</p>
</div>
<style>
  .compose { min-width: 0; padding: .5rem; border-top: 1px solid var(--st-semantic-border-subtle); }
  .compose :global(.chat-composer-surface) {
    border-radius: 0; padding: 0 .5rem; background: var(--st-semantic-surface-default);
    min-width: 0; overflow-y: auto; overflow-x: hidden;
  }
  textarea {
    box-sizing: border-box; field-sizing: content; resize: none; width: 100%; display: block;
    font: 400 .75rem/1.25rem var(--st-font-sans); color: inherit; background: transparent; border: 0;
    padding: .625rem 0; min-height: 2.5rem; max-height: min(9rem, calc(var(--remote-viewport-height, 100dvh) * .3));
  }
  .shut, .shut :global(.chat-composer-surface) { background: var(--st-semantic-surface-subtle); }
  .shut textarea { cursor: default; }
  .shut textarea::placeholder { color: var(--st-semantic-text-secondary); opacity: 1; }
  textarea:focus { outline: none; border: 0; box-shadow: none; }
  .compose :global(.chat-composer-footer > div > .flex), .compose :global(.ml-auto) {
    display: flex; align-items: center; gap: .375rem; min-width: 0;
  }
  .compose :global(.ml-auto) { margin-left: auto; flex: none; }
  .compose :global(.ml-auto button) {
    width: 2rem; height: 2rem; display: grid; place-items: center; border: none; cursor: pointer;
    color: var(--st-semantic-action-primaryText, white); background: var(--st-semantic-action-primary); border-radius: .25rem;
  }
  .compose :global(.ml-auto button:disabled) { opacity: .6; cursor: default; }
  .compose :global(.chat-composer-stop-button) { color: inherit; background: var(--st-semantic-surface-subtle); }
  .model, p { margin: 0; font-size: .6875rem; color: var(--st-semantic-text-secondary); }
  /* In line with the text of the field. */
  p { padding-inline: .5rem; }
  .model { display: flex; align-items: center; gap: .375rem; min-width: 0; padding-left: .5rem; }
  .model span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .model :global(svg) { flex: none; }
  @media (any-pointer: coarse) {
    /* Start below the field so its last line remains selectable. */
    .compose :global(.ml-auto) { gap: 12px; }
    .compose :global(.ml-auto button) { position: relative; }
    .compose :global(.ml-auto button)::after {
      content: ''; position: absolute; inset: 0 -6px -12px; min-width: 44px; min-height: 44px;
    }
  }
  @supports (-webkit-touch-callout: none) {
    @media (pointer: coarse) { textarea { font-size: 1rem; } }
  }
</style>
