<script lang="ts">
  import { untrack } from 'svelte';
  import { MediaQuery } from 'svelte/reactivity';
  import { Globe, LogIn, LogOut, Monitor, Moon, Power, Sun, User } from '@lucide/svelte';
  import { AppHeader, deriveInitials } from '@sentropic/design-system-svelte';
  import BarControl from './BarControl.svelte';
  import PhoneDrawer from './PhoneDrawer.svelte';
  import type { HeaderAction, SharedHeaderProps } from './SharedHeader.svelte.js';

  let {
    product, title, logoSrc, brandHref = '/', accountName, accountEmail, accountError, locale, languagePreference,
    onLocaleChange, onSignIn, onSignOut, onStop, stopPending, services = [],
  }: SharedHeaderProps = $props();

  const phone = new MediaQuery('(max-width: 767px)');
  const systemDark = new MediaQuery('(prefers-color-scheme: dark)');
  const modes = ['light', 'dark', 'auto'] as const;
  type Mode = typeof modes[number];
  const modeKey = untrack(() => product === 'Remote' ? 'sentropic.remote.colorMode' : 'colorMode');
  let saved: string | null = null;
  try { saved = localStorage.getItem(modeKey); } catch { /* browser preferences only */ }
  let mode = $state<Mode>(saved === 'light' || saved === 'dark' ? saved : 'auto');
  const dark = $derived(mode === 'auto' ? systemDark.current : mode === 'dark');
  $effect(() => { document.documentElement.dataset.colorMode = dark ? 'dark' : 'light'; });

  function changeMode(next: Mode) {
    mode = next;
    try { localStorage.setItem(modeKey, next); } catch { /* this page only */ }
  }

  let language = $state.raw<ReturnType<typeof BarControl>>();
  let account = $state.raw<ReturnType<typeof BarControl>>();
  let drawer = $state.raw<ReturnType<typeof PhoneDrawer>>();
  export function closeMenus() {
    for (const control of [drawer, account, language]) control?.close(false);
  }
  export function closeTopMenu() {
    return Boolean(drawer?.close() || account?.close() || language?.close());
  }
  export function restoreAccount(reopen: boolean) {
    (drawer ?? account)?.restoreAccount(reopen);
  }

  let signingOut = $state(false);
  const t = $derived((fr: string, en: string) => locale === 'fr' ? fr : en);
  const namedAccountLabel = $derived(accountName
    ? product === 'Remote' ? t('Compte', 'Account') : t(`Compte de ${accountName}`, `Account for ${accountName}`)
    : t('Se connecter', 'Sign in'));
  const initials = $derived(accountName && deriveInitials(
    product === 'Remote' ? accountName.split('@')[0].replace(/[^\p{L}\p{N}]+/gu, ' ') : accountName.split('@')[0]
  ));
  const accountItems = $derived<HeaderAction[]>(accountName
    ? [
        ...(onStop ? [{ value: 'stop', label: t('Couper', 'Disconnect'), icon: Power,
          accessibleName: t('Couper Remote', 'Disconnect Remote'),
          explanation: t('Coupe l’accès distant ici. Pour rouvrir, il faudra ta passkey.',
            'Cuts remote access here. To reopen it, you will need your passkey.'),
          busy: stopPending, onclick: onStop }] : []),
        { value: 'logout', label: t('Se déconnecter', 'Sign out'), icon: LogOut, busy: signingOut, keepOpen: product === 'Remote', disabled: signingOut, onclick: signOut },
      ]
    : [{ value: 'login', label: t('Se connecter', 'Sign in'), icon: LogIn, onclick: onSignIn }]);
  const languages = $derived<HeaderAction[]>([
    { value: 'browser', label: t('Langue du navigateur', 'Browser language'), onclick: () => onLocaleChange() },
    { value: 'fr', label: 'Français', onclick: () => onLocaleChange('fr') },
    { value: 'en', label: 'English', onclick: () => onLocaleChange('en') },
  ].map(item => ({ ...item, selected: item.value === (languagePreference ?? 'browser') })));
  const appearance = $derived<HeaderAction[]>(modes.map((value, index) => ({
    value, selected: mode === value, onclick: () => changeMode(value),
    label: [t('Clair', 'Light'), t('Sombre', 'Dark'), t('Automatique', 'Automatic')][index],
    icon: [Sun, Moon, Monitor][index],
  })));
  const modeIndex = $derived(modes.indexOf(mode));
  const modeLabel = $derived(appearance[modeIndex].label);
  const appearanceLabel = $derived(t(
    `Apparence : ${mode === 'light' ? 'claire' : modeLabel.toLowerCase()}`,
    `Appearance: ${modeLabel}`,
  ));
  const nextMode = $derived(appearance[(modeIndex + 1) % modes.length]);

  async function signOut() {
    if (signingOut) return;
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

<div class="site-bar">
  <AppHeader logo={brand}>
    {#snippet nav()}
      {#if title}<span class="document-title" {title}>{title}</span>{/if}
    {/snippet}
    {#snippet actions()}
      <div class="controls">
        {#each services.filter(service => phone.current ? service.mobileBar : !service.phoneOnly) as service}
          <BarControl {service} compact={phone.current} />
        {/each}
        {#if phone.current}
          <PhoneDrawer bind:this={drawer} {title} {accountName} {accountEmail} {initials} {accountItems} accountLabel={namedAccountLabel}
            menuTitle={t('Menu du site', 'Site menu')}
            closeLabel={t('Fermer', 'Close')} services={services.filter(service => !service.mobileBar)}
            groups={[
              { label: t('Apparence', 'Appearance'), items: appearance },
              { label: t('Langue', 'Language'), items: languages },
            ]} />
        {:else}
          <BarControl service={{ icon: dark ? Moon : Sun,
            label: product === 'Remote' ? nextMode.label : appearanceLabel, onclick: nextMode.onclick }}
            mutedSun={!dark} />
          <BarControl bind:this={language} service={{ label: t('Changer la langue', 'Change language'),
            panelId: product === 'Remote' ? 'language-choices' : undefined, text: locale.toUpperCase(),
            icon: Globe, size: 14, items: languages }} />
          <BarControl bind:this={account} {accountName} {accountEmail} service={{ label: namedAccountLabel,
            panelId: product === 'Remote' ? 'account-actions' : undefined, icon: User, initials,
            items: accountName ? accountItems : undefined, onclick: onSignIn }} />
        {/if}
      </div>
    {/snippet}
  </AppHeader>
  {#if accountError}<p role="alert">{accountError}</p>{/if}
</div>

<style>
  .site-bar {
    --st-font-sans: "Site Inter", system-ui, sans-serif;
    --st-component-drawer-width: min(24rem, calc(100vw - 26px));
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
    .document-title { display: none; }
  }
</style>
