<script lang="ts">
  import { Check, CircleAlert, Clock, Copy, Ellipsis, Globe, History, Lock, Plus, Trash2, Users } from '@lucide/svelte';
  import { IconButton, Menu, MenuPopover, SelectableRow, Tooltip } from '@sentropic/design-system-svelte';
  import { onDestroy, tick } from 'svelte';
  import type { PageSummary } from '../../../core/src/ports/pages.ts';
  import { publicAccessCopy as copy } from '../../../core/src/public-access-copy.ts';
  import { locale, translate } from './locale.ts';
  import { accessChoice, accessLabels, accessMarks, type AccessChoice } from './public-access.ts';

  let { entry, primary, phone, canDelete, busy, onprimary, onremove, oncopy, onvisibility }: {
    entry: PageSummary;
    primary?: 'versions' | 'new' | 'access';
    phone: boolean;
    canDelete: boolean;
    busy: boolean;
    onprimary: (opener: HTMLElement) => void;
    onremove: (opener: HTMLElement) => void;
    oncopy: (message: string) => void;
    onvisibility?: (choice: AccessChoice, opener: HTMLElement) => void;
  } = $props();

  let menuOpen = $state(false);
  let trigger = $state<HTMLElement | null>(null);
  let feedback = $state('');
  let copied = $state(false);
  let timer: ReturnType<typeof setTimeout>;
  const href = $derived(entry.lastPublishedAt ? '/p/' + entry.id : undefined);
  const exact = $derived(new Intl.DateTimeFormat($locale, { dateStyle: 'medium', timeStyle: 'short' }));
  const day = $derived(new Intl.DateTimeFormat($locale, { day: 'numeric', month: 'short', year: 'numeric' }));
  const action = $derived(primary === 'access' ? $translate('Gérer les accès', 'Manage access')
    : primary === 'new' ? $translate('Nouvelle version', 'New version') : $translate('Versions', 'Versions'));
  const remove = $derived($translate('Supprimer', 'Delete'));
  const actions = $derived($translate('Actions', 'Actions'));
  const marks = $derived(accessMarks(entry));
  const nextAccess = $derived(accessChoice(entry) === 'private' ? 'neutral' : 'private');
  const accessAction = $derived(onvisibility && entry.visibility && (href || nextAccess === 'private') ? {
    value: 'visibility', label: nextAccess === 'neutral' ? $translate(...copy.open) : $translate(...copy.close),
    icon: nextAccess === 'neutral' ? Globe : Lock, disabled: busy,
  } : undefined);
  const markIcons = { globe: Globe, clock: Clock, alert: CircleAlert };

  function relative(value: string) {
    const date = new Date(value);
    const midnight = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
    const age = Math.round((midnight(new Date()) - midnight(date)) / 86_400_000);
    if (age === 0 || age === 1) {
      const time = new Intl.DateTimeFormat($locale, { hour: '2-digit', minute: '2-digit' }).format(date);
      const relativeDay = new Intl.RelativeTimeFormat($locale, { numeric: 'auto' }).format(-age, 'day');
      return relativeDay[0].toLocaleUpperCase($locale) + relativeDay.slice(1) + ', ' + time;
    }
    return age > 1 && age < 300
      ? new Intl.DateTimeFormat($locale, { day: 'numeric', month: 'short' }).format(date)
      : day.format(date);
  }

  async function toggleMenu(event: MouseEvent) {
    trigger = event.currentTarget as HTMLElement;
    menuOpen = !menuOpen;
    if (menuOpen) {
      await tick();
      const panel = trigger?.closest('.page-row')?.querySelector('.page-menu');
      (panel?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? panel?.querySelector<HTMLElement>('[role="menu"]'))?.focus({ preventScroll: true });
    }
  }

  function menuKeydown(event: KeyboardEvent) {
    if (!menuOpen || (event.key !== 'Escape' && event.key !== 'Tab')) return;
    if (event.key === 'Escape') event.preventDefault();
    menuOpen = false;
    trigger?.focus({ preventScroll: true });
  }

  async function select(value: string) {
    if (!trigger) return;
    menuOpen = false;
    trigger.focus({ preventScroll: true });
    if (value === 'delete') {
      onremove(trigger);
      return;
    }
    if (value === 'visibility') {
      onvisibility?.(nextAccess, trigger);
      return;
    }
    if (!href) return;
    try {
      await navigator.clipboard.writeText(new URL(href, location.origin).href);
      copied = true;
      feedback = $translate('Lien copié', 'Link copied');
      oncopy(feedback + ' · ' + entry.title);
    } catch {
      copied = false;
      feedback = $translate('Impossible de copier le lien', 'Could not copy the link');
      oncopy($translate('Impossible de copier le lien. Ouvre la page pour copier son adresse.', 'Could not copy the link. Open the page to copy its address.'));
    }
    clearTimeout(timer);
    timer = setTimeout(() => { feedback = ''; copied = false; }, copied ? 2000 : 5000);
  }

  onDestroy(() => clearTimeout(timer));
