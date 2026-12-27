<script lang="ts">
  import { ChevronDown } from '@lucide/svelte';
  import { tick } from 'svelte';
  import { Menu, MenuPopover } from '@sentropic/design-system-svelte';
  import type { HeaderService } from './SharedHeader.svelte.js';

  let { service, mutedSun, accountName, accountEmail }: {
    service: HeaderService;
    mutedSun?: boolean;
    accountName?: string;
    accountEmail?: string;
  } = $props();
  let trigger = $state<HTMLButtonElement | null>(null);
  let open = $state(false);

  function select(value: string) {
    const item = service.items?.find(item => item.value === value);
    trigger?.focus();
    open = false;
    if (item && !item.disabled) item.onclick();
  }

  async function navigate(event: KeyboardEvent) {
    if (!service.items || !['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) return;
    event.preventDefault();
    open = true;
    await tick();
    const items = trigger?.parentElement?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)');
    if (items?.length) items[event.key === 'ArrowUp' ? items.length - 1 : 0].focus();
  }
</script>

<svelte:window onkeydowncapture={event => {
  if (open && event.key === 'Escape') trigger?.focus();
}} />

<span class="bar-control">
  <button type="button" bind:this={trigger} class="site-control"
    class:wide={!!service.count || !!service.text} class:language={!!service.text}
    title={service.label} aria-label={service.accessibleName ?? service.label}
    aria-haspopup={service.items ? 'menu' : service.popup}
    aria-expanded={service.items ? open : service.expanded}
    onkeydown={navigate}
    onclick={() => {
      if (service.items) open = !open;
      else service.onclick?.();
    }}>
    {#if service.initials}
      <span class="initials" aria-hidden="true">{service.initials}</span>
    {:else if mutedSun}
      <span class="sun" aria-hidden="true"><service.icon size={16} strokeWidth={1.5} /></span>
    {:else}
      <service.icon size={service.size ?? 16} aria-hidden="true" />
    {/if}
    {#if service.count}<span aria-hidden="true" data-count>{service.count}</span>{/if}
    {#if service.text}
      <span aria-hidden="true">{service.text}</span>
      <ChevronDown size={12} strokeWidth={2.35} aria-hidden="true" />
    {/if}
  </button>
  {#if service.items}
    <MenuPopover label={service.label} placement="bottom-end" {trigger} bind:open>
      {#if accountName}
        <div class="summary">
          <strong>{accountName}</strong>
          {#if accountEmail && accountEmail !== accountName}<span>{accountEmail}</span>{/if}
        </div>
      {/if}
      <Menu dense label={service.label} items={service.items} onselect={select} />
    </MenuPopover>
  {/if}
</span>

<style>
  .bar-control { display: inline-flex; }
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
