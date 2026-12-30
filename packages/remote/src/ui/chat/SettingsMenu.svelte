<script lang="ts">
  import { tick } from 'svelte';
  import { MenuPopover, SelectableList, SelectableRow } from '@sentropic/design-system-svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ModelMark from './ModelMark.svelte';
  import type { SettingOption } from './contract.ts';

  let { label, value, display, groups, choose, model = false }: {
    label: string;
    value?: string;
    display: string;
    groups: { provider?: string; entries: readonly SettingOption[] }[];
    choose?(id: string): void;
    model?: boolean;
  } = $props();
  let open = $state(false);
  let trigger = $state<HTMLButtonElement | null>(null);
  let list = $state<HTMLDivElement>();
  const id = $props.id();
  function close() {
    open = false;
    trigger?.focus({ preventScroll: true });
  }
  async function show() {
    open = true;
    await tick();
    const selected = list?.querySelector<HTMLElement>('[aria-selected=true]') ?? list?.querySelector<HTMLElement>('[role=option]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView?.({ block: 'nearest' });
  }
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

{#snippet caption()}
  {#if model}<ModelMark model={display}/>{/if}
  <span>{display}</span>
{/snippet}
{#if choose && groups.length}
  <button type="button" bind:this={trigger} aria-label={label + ' · ' + display} aria-expanded={open}
    aria-haspopup="listbox" aria-controls={open ? id : undefined} onkeydown={keyboard}
    onclick={() => open ? close() : show()}>
    {@render caption()}<ChevronDown size={12} aria-hidden="true"/>
  </button>
  <MenuPopover {trigger} bind:open placement="top-start" {label} onkeydown={keyboard} class="remote-setting-menu">
    <div {id} bind:this={list}>
      <SelectableList {label} {value} onchange={next => {
        close();
        if (typeof next === 'string' && next !== value) choose?.(next);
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
    </div>
  </MenuPopover>
{:else}
  <span class="setting" role="group" aria-label={label} title={label}>{@render caption()}<ChevronDown size={12} aria-hidden="true"/></span>
{/if}

<style>
  button, .setting, strong {
    display: flex; align-items: center; gap: .375rem; min-width: 0; padding: 0 .25rem;
    font: var(--remote-chat-detail) var(--st-font-sans); color: var(--st-semantic-text-primary);
  }
  button { background: transparent; border: 0; cursor: pointer; }
  button, .setting { height: 2rem; }
  button :global(svg:last-child), .setting :global(svg:last-child) { margin-inline-start: auto; }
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
    button::after { content: ''; position: absolute; inset: -4px 0 -8px; }
    :global(.remote-setting-menu [role=option]) { min-height: 44px; }
  }
</style>
