<script lang="ts">
  import { ChevronDown } from '@lucide/svelte';
  import { createAttachmentKey } from 'svelte/attachments';
  import { tick } from 'svelte';
  import { Menu, MenuPopover, Tooltip } from '@sentropic/design-system-svelte';
  import type { HeaderService } from './SharedHeader.svelte.js';

  let { service, mutedSun, accountName, accountEmail, compact = false }: {
    service: HeaderService;
    mutedSun?: boolean;
    accountName?: string;
    accountEmail?: string;
    compact?: boolean;
  } = $props();
  let trigger = $state<HTMLButtonElement | null>(null);
  let open = $state(false);

  let panel = $state.raw<HTMLDivElement>();
  const indicatorId = $props.id();
  export function close(restore = true) {
    if (!open) return false;
    open = false;
    if (restore) trigger?.focus();
    return true;
  }
  export function restoreAccount(reopen: boolean) {
    trigger?.focus();
    if (reopen) {
      open = true;
      void tick().then(() => panel?.querySelector('button')?.focus());
    }
  }
  function outside(event: Event) {
    if (open && service.panelId && !trigger?.parentElement?.contains(event.target as Node)) close(false);
  }

  $effect(() => {
    if (!open || !trigger || !service.panelId) return;
    const owner = trigger.ownerDocument;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') close();
    }
    owner.addEventListener('keydown', escape, true);
    owner.addEventListener('pointerdown', outside);
    owner.addEventListener('focusin', outside);
    return () => {
      owner.removeEventListener('keydown', escape, true);
      owner.removeEventListener('pointerdown', outside);
      owner.removeEventListener('focusin', outside);
    };
  });

  const menuActions = $derived([...(service.items ?? []), ...(service.itemGroup?.items ?? [])]);
  const nameMenuActions = {
    [createAttachmentKey()]: (menu: HTMLElement) => {
      $effect(() => {
        menu.querySelectorAll('[role="menuitem"]').forEach((button, index) => {
          const name = menuActions[index]?.accessibleName;
          if (name) button.setAttribute('aria-label', name);
          else button.removeAttribute('aria-label');
        });
      });
    },
  };

  function select(value: string) {
    const item = menuActions.find(item => item.value === value);
    trigger?.focus();
    open = false;
    if (item && !item.disabled) item.onclick();
  }

  async function navigate(event: KeyboardEvent) {
    if (!service.items || !['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    open = true;
    await tick();
    const items = trigger?.parentElement?.querySelectorAll<HTMLElement>(service.panelId ? '.actions button:enabled' : '[role="menuitem"]:not(:disabled)');
    if (items?.length) items[event.key === 'ArrowUp' ? items.length - 1 : 0].focus();
  }
</script>

<svelte:window onkeydowncapture={event => {
  if (!service.panelId && open && event.key === 'Escape') close();
}} />

{#snippet button()}
  <button type="button" bind:this={trigger} class="site-control"
    class:wide={!!service.count || !!service.text} class:language={!!service.text}
    class:mobile-count={!!service.count && compact}
    title={service.tooltip ? undefined : service.label} aria-label={service.accessibleName ?? service.label}
    aria-pressed={service.pressed} aria-keyshortcuts={service.keyShortcuts}
    data-header-pin={service.pin ? '' : undefined}
    aria-controls={service.panelId}
    aria-describedby={service.indicator ? indicatorId : undefined}
    aria-haspopup={service.items && !service.panelId ? 'menu' : service.popup}
    aria-expanded={service.items ? open : service.expanded}
    onkeydown={navigate}
    onclick={(event) => {
      if (service.items) open = !open;
      else service.onclick?.(event);
    }}>
    {#if service.initials}
      <span class="initials" aria-hidden="true">{service.initials}</span>
    {:else if mutedSun}
      <span class="sun" aria-hidden="true"><service.icon size={16} strokeWidth={1.5} /></span>
    {:else}
      <service.icon size={service.size ?? 16} aria-hidden="true" />
    {/if}
    {#if service.indicator}<span class="indicator" aria-hidden="true"></span><span hidden id={indicatorId}>{service.indicator}</span>{/if}
    {#if service.count}<span aria-hidden="true" data-count>{compact && service.count > 99 ? '99+' : service.count}</span>{/if}
    {#if service.text}
      <span aria-hidden="true">{service.text}</span>
      <ChevronDown size={12} strokeWidth={2.35} aria-hidden="true" />
    {/if}
  </button>
{/snippet}

<span class="bar-control">
  {#if service.tooltip}
    <Tooltip content={service.tooltip} placement="bottom" class={service.pin ? 'pin-tooltip' : undefined} clamp>{@render button()}</Tooltip>
  {:else}
    {@render button()}
  {/if}
  {#if service.panelId && service.items}
    <div bind:this={panel} id={service.panelId} class="actions" hidden={!open}>
      {#if accountName}
        <div class="summary">
          <strong>{accountName}</strong>
          {#if accountEmail && accountEmail !== accountName}<span>{accountEmail}</span>{/if}
        </div>
      {/if}
      {#each service.items as action (action.value)}
        {#if action.explanation}<span class="summary">{action.explanation}</span>{/if}
        <button type="button" aria-label={action.accessibleName} disabled={action.disabled} aria-busy={action.busy} aria-pressed={action.selected}
          onclick={() => {
            if (!action.keepOpen) close();
            action.onclick();
          }}>
          {#if typeof action.icon === 'function'}<span aria-hidden="true"><action.icon size={16} /></span>{/if}
          {action.label}
        </button>
      {/each}
    </div>
  {:else if service.items}
    <MenuPopover label={service.label} placement="bottom-end" {trigger} bind:open>
      {#if accountName}
        <div class="summary">
          <strong>{accountName}</strong>
          {#if accountEmail && accountEmail !== accountName}<span>{accountEmail}</span>{/if}
        </div>
      {/if}
      <Menu dense label={service.label} {...nameMenuActions}
        items={[...service.items, ...(service.itemGroup ? [{ kind: 'group' as const, label: service.itemGroup.label }, ...service.itemGroup.items] : [])]}
        onselect={select} />
    </MenuPopover>
  {/if}
</span>

<style>
  .bar-control { display: inline-flex; position: relative; }
  .indicator { position: absolute; top: .2rem; right: .2rem; width: .45rem; height: .45rem;
    border-radius: 50%; background: var(--st-semantic-status-error, #cd2634); }
  .actions {
    position: absolute;
    z-index: 20;
    inset: calc(100% + .5rem) 0 auto auto;
    width: max-content;
    min-width: 12rem;
    max-width: calc(100vw - 5rem);
    max-height: calc(100dvh - 5rem);
    overflow: auto;
    padding: .25rem;
    border: 1px solid var(--st-semantic-border-subtle);
    border-radius: var(--st-radius-md);
    background: var(--st-semantic-surface-raised);
    box-shadow: 0 8px 24px #0002;
  }
  .actions button { display: flex; align-items: center; gap: .5rem; min-height: 44px; width: 100%;
    padding: .5rem .75rem; background: transparent; color: inherit; font: inherit; font-size: .875rem; cursor: pointer; }
  .actions button:is(:hover, :focus-visible, [aria-pressed="true"]) { background: var(--st-semantic-surface-subtle); }
  .actions button[aria-pressed="true"]::after { content: '✓'; margin-inline-start: auto; }
  .sun { display: flex; opacity: .65; }
  .summary {
    display: grid;
    padding: .75rem;
    max-width: min(20rem, 80vw);
    background: var(--st-semantic-surface-raised);
    overflow-wrap: anywhere;
    font-size: .875rem;
  }
  .site-control {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: .35rem;
    height: 2.25rem;
    width: 2.25rem;
    padding: 0;
    border: 1px solid var(--st-semantic-border-subtle);
    border-radius: var(--st-radius-md);
    background: var(--st-semantic-surface-default);
    color: var(--st-semantic-text-secondary);
    font: 650 .75rem/1 "Site Inter", var(--st-font-sans);
    cursor: pointer;
  }
  .site-control::after { content: ""; position: absolute; inset: -5px; }
  .wide { width: auto; padding-inline: .65rem; }
  .language { min-width: 4.8rem; }
  @media (max-width: 767px) {
    /* The tooltip has a box even at opacity zero. Anchor it inside the bar. */
    .bar-control :global(.pin-tooltip .st-tooltip__content) {
      left: auto;
      right: 0;
      transform: translateX(var(--st-tooltip-clampShift, 0px));
    }
    .mobile-count { width: 2.25rem; padding-inline: 0; }
    .mobile-count [data-count] {
      position: absolute;
      inset: -.3rem -.25rem auto auto;
      padding: .125rem .25rem;
      border-radius: var(--st-radius-pill);
      background: var(--st-semantic-surface-raised);
      border: 1px solid var(--st-semantic-border-subtle);
    }
  }
  .language[aria-expanded="true"] :global(svg:last-child) { transform: rotate(180deg); }
  .site-control:is(:hover, :focus-visible, [aria-expanded="true"]) {
    color: var(--st-semantic-text-primary);
    background: var(--st-semantic-surface-subtle);
    border-color: var(--st-semantic-action-primary);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--st-semantic-action-primary) 14%, transparent);
  }
  .initials {
    display: grid;
    place-items: center;
    width: 1.5rem;
    height: 1.5rem;
    background: var(--st-semantic-surface-subtle);
    color: var(--st-semantic-text-primary);
    font-size: .6875rem;
    font-weight: 700;
    border-radius: var(--st-radius-md);
  }
</style>
