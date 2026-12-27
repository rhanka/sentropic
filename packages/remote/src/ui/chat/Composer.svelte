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
  const model = $derived(info?.model?.replace(/^(?:anthropic|openai|google)[ /:]+/i, '').trim());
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
  function send(source: 'keyboard' | 'submit') {
    if (composing || state.running || state.blocked || commands.blocked()) return;
    input.dispatchEvent(new input.ownerDocument.defaultView!.CustomEvent('st-submit', {
      bubbles: true, composed: true, detail: { message: input.value, source },
    }));
    commands.send(input.value);
    if (!touch()) focus();
  }
  function key(event: KeyboardEvent) {
    if (event.target !== input || event.key !== 'Enter' || event.shiftKey || event.isComposing || composing || touch()) return;
    event.preventDefault();
    if (!event.repeat) send('keyboard');
  }
  function fit() {
    if (!input || input.ownerDocument.defaultView!.CSS?.supports?.('field-sizing', 'content')) return;
    input.rows = 1;
    while (input.rows < 5 && input.scrollHeight > input.clientHeight) input.rows++;
  }
  $effect(() => { state.draft; height; fit(); });
  $effect(() => {
    const win = input.ownerDocument.defaultView!;
    if (win.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = new win.ResizeObserver(fit);
    resize.observe(input);
    return () => resize.disconnect();
  });
</script>
{#snippet empty()}{/snippet}
<div class="compose">
  <ChatComposer mode="ai" value={state.draft} disabled={state.disabled} ariaLabel={writing}
    surfaceRole="group" tabIndex={-1} autoGrow containerHeight={height} onKeyDown={key} renderFloatingLayer={empty}>
    {#snippet renderComposerSurface()}
      <textarea bind:this={input} value={state.draft} rows={1} autocomplete="off" spellcheck={false}
        placeholder={writing} aria-label={writing} readonly={state.readOnly} disabled={state.disabled}
        oncompositionstart={() => composing = true} oncompositionend={() => composing = false}
        oninput={() => {
          if (state.readOnly || state.disabled) return;
          commands.edit(input.value);
          flushSync(refresh);
        }}></textarea>
    {/snippet}
    {#snippet renderLeftControls()}
      {#if model}
        <span class="model" title={model}><ModelMark {model} provider={info?.provider}/><span>{model}</span></span>
      {/if}
      {#if info?.effort}<span class="effort">{info.effort}</span>{/if}
    {/snippet}
    {#snippet renderRightActions()}
      <ChatComposerActions labels={actionLabels}
        showStopButton={state.running} stopLabel={label} stopInFlight={state.blocked}
        onStopAssistant={() => commands.stop()} primaryDisabled={state.running || state.blocked} onPrimaryAction={() => send('submit')}>
        {#snippet renderStopIcon()}<Square size={16} fill="currentColor"/>{/snippet}
        {#snippet renderSendIcon()}<Send size={16}/>{/snippet}
      </ChatComposerActions>
    {/snippet}
  </ChatComposer>
  <p role="status">{state.hint}</p>
</div>
<style>
  .compose { min-width: 0; padding: .5rem; border-top: 1px solid var(--st-semantic-border-subtle); }
  .compose :global(.chat-composer-surface) {
    border-radius: .25rem; padding: 0 .5rem; background: var(--st-semantic-surface-default);
    min-width: 0; overflow-y: auto; overflow-x: hidden;
  }
  textarea {
    box-sizing: border-box; field-sizing: content; resize: none; width: 100%; display: block;
    font: 400 .75rem/1.25rem var(--st-font-sans); color: inherit; background: transparent; border: 0;
    padding: .625rem 0; min-height: 2.5rem; max-height: min(9rem, calc(var(--remote-viewport-height, 100dvh) * .3));
  }
  textarea:focus-visible { outline: 2px solid var(--st-semantic-border-interactive); outline-offset: -2px; }
  .compose :global(.chat-composer-footer > div > .flex), .compose :global(.ml-auto), .model {
    display: flex; align-items: center; gap: .375rem;
  }
  .compose :global(.ml-auto) { margin-left: auto; flex: none; }
  .compose :global(button) {
    width: 2rem; height: 2rem; display: grid; place-items: center; border: none; cursor: pointer;
    color: var(--st-semantic-action-primaryText, white); background: var(--st-semantic-action-primary); border-radius: .25rem;
  }
  .compose :global(button:disabled) { opacity: .6; cursor: default; }
  .compose :global(.chat-composer-stop-button) { color: inherit; background: var(--st-semantic-surface-subtle); }
  .model, .effort, p { margin: 0; font-size: .6875rem; color: var(--st-semantic-text-secondary); }
  .model { min-width: 0; padding-left: .5rem; }
  .model span, .effort { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .model :global(svg) { flex: none; }
  @supports (-webkit-touch-callout: none) {
    @media (pointer: coarse) { textarea:focus { font-size: 1rem; } }
  }
</style>
