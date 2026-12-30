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
  import { draftInput } from './drafts.ts';
  import SettingsMenu from './SettingsMenu.svelte';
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
  const fieldReasonId = $props.id();
  let input: HTMLTextAreaElement;
  let composing = false;
  const edits = draftInput();
  const touch = () => input.ownerDocument.defaultView!.matchMedia('(hover: none) and (pointer: coarse)').matches;
  const label = $derived(messages[state.actionKey][locale]);
  const actionLabels = $derived.by(() => {
    const sendLabel = state.running ? messages['chat.send'][locale] : label;
    return () => sendLabel;
  });
  const labels = $derived(words(locale));
  const writing = $derived(labels.write);
  export function focus() { input.focus(); }
  export async function reuse(text: string, refused = false) {
    if (state.readOnly || state.disabled) return;
    // Preserve an unsent draft when bringing a previous turn back into it.
    const value = state.draft && !(refused && state.draft === text) ? state.draft + '\n' + text : text;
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
  $effect(() => { state.draft; state.fieldWhy; height; fit(); });
  $effect(() => {
    const win = input.ownerDocument.defaultView!;
    if (win.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = new win.ResizeObserver(fit);
    resize.observe(input);
    return () => resize.disconnect();
  });
</script>
{#snippet empty()}{/snippet}
<div class="compose" class:shut={state.readOnly || !!state.fieldWhy}>
  <ChatComposer mode="ai" value={state.draft} disabled={state.disabled} ariaLabel={writing}
    surfaceRole="group" tabIndex={-1} autoGrow containerHeight={height} onKeyDown={key} renderFloatingLayer={empty}>
    {#snippet renderComposerSurface()}
      <textarea bind:this={input} value={state.draft} rows={1} autocomplete="off" spellcheck={false}
        placeholder={state.fieldWhy || writing} aria-label={writing} aria-describedby={state.fieldWhy ? fieldReasonId : undefined}
        title={state.fieldWhy || undefined} readonly={state.readOnly} disabled={state.disabled}
        oncompositionstart={() => { composing = true; commands.protectDraft(); }} oncompositionend={() => composing = false}
        onbeforeinput={(event) => edits.before(input, event)}
        oninput={(event) => {
          const appended = edits.after(input, event as InputEvent);
          if (state.readOnly || state.disabled) return;
          commands.edit(input.value, appended);
          flushSync(refresh);
        }}></textarea>
      {#if state.fieldWhy}<span class="st-visually-hidden" id={fieldReasonId}>{state.fieldWhy}</span>{/if}
    {/snippet}
    {#snippet renderLeftControls()}
      <div class="settings">
        {#if info?.settings}
          <ModelSettings {locale} settings={info.settings} locked={state.running || state.disabled || state.readOnly || !!commands.blocked()}/>
        {:else if info?.model}
          <SettingsMenu label={labels.lastModel} model groups={[]} display={info.model}/>
        {/if}
      </div>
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
</div>
<style>
  .compose { min-width: 0; padding: 0 .5rem .5rem; border-top: 1px solid var(--st-semantic-border-subtle); }
  .compose :global(.chat-composer-footer) { padding: 0; border: 0; }
  .compose :global(.chat-composer-surface) {
    border-radius: 0; padding: 0 .5rem; background: var(--st-semantic-surface-default);
    min-width: 0; overflow-y: auto; overflow-x: hidden;
  }
  textarea {
    box-sizing: border-box; field-sizing: content; resize: none; width: 100%; display: block;
    font: var(--remote-chat-input) var(--st-font-sans); color: inherit; background: transparent; border: 0;
    padding: .1875rem 0; min-height: 1.75rem; max-height: min(9rem, calc(var(--remote-viewport-height, 100dvh) * .3));
  }
  .shut, .shut :global(.chat-composer-surface) { background: var(--st-semantic-surface-subtle); }
  textarea:read-only { cursor: default; }
  textarea::placeholder { color: var(--st-semantic-text-muted); opacity: 1; }
  .shut textarea::placeholder { color: var(--st-semantic-text-secondary); }
  textarea:focus { outline: none; border: 0; box-shadow: none; }
  .compose :global(.chat-composer-footer > div > .flex), .compose :global(.ml-auto) {
    display: flex; align-items: center; gap: .375rem; min-width: 0;
  }
  .settings { display: grid; grid-template-columns: minmax(0, 14rem) minmax(0, 6rem); align-items: center;
    gap: .375rem; min-width: 0; padding-left: calc(2rem + .375rem); }
  .settings:empty { display: none; }
  .compose :global(.ml-auto) { margin-left: auto; flex: none; gap: .5rem; }
  .compose :global(.ml-auto button:focus-visible) { outline: 2px solid var(--st-semantic-border-interactive); outline-offset: 2px; }
  .compose :global(.ml-auto button) {
    --remote-action-background: var(--st-semantic-action-primary);
    width: 2rem; height: 2rem; display: grid; place-items: center; border: none; cursor: pointer;
    color: var(--st-semantic-action-primaryText, white); background: var(--remote-action-background); border-radius: .25rem;
  }
  .compose :global(.ml-auto button:disabled) { opacity: .6; cursor: default; }
  .compose :global(.ml-auto .chat-composer-stop-button) { color: var(--st-semantic-text-secondary); --remote-action-background: transparent; }
  .compose :global(.ml-auto .chat-composer-stop-button:hover:not(:disabled)) { --remote-action-background: var(--st-semantic-surface-subtle); }
  @media (any-pointer: coarse) {
    .compose :global(.ml-auto) { gap: 12px; }
    /* Keep the artwork on the 32 px row. Its native button includes the surrounding touch area. */
    .compose :global(.ml-auto button) {
      --remote-action-inset: 4px 6px 8px;
      box-sizing: border-box; width: 44px; height: 44px; position: relative;
      margin: -4px -6px -8px; padding: var(--remote-action-inset); background: transparent; border-radius: 0;
    }
    .compose :global(.ml-auto button)::before {
      content: ''; position: absolute; inset: var(--remote-action-inset); pointer-events: none;
      background: var(--remote-action-background); border-radius: .25rem;
    }
    .compose :global(.ml-auto button svg) { position: relative; }
  }
</style>
