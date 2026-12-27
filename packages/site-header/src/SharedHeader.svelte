<script lang="ts">
  import { createPhoneMenu } from './phone-menu.ts';
  import { tick } from 'svelte';
  import { Globe, LogIn, LogOut, Power, User } from '@lucide/svelte';
  import { AppHeader, Menu, MenuPopover, MenuTriggerButton, type MenuItem } from '@sentropic/design-system-svelte';
  import type { HeaderLocale, SharedHeaderProps } from './SharedHeader.svelte.js';

  let {
    product, title, logoSrc, brandHref = '/', accountName, accountError, locale, languagePreference,
    onLocaleChange, onSignIn, onSignOut, onStop, stopPending, services, onShare,
  }: SharedHeaderProps = $props();

  let phoneHost = $state<HTMLElement>();
  let phone = $state.raw<ReturnType<typeof createPhoneMenu>>();

  $effect(() => {
    if (!phoneHost) return;
    const menu = createPhoneMenu(phoneHost.ownerDocument);
    phone = menu;
    phoneHost.append(menu.trigger, menu.panel);
    return () => {
      menu.close();
      menu.trigger.remove();
      menu.panel.remove();
    };
  });

  $effect(() => {
    if (!phoneHost || !phone) return;
    phone.panel.ariaDescription = accountName ? namedAccountLabel : null;
    phone.update({
      accountLabel,
      initials,
      closeLabel: t('Fermer', 'Close'),
      languageLabel: t('Langue', 'Language'),
      languages: languages.map(item => ({
        label: item.label,
        pressed: item.selected,
        icon: item.value === 'browser' ? 'globe' : undefined,
        run: () => onLocaleChange(item.value === 'browser' ? undefined : item.value as HeaderLocale),
      })),
      share: onShare ? { label: t('Partager', 'Share'), icon: 'share', run: onShare } : undefined,
      actions: accountName
        ? [{ label: t('Se déconnecter', 'Sign out'), icon: 'logout', disabled: signingOut, run: () => pickAccount('logout') }]
        : [{ label: t('Se connecter', 'Sign in'), icon: 'login', run: onSignIn }],
    });
  });

  let localeTrigger = $state<HTMLElement | null>(null);
  let accountTrigger = $state<HTMLElement | null>(null);
  let localeOpen = $state(false);
  let accountOpen = $state(false);
  let signingOut = $state(false);
  const t = $derived((fr: string, en: string) => locale === 'fr' ? fr : en);
  const accountLabel = $derived(accountName
    ? t('Mon compte (connecté)', 'My account (signed in)')
    : t('Mon compte (anonyme)', 'My account (signed out)'));
  const namedAccountLabel = $derived(accountName
    ? t(`Compte de ${accountName}`, `Account for ${accountName}`)
    : accountLabel);
  const initials = $derived(accountName?.split('@')[0].split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean).slice(0, 2).map(word => word[0]).join('').toUpperCase() ?? '');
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
      <MenuTriggerButton aria-label={namedAccountLabel} title={namedAccountLabel} variant="ghost" expanded={accountOpen}
        onclick={() => { localeOpen = false; accountOpen = !accountOpen; }}
        onkeydown={(event) => focusMenu(event, 'account')}>
        {#if initials}<span class="account-initials" aria-hidden="true">{initials}</span>
        {:else}<User size={16} strokeWidth={2.1} aria-hidden="true" />{/if}
      </MenuTriggerButton>
    </span>
    <MenuPopover label={t('Compte', 'Account')} placement="bottom-end" trigger={accountTrigger} bind:open={accountOpen}>
      <Menu class="site-header-menu" label={t('Actions du compte', 'Account actions')} items={accountItems}
        onselect={pickAccount} />
    </MenuPopover>
  </div>
  <div class="site-phone-host" bind:this={phoneHost}></div>
{/snippet}

<div class="site-bar">
  <AppHeader logo={brand}>
    {#snippet nav()}
      {#if title}<span class="document-title" {title}>{title}</span>{/if}
    {/snippet}
    {#snippet actions()}
      <div class="controls">
        {@render services?.()}
        {@render utilities()}
      </div>
    {/snippet}
  </AppHeader>
  {#if accountError}<p role="alert">{accountError}</p>{/if}
</div>
<svelte:window onkeydowncapture={restoreFocusOnEscape} />

<style>
  .site-bar {
    --st-font-sans: "Site Inter", system-ui, sans-serif;
    --st-component-appHeader-height: calc(5rem - 1px);
    --st-spacing-4: 1.5rem;
    position: relative;
    min-width: 0;
  }
  .controls { display: flex; align-items: center; gap: .5rem; }
  .site-brand {
    display: inline-flex;
    align-items: center;
    gap: .75rem;
    color: var(--st-semantic-text-primary);
    text-decoration: none;
  }
  .site-brand img { flex: none; object-fit: contain; }
  :global([data-color-mode=dark]) .site-brand img { filter: brightness(0) invert(1); }
  .site-brand-copy { display: grid; gap: .08rem; line-height: 1; }
  .site-brand-copy strong { font-size: 1rem; font-weight: 760; }
  .site-brand-copy span { color: var(--st-semantic-text-secondary); font-size: .75rem; font-weight: 650; }
  .document-title {
    margin-inline: auto;
    max-width: 100%;
    font-weight: 650;
    line-height: 1.25;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  @media (min-width: 1101px) {
    .document-title { position: absolute; left: 50%; transform: translateX(-50%); max-width: calc(100% - 48rem); }
  }
  @media (max-width: 767px) {
    .site-bar { --st-component-appHeader-height: calc(4rem - 1px); --st-spacing-4: 1rem; }
    .document-title, .site-header-popover { display: none; }
  }
  .site-phone-host { display: none; }
  @media (max-width: 640px) { .site-phone-host { display: block; } }
</style>
