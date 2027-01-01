<script lang="ts">
  import { flushSync, tick } from 'svelte';
  import Send from '@lucide/svelte/icons/send';
  import Square from '@lucide/svelte/icons/square';
  import Plus from '@lucide/svelte/icons/plus';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import SpeechControl from '@sentropic/chat-ui/speech/SpeechControl.svelte';
  import ChatComposer from '@sentropic/chat-ui/components/ChatComposer.svelte';
  import ChatComposerActions from '@sentropic/chat-ui/components/ChatComposerActions.svelte';
  import AttachmentBand from '@sentropic/chat-ui/documents/AttachmentBand.svelte';
  import ImageLightbox from '@sentropic/chat-ui/documents/ImageLightbox.svelte';
  import { buildAttachmentBandItems } from '@sentropic/chat-core/runtime/documents/attachmentState';
  import { messages } from '../i18n/messages.ts';
  import type { Commands } from './commands.ts';
  import type { ControlState } from './controls.ts';
  import type { ConversationProps } from './contract.ts';
  import { draftInput } from './drafts.ts';
  import { fileAccept } from './files.ts';
  import SettingsMenu from './SettingsMenu.svelte';
  import ModelSettings from './ModelSettings.svelte';
  import { words } from './words.ts';
  type Props = Pick<ConversationProps, 'locale'> & {
    height: number;
    state: ControlState;
    commands: Commands;
    refresh(): void;
    info?: ReturnType<NonNullable<ConversationProps['metadata']>>;
    /** The person writes: nothing speaks over it. */
    write?(active: boolean): void;
    /** Absent in a browser without speech. */
    handsFree?: { on: boolean; toggle(): void };
  };
  let { locale, state: controls, commands, height, refresh, info, write, handsFree }: Props = $props();
  const fieldReasonId = $props.id();
  let input: HTMLTextAreaElement;
  let picker = $state<HTMLInputElement>();
  let preview = $state<{ src: string; alt: string } | null>(null);
  let composing = false;
  const edits = draftInput();
  const touch = () => input?.ownerDocument.defaultView?.matchMedia('(hover: none) and (pointer: coarse)').matches === true;
  const label = $derived(messages[controls.actionKey][locale]);
  const actionLabels = $derived.by(() => {
    const sendLabel = controls.running ? messages['chat.send'][locale] : label;
    return () => sendLabel;
  });
  const labels = $derived(words(locale));
  const writing = $derived(labels.write);
  const fileWords = $derived(messages['chat.files.add'][locale]);
  const offered = $derived(controls.readOnly || controls.disabled || controls.fieldWhy || controls.running ? undefined : controls.fileOffer);
  const items = $derived(buildAttachmentBandItems(controls.draftFiles.map(file => ({
    ...file, kind: file.type === 'image' ? 'image' : 'file', state: 'ready',
    mimeType: messages[controls.unsentFiles.includes(file.id) ? 'chat.notSent' : 'chat.files.ready'][locale],
  }))));
  function pick(files: readonly File[]) {
    if (offered) void commands.addFiles(files, input.ownerDocument);
  }
  function paste(event: ClipboardEvent) {
    const data = event.clipboardData;
    if (!offered || !data) return;
    const files = data.files.length ? [...data.files] : [...data.items].flatMap(item => item.getAsFile() ?? []);
    if (files.length) { event.preventDefault(); pick(files); }
  }
  function drag(event: DragEvent) {
    if (offered && event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }
  function drop(event: DragEvent) {
    if (!offered || !event.dataTransfer?.files.length) return;
    event.preventDefault();
    pick([...event.dataTransfer.files]);
  }
  export function focus() { input.focus(); }
  export async function reuse(text: string, refused = false) {
    if (controls.readOnly || controls.disabled) return;
    write?.(true);
    // Preserve an unsent draft when bringing a previous turn back into it.
    const value = controls.draft && !(refused && controls.draft === text) ? controls.draft + '\n' + text : text;
    commands.edit(value);
    refresh();
    await tick();
    focus();
    input.setSelectionRange(value.length, value.length);
  }
  function send() {
    if (composing || controls.running || controls.blocked || commands.blocked()) return;
    commands.send(input.value);
    if (!touch()) focus();
    write?.(false);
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
  $effect(() => { controls.draft; controls.fieldWhy; height; fit(); });
  $effect(() => {
    const win = input.ownerDocument.defaultView!;
    if (win.CSS?.supports?.('field-sizing', 'content')) return;
    const resize = new win.ResizeObserver(fit);
    resize.observe(input);
    return () => resize.disconnect();
  });
</script>
{#snippet empty()}{/snippet}
<div class="compose" class:shut={controls.readOnly || !!controls.fieldWhy} role="presentation" ondragover={drag} ondrop={drop}>
  <ChatComposer mode="ai" value={controls.draft} disabled={controls.disabled} ariaLabel={writing}
    surfaceRole="group" tabIndex={-1} autoGrow containerHeight={height} onKeyDown={key} renderFloatingLayer={empty}>
    {#snippet renderComposerSurface()}
      {#if controls.restoredNotice}<p class="file-status" role="status">{controls.restoredNotice}</p>{/if}
      {#if controls.fileError}<p class="file-error" role="alert">{messages[`chat.why.${controls.fileError}`][locale]}</p>{/if}
      {#if controls.preparingFiles}<p class="file-status" role="status">{messages['chat.files.preparing'][locale]}</p>{/if}
      <AttachmentBand {items} onRemove={controls.readOnly || controls.disabled ? undefined : item => commands.removeFile(item.composerAttachmentId)}
        onEnlarge={(item, src) => (preview = { src, alt: item.fileName })}
        removeLabel={messages['chat.files.remove'][locale]} enlargeLabel={messages['chat.files.enlarge'][locale]}/>
      <textarea bind:this={input} value={controls.draft} rows={1} autocomplete="off" spellcheck={false}
        placeholder={controls.fieldWhy || writing} aria-label={writing} aria-describedby={controls.fieldWhy ? fieldReasonId : undefined}
        title={controls.fieldWhy || undefined} readonly={controls.readOnly} disabled={controls.disabled}
        oncompositionstart={() => { composing = true; commands.protectDraft(); }} oncompositionend={() => composing = false}
        onbeforeinput={(event) => edits.before(input, event)} onpaste={paste} onpointerdown={() => write?.(true)} onfocus={() => write?.(true)} onblur={() => write?.(false)}
        oninput={(event) => {
          write?.(!!input.value.trim());
          const appended = edits.after(input, event as InputEvent);
          if (controls.readOnly || controls.disabled) return;
          commands.edit(input.value, appended);
          flushSync(refresh);
        }}></textarea>
      {#if controls.fieldWhy}<span class="st-visually-hidden" id={fieldReasonId}>{controls.fieldWhy}</span>{/if}
    {/snippet}
    {#snippet renderLeftControls()}
      <div class="left-controls">
        {#if offered}
          <input type="file" hidden bind:this={picker} accept={fileAccept(offered)} multiple={!touch()}
            onchange={({ currentTarget }) => { pick([...(currentTarget.files ?? [])]); currentTarget.value = ''; }}/>
          <SettingsMenu label={fileWords} display="" groups={[{ entries: [{ id: 'files', label: fileWords }] }]}
            choose={() => { if (!controls.preparingFiles) picker?.click(); }}>
            {#snippet triggerIcon()}<Plus size={16} aria-hidden="true"/>{/snippet}
            {#snippet itemIcon()}<Paperclip size={16} aria-hidden="true"/>{/snippet}
          </SettingsMenu>
        {/if}
        <div class="settings">
          {#if info?.settings}
            <ModelSettings {locale} settings={info.settings} locked={controls.running || controls.disabled || controls.readOnly || !!commands.blocked()}/>
          {:else if info?.model}
            <SettingsMenu label={labels.lastModel} model groups={[]} display={info.model}/>
          {/if}
        </div>
        {#if handsFree}
          <SpeechControl kind="hands-free" label={labels.handsFree} on={handsFree.on} onclick={handsFree.toggle}/>
        {/if}
      </div>
    {/snippet}
    {#snippet renderRightActions()}
      <ChatComposerActions labels={actionLabels}
        showStopButton={controls.running} stopLabel={label} stopInFlight={controls.blocked}
        onStopAssistant={() => commands.stop()} primaryDisabled={controls.running || controls.blocked} onPrimaryAction={send}>
        {#snippet renderStopIcon()}<Square size={16} fill="currentColor"/>{/snippet}
        {#snippet renderSendIcon()}<Send size={16}/>{/snippet}
      </ChatComposerActions>
    {/snippet}
  </ChatComposer>
</div>
{#if preview}
  <ImageLightbox image={preview} onClose={() => preview = null} closeLabel={messages['chat.files.close'][locale]}
    downloadLabel={messages['chat.files.download'][locale]}/>
{/if}
<style>
  .compose { min-width: 0; padding: 0 .5rem .5rem; border-top: 1px solid var(--st-semantic-border-subtle); }
  .compose :global(.chat-composer-footer) { padding: 0; border: 0; }
  .compose :global(.chat-composer-surface) {
    border-radius: 0; padding: .375rem .25rem 0; background: var(--st-semantic-surface-default);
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
    gap: .375rem; min-width: 0; }
  .settings:empty { display: none; }
  .left-controls { display: flex; align-items: center; min-width: 0; gap: .375rem; }
  .left-controls:has(> .settings:only-child:empty) { display: none; }
  .file-error, .file-status { margin: .25rem 0; font: var(--remote-chat-detail) var(--st-font-sans); }
  .file-error { color: var(--st-semantic-text-danger, var(--st-semantic-text-primary)); }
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
    /* Keep the 44 px hands-free touch area aligned to the 32 px row, matching Send and SettingsMenu. */
    .left-controls :global(.speech-icon) { display: flex; position: relative; margin: -4px 0 -8px; }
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
