<script lang="ts">
  import { tick } from 'svelte';
  import { Button, MenuPopover, SelectableList, SelectableRow } from '@sentropic/design-system-svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import { messages } from '../../i18n/messages.ts';
  import type { Locale } from '../../i18n/text.ts';
  import { words } from '../words.ts';
  import ModelMark from '../ModelMark.svelte';
  import Warning from './Warning.svelte';
  import type { Level } from './contract.ts';
  import type { Screen } from './index.ts';
  import type { Target } from './order.ts';

  let { locale, screen, last }: { locale: Locale; screen: Screen; last?: string } = $props();
  const labels = $derived(words(locale));
  const selection = $derived(screen.selection);
  const displayed = $derived(selection ?? screen.retained);
  const model = $derived(displayed?.current.model);
  const level = $derived(displayed?.current.level);
  const locked = $derived(screen.locked || !selection);
  const alternatives = $derived(displayed?.choices.filter(row => row.id !== model?.id) ?? []);
  const levels = $derived(displayed?.choices.find(row => row.id === model?.id)?.levels ?? []);
  const caption = $derived(messages['claude.session'][locale]);
  const name = $derived(model?.name ?? messages[screen.inspect ? 'claude.load' : 'claude.unavailable'][locale]);
  const effortName = $derived(level ? effort(level) : model && !levels.length ? messages['claude.effortOff'][locale] : '');
  const warning = $derived(screen.warning);
  function effort(item: Level) {
    switch (item.token) {
      case 'low': case 'medium': case 'high': case 'xhigh': case 'max':
        return messages[`claude.${item.token}`][locale];
      default: return item.label;
    }
  }

  let open = $state(false);
  let keyboardOpening = $state(false);
  let revision = $state<string>();
  let trigger = $state<HTMLButtonElement | null>(null);
  let content = $state<HTMLDivElement>();
  $effect(() => {
    if (!warning) return;
    return () => {
      void tick().then(() => {
        if (trigger?.isConnected && trigger.ownerDocument.activeElement === trigger.ownerDocument.body) {
          trigger.focus({ preventScroll: true });
        }
      });
    };
  });
  function close() {
    open = false;
    trigger?.focus({ preventScroll: true });
  }
  async function show(fromKeyboard: boolean) {
    revision = displayed?.revision;
    keyboardOpening = fromKeyboard;
    open = true;
    await tick();
    if (!open) return;
    const first = content?.querySelector<HTMLElement>('[role=option][aria-selected=true]:not([aria-disabled=true])') ??
      content?.querySelector<HTMLElement>('[role=option]:not([aria-disabled=true])') ?? content;
    first?.focus({ preventScroll: true });
    first?.scrollIntoView?.({ block: 'nearest' });
  }
  function choose(target: Target) {
    if ('inspect' in target ? screen.locked || !screen.inspect : locked || revision !== selection?.revision) return;
    close();
    screen.choose(target);
  }
  $effect.pre(() => {
    if (!open) return;
    if (revision !== displayed?.revision && !locked) close();
    else if (locked && content?.contains(content.ownerDocument.activeElement)) {
      const focused = content.ownerDocument.activeElement;
      void tick().then(() => {
        if (!open || !content) return;
        const { activeElement, body } = content.ownerDocument;
        if (activeElement === body || activeElement === focused && focused?.getAttribute('aria-disabled') === 'true') {
          content.focus({ preventScroll: true });
        }
      });
    }
  });
  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      void show(true);
    } else if (open && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }
  function focusout(event: FocusEvent) {
    const group = trigger?.parentElement;
    if (open && event.relatedTarget && !group?.contains(event.relatedTarget as Node)) open = false;
  }
</script>

