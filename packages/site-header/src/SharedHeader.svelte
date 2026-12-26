<script lang="ts">
  import { tick } from 'svelte';
  import { Globe, LogIn, LogOut, Power, User } from '@lucide/svelte';
  import { Avatar, Header, Menu, MenuPopover, MenuTriggerButton, type MenuItem } from '@sentropic/design-system-svelte';
  import type { HeaderLocale, SharedHeaderProps } from './SharedHeader.svelte.js';

  let {
    product, logoSrc, brandHref = '/', accountName, accountError, locale, languagePreference,
    onLocaleChange, onSignIn, onSignOut, onStop, stopPending, services,
  }: SharedHeaderProps = $props();

  let localeTrigger = $state<HTMLElement | null>(null);
  let accountTrigger = $state<HTMLElement | null>(null);
  let localeOpen = $state(false);
  let accountOpen = $state(false);
  let signingOut = $state(false);
  const t = $derived((fr: string, en: string) => locale === 'fr' ? fr : en);
  const accountLabel = $derived(accountName
    ? t('Mon compte (connecté)', 'My account (signed in)')
    : t('Mon compte (anonyme)', 'My account (signed out)'));
  const accountItems = $derived<MenuItem[]>(accountName
    ? [
        ...(onStop ? [{ value: 'stop', label: t('Couper Remote', 'Stop Remote'), icon: Power,
          disabled: stopPending }, { kind: 'divider' } as const] : []),
        { value: 'logout', label: t('Se déconnecter', 'Sign out'), icon: LogOut, disabled: signingOut },
      ]
    : [{ value: 'login', label: t('Se connecter', 'Sign in'), icon: LogIn }]);
  const languages = $derived<MenuItem[]>([
    { value: 'browser', label: t('Langue du navigateur', 'Browser language') },
    { value: 'fr', label: 'Français' },
    { value: 'en', label: 'English' },
  ].map(item => ({ ...item, selected: item.value === (languagePreference ?? 'browser') })));

  function triggerButton(trigger: HTMLElement | null) {
    return trigger?.querySelector('button');
  }

  function restoreFocusOnEscape(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    if (localeOpen) triggerButton(localeTrigger)?.focus();
    if (accountOpen) triggerButton(accountTrigger)?.focus();
  }

  async function focusMenu(event: KeyboardEvent, menu: 'locale' | 'account') {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    localeOpen = menu === 'locale';
    accountOpen = menu === 'account';
    await tick();
    const items = (menu === 'locale' ? localeTrigger : accountTrigger)
      ?.parentElement?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
    if (items?.length) items[event.key === 'ArrowUp' ? items.length - 1 : 0]?.focus();
  }

  function pickLanguage(value: string) {
    triggerButton(localeTrigger)?.focus();
    localeOpen = false;
    onLocaleChange(value === 'browser' ? undefined : value as HeaderLocale);
  }

  async function pickAccount(value: string) {
    triggerButton(accountTrigger)?.focus();
    accountOpen = false;
    if (value === 'login') onSignIn();
    if (value === 'stop') onStop?.();
    if (value !== 'logout' || signingOut) return;
    signingOut = true;
    try {
      await onSignOut();
    } finally {
      signingOut = false;
    }
  }
</script>

{#snippet brand()}
  <a class="site-brand" href={brandHref} aria-label={'Sentropic ' + product}>
    <img src={logoSrc} alt="" width="32" height="32" />
    <span class="site-brand-copy"><strong>Sentropic</strong><span>{product}</span></span>
  </a>
{/snippet}

{#snippet utilities()}
  <div class="site-header-popover">
    <span class="trigger" bind:this={localeTrigger}>
      <MenuTriggerButton aria-label={t('Changer la langue', 'Change language')}
        title={t('Changer la langue', 'Change language')} variant="secondary" expanded={localeOpen}
        onclick={() => { accountOpen = false; localeOpen = !localeOpen; }}
        onkeydown={(event) => focusMenu(event, 'locale')}>
        <Globe size={16} strokeWidth={2.1} aria-hidden="true" />
      </MenuTriggerButton>
    </span>
    <MenuPopover label={t('Langue', 'Language')} placement="bottom-end" trigger={localeTrigger} bind:open={localeOpen}>
      <Menu class="site-header-menu" label={t('Choix de la langue', 'Language choices')} items={languages}
        onselect={pickLanguage} />
    </MenuPopover>
  </div>
  <div class="site-header-popover">
    <span class="trigger" bind:this={accountTrigger}>
      <MenuTriggerButton aria-label={accountLabel} title={accountLabel} variant="secondary" expanded={accountOpen}
        onclick={() => { localeOpen = false; accountOpen = !accountOpen; }}
        onkeydown={(event) => focusMenu(event, 'account')}>
        {#if accountName}<Avatar name={accountName} size="sm" shape="circle" aria-hidden="true" />
        {:else}<User size={16} strokeWidth={2.1} aria-hidden="true" />{/if}
      </MenuTriggerButton>
    </span>
    <MenuPopover label={t('Compte', 'Account')} placement="bottom-end" trigger={accountTrigger} bind:open={accountOpen}>
      <Menu class="site-header-menu" label={t('Actions du compte', 'Account actions')} items={accountItems}
        onselect={pickAccount} />
    </MenuPopover>
  </div>
{/snippet}

<Header class="site-header" label={t('En-tête Sentropic ', 'Sentropic header: ') + product} logo={brand}
  navigation={services} actions={utilities} />
{#if accountError}<p class="site-header-error" role="alert">{accountError}</p>{/if}
<svelte:window onkeydowncapture={restoreFocusOnEscape} />
