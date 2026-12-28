<script lang="ts">
  import { tick } from 'svelte';
  import { MenuPopover, SelectableList, SelectableRow } from '@sentropic/design-system-svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ModelMark from './ModelMark.svelte';
  import type { SettingOption } from './contract.ts';

  let { label, value, display, groups, choose, model = false, provider, revision, locked = false, help }: {
    label: string;
    value?: string;
    display: string;
    groups: { provider?: string; entries: readonly SettingOption[] }[];
    choose?(id: string): void;
    model?: boolean;
    provider?: 'anthropic';
    revision?: string;
    locked?: boolean;
    help?: string;
  } = $props();
  let open = $state(false);
  let openedAt = $state<string>();
  let trigger = $state<HTMLButtonElement | null>(null);
  let list = $state<HTMLDivElement>();
  const id = $props.id();
  function close() {
    open = false;
    trigger?.focus({ preventScroll: true });
  }
  async function show() {
    if (locked) return;
    openedAt = revision;
    open = true;
    await tick();
    if (!open) return;
    // MenuPopover sets a menu ID for its own Menu. This panel contains a listbox instead.
    const options = list?.querySelector<HTMLElement>('[role=listbox]');
    if (options && trigger) {
      options.id = id + '-options';
      if (help) options.setAttribute('aria-describedby', id + '-help');
      trigger.setAttribute('aria-controls', options.id);
    }
    const selected = list?.querySelector<HTMLElement>('[aria-selected=true]') ?? list?.querySelector<HTMLElement>('[role=option]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: 'nearest' });
  }
  $effect(() => {
    if (open && (locked || openedAt !== revision)) {
      if (list?.contains(list.ownerDocument.activeElement)) close();
      else open = false;
    }
  });
  function keyboard(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing) return;
    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      void show();
    } else if (open && (event.key === 'Escape' || event.key === 'Tab')) {
      if (event.key === 'Escape') event.preventDefault();
      close();
    }
  }
</script>

{#snippet chevron()}<ChevronDown size={14} aria-hidden="true"/>{/snippet}
{#snippet caption(inlineChevron = false)}
  {#if provider === 'anthropic' || model}<ModelMark model={provider ?? display}/>{/if}
  <span>{display}{#if inlineChevron}{@render chevron()}{/if}</span>
{/snippet}
{#if choose && groups.length}
  <button type="button" bind:this={trigger} aria-label={label + ' · ' + display} aria-expanded={open}
    class:session={!!revision} aria-disabled={locked || undefined}
    aria-haspopup="listbox" aria-controls={open ? id : undefined} onkeydown={keyboard}
    onclick={() => open ? close() : show()}>
    {@render caption(!!revision)}{#if !revision}{@render chevron()}{/if}
  </button>
  <MenuPopover {trigger} bind:open placement={revision && !provider ? 'top-end' : 'top-start'} {label} onkeydown={keyboard}
    class={revision ? 'remote-setting-menu session-menu' : 'remote-setting-menu'}>
    <div {id} bind:this={list}>
      <SelectableList {label} {value} onchange={next => {
        close();
        if (!locked && openedAt === revision && typeof next === 'string' && next !== value) choose?.(next);
      }}>
        {#each groups as group}
          <div role="group" aria-label={group.provider ?? label}>
            {#if group.provider}<strong><ModelMark model={group.provider}/>{group.provider}</strong>{/if}
            {#each group.entries as item (item.id)}
              <SelectableRow value={item.id}>{item.label}</SelectableRow>
            {/each}
          </div>
        {/each}
      </SelectableList>
      {#if help}<div class="help" id={id + '-help'}>{help}</div>{/if}
    </div>
  </MenuPopover>
{:else}
  <span class="setting" title={label}>{@render caption()}</span>
{/if}

<style>
  button, .setting, strong {
    display: flex; align-items: center; gap: .375rem; min-width: 0; padding: 0 .25rem;
    font-size: .6875rem; color: var(--st-semantic-text-primary);
  }
  button { background: transparent; border: 0; cursor: pointer; height: 2rem; }
  .session { min-width: 44px; min-height: 44px; height: auto; }
  .session[aria-disabled] { cursor: default; color: var(--st-semantic-text-secondary); }
  /* Reserve the arrow's width so it stays on the last line even when the name wraps. */
  .session span {
    --arrow-space: calc(14px + .375rem);
    padding-inline-end: var(--arrow-space); overflow-wrap: anywhere; white-space: normal; text-align: start;
  }
  .session span :global(svg) {
    display: inline-block; vertical-align: middle; margin-inline: .375rem calc(-1 * var(--arrow-space));
  }
  .help { padding: .25rem .75rem; font-size: .75rem; color: var(--st-semantic-text-secondary); }
  :global(.session-menu.st-menuPopover) {
    min-width: 0; width: min(15rem, calc(100vw - 5.5rem)); max-width: none;
  }
  :global(.session-menu [role=option]) { min-height: 44px; border-radius: 0; font-size: .75rem; }
  :global(.session-menu [role=option]:focus-visible) { outline-offset: -2px; }
  :global(.session-menu .st-selectableRow__content) { white-space: normal; overflow-wrap: anywhere; }
  span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  button :global(svg), .setting :global(svg) { flex: none; }
  strong { padding: .25rem .75rem; }
  :global(.remote-setting-menu.st-menuPopover) {
    --st-component-menu-minWidth: min(15rem, calc(100vw - 1rem));
    --st-component-menu-fontSize: .6875rem;
    --st-component-menu-radius: 0;
  }
  :global([data-color-mode=dark] .remote-setting-menu.st-menuPopover) {
    --st-component-selectableRow-selectedText: var(--st-semantic-text-primary);
  }
  @media (any-pointer: coarse) {
    button { position: relative; min-width: 44px; }
    button:not(.session)::after { content: ''; position: absolute; inset: 0 0 -12px; }
    :global(.remote-setting-menu [role=option]) { min-height: 44px; }
  }
</style>
