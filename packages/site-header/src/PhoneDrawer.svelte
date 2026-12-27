<script lang="ts">
  import { tick } from 'svelte';
  import { Drawer } from '@sentropic/design-system-svelte';
  import { Check, Menu } from '@lucide/svelte';
  import BarControl from './BarControl.svelte';
  import type { HeaderAction, HeaderService } from './SharedHeader.svelte.js';

  let { title, closeLabel, services, groups, accountLabel, accountName, accountEmail }: {
    title?: string;
    closeLabel: string;
    services: HeaderService[];
    groups: { label: string; items: HeaderAction[] }[];
    accountLabel?: string;
    accountName?: string;
    accountEmail?: string;
  } = $props();

  const accountId = $props.id();
  let open = $state(false);

  async function run(action: () => void) {
    open = false;
    // Allow Drawer to restore focus before the next dialog captures its opener.
    await tick();
    await tick();
    action();
  }
</script>

<BarControl service={{ label: 'Menu', icon: Menu, size: 20, expanded: open,
  popup: 'dialog', onclick: () => { open = true; } }} />
<Drawer bind:open title="Menu" {closeLabel} aria-describedby={accountLabel ? accountId : undefined}>
  <div class="drawer">
    {#if title}<strong>{title}</strong>{/if}
    {#each services as service}
      {#if service.items}
        {#each service.items as action}
          <button type="button" disabled={action.disabled} onclick={() => run(action.onclick)}>
            {#if typeof action.icon === 'function'}<span aria-hidden="true"><action.icon size={16} /></span>{/if}
            {action.label}
          </button>
        {/each}
      {:else if service.onclick}
        {@const activate = service.onclick}
        <button type="button" onclick={() => run(activate)}>
          <service.icon size={16} aria-hidden="true" />{service.label}
        </button>
      {/if}
    {/each}
    {#each groups as group, index}
      <section aria-label={group.label}>
        {#if index === groups.length - 1 && accountName}
          <strong id={accountId}>{accountName}</strong>
          {#if accountEmail && accountEmail !== accountName}<span>{accountEmail}</span>{/if}
        {:else}
          <strong>{group.label}</strong>
        {/if}
        {#each group.items as item}
          <button type="button" disabled={item.disabled} aria-pressed={item.selected}
            onclick={() => run(item.onclick)}>
            {#if typeof item.icon === 'function'}<span aria-hidden="true"><item.icon size={16} /></span>{/if}
            {item.label}
            {#if item.selected}<Check size={16} aria-hidden="true" />{/if}
          </button>
        {/each}
      </section>
    {/each}
  </div>
</Drawer>

<style>
  .drawer, section { display: grid; min-width: 0; font-size: .875rem; overflow-wrap: anywhere; }
  section { margin-top: .5rem; padding-top: .75rem; border-top: 1px solid var(--st-semantic-border-subtle); }
  button {
    display: flex;
    align-items: center;
    gap: .75rem;
    min-height: 44px;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: start;
    border: 0;
    cursor: pointer;
  }
  button:enabled:hover { background: var(--st-semantic-surface-subtle); }
  button:disabled { opacity: .6; cursor: default; }
  span[aria-hidden] { display: inline-flex; }
</style>
