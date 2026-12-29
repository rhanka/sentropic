<script lang="ts">
  import { onMount } from 'svelte';
  import { Button, Card, Link } from '@sentropic/design-system-svelte';
  import { CircleAlert } from '@lucide/svelte';
  import { loginUrl, logout, type SiteAccount } from './api.ts';
  import { translate } from './locale.ts';

  let { accountReady, sessionEnded = false, focusTitle = false }: {
    accountReady: Promise<SiteAccount | null>;
    // True when the reader already knows it, so the card never shows the other title first.
    sessionEnded?: boolean;
    focusTitle?: boolean;
  } = $props();
  let title: HTMLHeadingElement;
  let loading = $state(true);
  let address = $state<string>();
  let signedOut = $state(false);
  const ended = $derived(sessionEnded || signedOut);
  let busy = $state(false);
  let changeFailed = $state(false);

  onMount(() => {
    if (focusTitle) title.focus();
    void accountReady.then((account) => {
      address = account?.email;
      signedOut = account === null;
    }, () => {}).finally(() => { loading = false; });
  });

  async function changeAccount() {
    if (busy) return;
    busy = true;
    changeFailed = false;
    try {
      await logout();
    } catch {
      changeFailed = true;
    } finally {
      busy = false;
    }
  }
</script>

<main class="landing">
  <Card class="landing-card" aria-labelledby="refused-title">
    <h1 id="refused-title" bind:this={title} tabindex="-1">
      {ended ? $translate('Votre session est terminée', 'Your session has ended')
        : $translate('Page introuvable ou non partagée avec vous', 'Page not found, or not shared with you')}
    </h1>
    {#if ended}
      <p>{$translate('Connectez-vous pour rouvrir la page.', 'Sign in to open the page again.')}</p>
    {:else if loading}
      <p class="address" aria-hidden="true"></p>
    {:else if address}
      <p class="address">{$translate(`Vous êtes connecté avec ${address}.`, `You are signed in as ${address}.`)}</p>
    {/if}
    {#if !ended}
      <div>
        <p>{$translate("Une page partagée avec une autre adresse s'ouvre seulement avec cette adresse.",
          'A page shared with another address opens only with that address.')}</p>
        <p>{$translate("Si c'est votre cas, changez de compte, puis rouvrez le lien.",
          'If so, change account, then open the link again.')}</p>
      </div>
    {/if}
    <div>
      <div class="page-actions">
        {#if ended}
          <Button onclick={() => location.assign(loginUrl())}>{$translate('Se connecter', 'Sign in')}</Button>
        {:else}
          <!-- Not disabled while busy: that would drop the keyboard focus before a failure is announced. -->
          <Button disabled={loading} aria-busy={busy} onclick={changeAccount}>{$translate('Changer de compte', 'Change account')}</Button>
        {/if}
        <Link class="refused-back" href="/">{$translate('Voir mes pages', 'See my pages')}</Link>
      </div>
      <p class="field-hint" role="status">
        {#if changeFailed}
          <span class="failure"><CircleAlert size={16} aria-hidden="true" />
            {$translate('Impossible de changer de compte. Réessayez.', 'Could not change account. Try again.')}
          </span>
        {/if}
      </p>
    </div>
  </Card>
</main>

<style>
  h1 { font-size: 1.25rem; text-wrap: balance; }
  .address { min-height: 1.5em; }
  @media (max-width: 767px) { .address { min-height: 3em; } }
  .failure {
    display: flex;
    align-items: center;
    gap: var(--st-spacing-2);
    margin-top: var(--st-spacing-2);
    color: var(--st-semantic-text-primary);
  }
  .failure :global(svg) { flex: none; }
</style>