<div class="picker" role="group" aria-label={caption} onfocusout={focusout}>
  <button type="button" bind:this={trigger} aria-label={[caption, name, effortName].filter(Boolean).join(' · ')}
    aria-haspopup="dialog" aria-expanded={open} onkeydown={keyboard} onclick={event => open ? close() : show(event.detail === 0)}>
    {#if model}<ModelMark model={model.provider.key}/>{/if}
    <span class="name">{name}</span>
    {#if effortName}<span class="effort">{effortName}</span>{/if}
    <ChevronDown size={14} aria-hidden="true"/>
  </button>
  <MenuPopover {trigger} bind:open placement="top-start" label={caption} closeOnEscape={false}
    onkeydown={keyboard} class="claude-picker-menu">
    <div class="details" class:keyboardOpening bind:this={content} tabindex="-1">
      {#if model}
        <div class="current">
          <strong>{model.name}</strong>
          {#if effortName}<span>{effortName}</span>{/if}
        </div>
      {/if}
      {#if screen.status === 'stale'}
        <div>{messages['claude.lastKnown'][locale]}</div>
      {/if}
      {#if screen.reason && screen.status !== 'pending'}
        <div>{messages[`claude.${screen.reason}`][locale]}</div>
      {/if}
      {#if screen.recover}
        <div>{messages['claude.menu'][locale]}</div>
      {/if}
      {#if last}
        <div class="last" role="group" aria-label={labels.lastModel} title={labels.lastModel}>
          {messages['claude.last'][locale]} <ModelMark model={last}/><span>{last}</span>
        </div>
      {/if}
      {#if model && alternatives.length}
        <SelectableList label={labels.model} value={model?.id} onchange={id => {
          if (typeof id === 'string') choose({ model: id });
        }}>
          <div role="group" aria-label={model.provider.name}>
            <strong class="provider"><ModelMark model={model.provider.key}/>{model.provider.name}</strong>
            {#each alternatives as item (item.id)}
              <SelectableRow value={item.id} disabled={locked}>{item.name}</SelectableRow>
            {/each}
          </div>
        </SelectableList>
      {/if}
      {#if level && levels.length}
        {#if levels.some(row => row.token === 'max')}
          <div>{messages['claude.maxHelp'][locale]}</div>
        {/if}
        <SelectableList label={labels.effort} value={level?.token} onchange={token => {
          if (typeof token === 'string' && token !== level?.token) choose({ level: token });
        }}>
          {#each levels as item (item.token)}
            <SelectableRow value={item.token} disabled={locked}>{effort(item)}</SelectableRow>
          {/each}
        </SelectableList>
      {/if}
      {#if screen.inspect}
        <div class="inspect">
          <Button variant="secondary" size="sm" aria-disabled={screen.locked || undefined}
            onclick={() => choose({ inspect: true })}>
            {messages[screen.recover ? 'claude.check' : 'claude.load'][locale]}
          </Button>
          <span>{messages['claude.inspect'][locale]}</span>
        </div>
      {/if}
    </div>
  </MenuPopover>
  {#if warning}
    <Warning {locale} {warning}/>
  {/if}
</div>

<style>
  .picker { min-width: 0; max-width: 24rem; }
  button {
    display: flex; align-items: center; gap: .375rem; height: 2rem; max-width: 100%;
    padding: 0 .5rem; border: 0; background: transparent; color: var(--st-semantic-text-primary);
    cursor: pointer; font: inherit; font-size: .6875rem; white-space: nowrap;
  }
  button :global(svg), .effort, .last :global(svg) { flex: none; }
  .name, .last span { overflow: hidden; text-overflow: ellipsis; }
  .effort, .last, .current span { color: var(--st-semantic-text-secondary); }
  .details { display: grid; gap: .375rem; padding: .5rem; overflow-wrap: anywhere; }
  .details:focus { outline: none; }
  .details.keyboardOpening:focus-visible {
    outline: 2px solid var(--st-component-control-focusRing, var(--st-semantic-border-interactive));
    outline-offset: -2px;
  }
  .current { display: flex; flex-wrap: wrap; gap: .125rem .375rem; }
  .inspect, .last, .provider { display: flex; align-items: center; gap: .375rem; }
  .last { white-space: nowrap; }
  .inspect :global(.st-button) { min-height: 44px; flex: none; font-size: .6875rem; }
  .inspect :global([aria-disabled]) { cursor: default; color: var(--st-semantic-text-secondary); }
  :global(.claude-picker-menu.st-menuPopover) {
    --st-component-menu-radius: 0;
    width: min(17rem, calc(100vw - 1rem)); min-width: 0; font-size: .75rem;
  }
  :global(.claude-picker-menu [role=option]) { min-height: 44px; border-radius: 0; }
  :global(.claude-picker-menu [role=option]:focus-visible) { outline-offset: -2px; }
  :global(.claude-picker-menu .st-selectableRow__content) { white-space: normal; overflow-wrap: anywhere; }
  :global([data-color-mode=dark] .claude-picker-menu) {
    --st-component-selectableRow-selectedText: var(--st-semantic-text-primary);
  }
  @media (any-pointer: coarse) {
    button { position: relative; }
    button::after { content: ''; position: absolute; inset: 0 0 -12px; min-width: 44px; min-height: 44px; }
  }
</style>
