<script lang="ts">
  import { Button, Card } from '@sentropic/design-system-svelte';
  import { locale } from '$lib/locale';
  import type { OAuthResumeNotice } from '$lib/oauth-transport';

  let { notice, registered, newKey, retrying, onRetry }: {
    notice?: OAuthResumeNotice | null;
    registered?: boolean;
    newKey?: boolean;
    retrying?: boolean;
    onRetry: () => void;
  } = $props();

  const sentences = {
    fr: {
      title: 'Connexion',
      registered: "Votre clé d'accès est créée.",
      newKey: "Votre nouvelle clé d'accès est créée.",
      expired: 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.',
      unavailable: 'Connexion impossible pour le moment. Réessayez dans quelques minutes.',
      retry: 'Réessayer',
      continue: 'Continuer',
    },
    en: {
      title: 'Sign in',
      registered: 'Your passkey is created.',
      newKey: 'Your new passkey is created.',
      expired: 'This sign-in link has expired. Open the page you wanted to see again.',
      unavailable: 'Sign-in is not available for now. Try again in a few minutes.',
      retry: 'Retry',
      continue: 'Continue',
    },
  };
  let words = $derived(sentences[$locale]);

  function focusNotice(node: HTMLElement) {
    // Let the router finish restoring focus on a document reload first.
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === document.body) node.focus();
    });
    return { destroy: () => cancelAnimationFrame(frame) };
  }
</script>

<Card class="auth-notice" aria-labelledby="auth-notice-title">
  <div class="auth-notice-copy" role="status" aria-atomic="false" tabindex="-1" use:focusNotice>
    <h1 id="auth-notice-title">{words.title}</h1>
    {#if registered}<p>{newKey ? words.newKey : words.registered}</p>{/if}
    {#if notice}<p>{words[notice]}</p>{/if}
  </div>
  {#if notice === 'unavailable' || (registered && !notice)}
    <Button variant="secondary" type="button" aria-disabled={retrying} onclick={onRetry}>
      {notice ? words.retry : words.continue}
    </Button>
  {/if}
</Card>

<style>
  :global(.auth-notice.st-card) {
    display: grid;
    justify-items: start;
    gap: var(--st-spacing-4);
    width: min(100%, 28rem);
    margin-inline: auto;
    padding: clamp(1.5rem, 6vw, 2rem);
    line-height: 1.5;
  }
  .auth-notice-copy {
    display: grid;
    gap: var(--st-spacing-4);
    font-size: 1rem;
  }
  .auth-notice-copy:focus {
    outline: none;
  }
  h1 {
    font-family: var(--st-font-display);
    font-size: 1.25rem;
    font-weight: 700;
    line-height: 1.2;
  }
</style>