</script>

{#snippet indicators()}
  {#each marks as mark (mark)}
    {@const Icon = markIcons[mark]}
    {@const [fr, en] = accessLabels[mark === 'alert' && entry.publicClosed ? 'closed' : mark]}
    {@const label = $translate(fr, en)}
    <Tooltip content={label} class="page-access" role="img" aria-label={label} data-alert={mark === 'alert' ? '' : undefined}>
      <Icon size={16} aria-hidden="true" />
    </Tooltip>
  {/each}
{/snippet}

<li class="page-row" data-page-id={entry.id}>
  {#if href && entry.lastPublishedAt}
    {@const timestamp = entry.lastPublishedAt}
    <SelectableRow {href} class="page-link">
      {entry.title}
      {#snippet caption()}
        <span class="page-meta">
          <time class="page-when" datetime={timestamp} title={exact.format(Date.parse(timestamp))}>{relative(timestamp)}</time>
          {@render indicators()}
        </span>
      {/snippet}
    </SelectableRow>
  {:else}
    <div class="page-link page-unpublished">
      <span class="st-selectableRow__label">{entry.title}</span>
      <span class="page-caption page-meta">
        <span class="page-when">{$translate('Pas encore publiée', 'Not published yet')}</span>{@render indicators()}
      </span>
    </div>
  {/if}
  <div class="page-tools">
    {#if primary}
      <Tooltip content={primary === 'access' ? $translate('Accès', 'Access') : action}>
        <IconButton variant="secondary" aria-label={action + ', ' + entry.title} aria-haspopup="dialog"
          disabled={busy} onclick={(event) => onprimary(event.currentTarget)}>
          {#if primary === 'access'}<Users size={16} aria-hidden="true" />{:else if primary === 'new'}<Plus size={16} aria-hidden="true" />{:else}<History size={16} aria-hidden="true" />{/if}
        </IconButton>
      </Tooltip>
    {/if}
    {#if canDelete}
      <Tooltip content={remove} class="on-wide">
        <IconButton variant="secondary" aria-label={remove + ', ' + entry.title} aria-haspopup="dialog"
          disabled={busy} onclick={(event) => onremove(event.currentTarget)}><Trash2 size={16} aria-hidden="true" /></IconButton>
      </Tooltip>
    {/if}
    <Tooltip content={feedback || actions} class={feedback ? 'copy-feedback' : undefined}>
      <IconButton variant="secondary" aria-label={actions + ', ' + entry.title} aria-haspopup="menu"
        aria-expanded={menuOpen} onclick={toggleMenu} onkeydown={menuKeydown}>
        {#if copied}<Check size={16} aria-hidden="true" />{:else}<Ellipsis size={16} aria-hidden="true" />{/if}
      </IconButton>
    </Tooltip>
  </div>
  {#if menuOpen}
    <MenuPopover bind:open={menuOpen} {trigger} placement="bottom-end" label={actions} class="page-menu" closeOnEscape={false} onkeydown={menuKeydown}>
      <div class="page-summary">
        <strong>{entry.title}</strong>
        <span>{$translate('Créée le', 'Created on')} <time datetime={entry.createdAt} title={exact.format(Date.parse(entry.createdAt))}>{day.format(Date.parse(entry.createdAt))}</time></span>
      </div>
      <Menu label={actions} tabindex={-1} dense onselect={select} items={[
        { value: 'copy', label: $translate('Copier', 'Copy'), icon: Copy, disabled: !href },
        ...(accessAction ? [accessAction] : []),
        ...(phone && canDelete ? [{ value: 'delete', label: remove, icon: Trash2, danger: true, disabled: busy }] : []),
      ]} />
    </MenuPopover>
  {/if}
</li>
