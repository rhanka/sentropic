<script lang="ts">
  import { Button, Card } from '@sentropic/design-system-svelte';
  import { OAUTH_CALLBACK_PATH } from '../../../server/ports.ts';
  import { logout } from './api.ts';
  import { translate } from './locale.ts';

  let { kind }: { kind?: string } = $props();
  let busy = $state(false);
  let failed = $state(false);
  const expired = $derived(kind === 'expired');
  const changeAccount = $derived(kind === 'not-approved' && !failed);
  const message = $derived(expired
    ? $translate('Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.',
      'This sign-in link has expired. Open the page you wanted to see again.')
    : changeAccount
      ? $translate('Ce compte ne peut pas ouvrir Pages.', 'This account cannot open Pages.')
      : $translate('Connexion impossible pour le moment. Réessayez dans quelques minutes.',
        'Sign-in is not available for now. Try again in a few minutes.'));

  async function act() {
    if (busy) return;
    if (!changeAccount) {
      if (expired) location.assign('/');
      else if (location.pathname === OAUTH_CALLBACK_PATH) location.assign('/auth/login');
      else location.reload();
      return;
    }
    busy = true;
    try {
      await logout();
    } catch {
      failed = true;
    } finally {
      busy = false;
    }
  }
</script>

<main class="landing">
  <Card class="landing-card" aria-labelledby="notice-title">
    <h1 id="notice-title">{$translate('Connexion à Pages', 'Sign in to Pages')}</h1>
    <p role="status">{message}</p>
    <Button variant="secondary" aria-busy={busy} onclick={act}>
      {expired ? $translate('Voir mes pages', 'See my pages')
        : changeAccount ? $translate('Changer de compte', 'Change account')
        : $translate('Réessayer', 'Retry')}
    </Button>
  </Card>
</main>

<style>
  h1 { font-size: 1.25rem; text-wrap: balance; }
</style>
