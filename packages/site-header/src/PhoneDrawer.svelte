<script lang="ts">
  import { tick } from 'svelte';
  import { Drawer } from '@sentropic/design-system-svelte';
  import { Check, ChevronDown, Menu } from '@lucide/svelte';
  import BarControl from './BarControl.svelte';
  import type { HeaderAction, HeaderService } from './SharedHeader.svelte.js';

  let { title, menuTitle, closeLabel, services, groups, accountLabel, accountName, accountEmail, initials, accountItems }: {
    title?: string;
    menuTitle: string;
    closeLabel: string;
    services: HeaderService[];
    groups: { label: string; items: HeaderAction[] }[];
    accountLabel: string;
    accountName?: string;
    accountEmail?: string;
    initials?: string;
    accountItems: HeaderAction[];
  } = $props();

  const accountId = $props.id();
  let open = $state(false);
  let expanded = $state(true);

  let menu: ReturnType<typeof BarControl>;
  let account: HTMLDivElement;
  export function close(restore = true) {
    if (!open) return false;
    open = false;
    if (restore) menu.restoreAccount(false);
    return true;
  }
  export function restoreAccount(reopen: boolean) {
    menu.restoreAccount(false);
    if (reopen) {
      expanded = open = true;
      void tick().then(() => tick()).then(() => account?.querySelector<HTMLButtonElement>('.action')?.focus());
    }
  }

  async function run(action: () => void) {
    open = false;
    // Allow Drawer to restore focus before the next dialog captures its opener.
    await tick();
    await tick();
    action();
  }
</script>

<BarControl bind:this={menu} service={{ label: 'Menu', icon: Menu, size: 20, expanded: open,
  popup: 'dialog', onclick: () => { open = true; } }} />
<Drawer bind:open title={menuTitle} {closeLabel} aria-describedby={accountName ? accountId : undefined}>
  <div class="drawer">
    {#if title}<strong class="title">{title}</strong>{/if}
    {#each services as service}
      {#if service.items}
        {#each service.items as action}
          <button type="button" aria-label={action.accessibleName} class:danger={action.danger} disabled={action.disabled} onclick={() => run(action.onclick)}>
            {#if typeof action.icon === 'function'}<span aria-hidden="true"><action.icon size={16} /></span>{/if}
            {action.label}
          </button>
        {/each}
        {#if service.itemGroup}
          <section aria-label={service.itemGroup.label}>
            <strong role="heading" aria-level="2">{service.itemGroup.label}</strong>
            {#each service.itemGroup.items as item}
              <button type="button" aria-label={item.accessibleName} disabled={item.disabled} onclick={() => run(item.onclick)}>
                {item.label}
              </button>
            {/each}
          </section>
        {/if}
      {:else if service.onclick}
        {@const activate = service.onclick}
        <button type="button" onclick={() => run(activate)}>
          <service.icon size={16} aria-hidden="true" />{service.label}
        </button>
      {/if}
    {/each}
    {#each groups as group}
      <section aria-label={group.label}>
        <strong>{group.label}</strong>
        {#each group.items as item}
          <button type="button" disabled={item.disabled} aria-pressed={item.selected}
            onclick={() => run(item.onclick)}>
            {item.label}
            {#if item.selected}<Check size={16} aria-hidden="true" />{/if}
          </button>
        {/each}
      </section>
    {/each}
  </div>
  {#snippet footer()}
    <div class="account" bind:this={account}>
      {#if accountName}
        <button type="button" aria-label={accountLabel} aria-expanded={expanded} onclick={() => { expanded = !expanded; }}>
          <span class="initials" aria-hidden="true">{initials}</span>
          <span class="identity">
            <span id={accountId}>{accountName}</span>
            {#if accountEmail && accountEmail !== accountName}<small>{accountEmail}</small>{/if}
          </span>
          <ChevronDown size={16} aria-hidden="true" />
        </button>
      {/if}
      {#if !accountName || expanded}
        {#each accountItems as item}
          {#if item.explanation}<span>{item.explanation}</span>{/if}
          <button type="button" class="action" aria-label={item.accessibleName} aria-busy={item.busy} disabled={item.disabled} onclick={() => run(item.onclick)}>
            {#if typeof item.icon === 'function'}<span aria-hidden="true"><item.icon size={16} /></span>{/if}
            {item.label}
          </button>
        {/each}
      {/if}
    </div>
  {/snippet}
</Drawer>

<style>
  .drawer, section, .account { display: grid; min-width: 0; font-size: .875rem; overflow-wrap: anywhere; }
  .title { padding-block: .5rem; color: var(--st-semantic-action-primary); border-bottom: 1px solid var(--st-semantic-border-subtle); }
  section { margin-top: 1rem; }
  section strong { color: var(--st-semantic-text-secondary); font-size: .75rem; text-transform: uppercase; letter-spacing: .04em; }
  section button { justify-content: space-between; }
  .account { width: 100%; gap: .5rem; overflow: auto; max-height: 40dvh; }
  .account button { padding: .5rem .75rem; }
  .identity { display: grid; flex: 1; min-width: 0; font-weight: 500; }
  small { color: var(--st-semantic-text-secondary); }
  .initials { place-items: center; width: 2rem; height: 2rem; background: var(--st-semantic-surface-subtle); border-radius: var(--st-radius-md); font-weight: 700; }
  .account button[aria-expanded="true"] > :global(svg) { transform: rotate(180deg); }
  .account .action { border: 1px solid var(--st-semantic-border-subtle); border-radius: var(--st-radius-md); }
  button {
    display: flex;
    align-items: center;
    gap: .5rem;
    padding: 0;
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
  .danger { color: var(--st-component-menu-dangerText, var(--st-semantic-feedback-error)); }
  .danger:enabled:is(:hover, :focus-visible) {
    background: var(--st-component-menu-dangerHoverBackground,
      var(--st-component-control-hoverBackground, var(--st-semantic-surface-subtle)));
  }
  span[aria-hidden] { display: inline-grid; }
</style>
