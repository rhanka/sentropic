<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import AuthLogin from '@sentropic/auth-ui/components/AuthLogin.svelte';
  import { Link, Typography } from '@sentropic/design-system-svelte';
  import type { AuthUiFederationProvider, AuthUiSession } from '@sentropic/auth-ui';
  import { locale } from '$lib/locale';
  import { createIdpAuthTransport, resolveAuthUiLabels } from '$lib/auth-transport';
  import {
    buildAuthForwardQuery,
    fetchFederationProviders,
    fetchOAuthLoginPolicy,
    resolveOAuthAuthorizeContinuationUrl,
    resolveSafeReturnUrl,
  } from '$lib/oauth-transport';

  const transport = createIdpAuthTransport();
  let labels = $derived(resolveAuthUiLabels($locale));

  // BR-39r L4 — OIDC `login_hint`: authorize forwards the hinted email as a plain `login_hint` param
  // so the login form can pre-scope the passkey challenge (or pre-fill the magic-link email).
  const initialSearch = typeof window !== 'undefined' ? window.location.search : '';
  const loginParams = new URLSearchParams(initialSearch);
  const presetEmail = loginParams.get('login_hint') ?? undefined;
  const oauthContinuation = loginParams.get('continue') ?? undefined;
  const returnUrlParam = loginParams.get('returnUrl') ?? undefined;
  const registerHref = `/auth/register${buildAuthForwardQuery(initialSearch)}`;

  let policyReady = $state(!oauthContinuation);
  let magicLinkSignIn = $state(false);
  let clientName = $state('');
  const passkeyPresentation = $derived({
    logoSrc: '/SENT-logo-squared.svg',
    message: $locale === 'fr'
      ? clientName ? `${clientName} demande l'accès à ton compte.` : 'Connecte-toi à ton compte Sentropic.'
      : clientName ? `${clientName} is requesting access to your account.` : 'Sign in to your Sentropic account.',
    actionLabel: $locale === 'fr' ? 'Continuer avec une clé d’accès' : 'Continue with a passkey',
    optionsLabel: $locale === 'fr' ? 'Autres options' : 'Other options',
  });

  // BR-39e Lot 6 (D17) — social federation. One button per provider configured on the server
  // (`GET /api/v1/auth/federation/providers`); none when no provider is configured. Each button
  // redirects to the federation start route; forwarding the current query preserves the
  // `continue`/`returnUrl` continuation so post-federation login resumes the OAuth flow.
  let federationProviders = $state<AuthUiFederationProvider[]>([]);

  onMount(async () => {
    void fetchFederationProviders(initialSearch).then((providers) => {
      federationProviders = providers;
    });
    if (!oauthContinuation) return;
    const policy = await fetchOAuthLoginPolicy(oauthContinuation);
    magicLinkSignIn = policy.magicLinkSignIn;
    clientName = policy.clientName ?? '';
    policyReady = true;
  });

  // Same continuation contract as the product `ui/` login screen: after a
  // successful login the IdP resumes the OAuth authorize flow (`continue`) it
  // was redirected away from, or honours a plain `returnUrl`. The session
  // cookie is set same-origin by @sentropic/auth-hono — no SPA session store.
  async function handleLoggedIn(_session: AuthUiSession): Promise<void> {
    const params = new URLSearchParams(window.location.search);
    const continuation = params.get('continue');
    if (continuation) {
      window.location.assign(resolveOAuthAuthorizeContinuationUrl(continuation));
      return;
    }
    const returnUrl = resolveSafeReturnUrl(params.get('returnUrl'));
    await goto(returnUrl);
  }
</script>

<div class={magicLinkSignIn ? 'flex items-center justify-center px-4 pb-16 pt-6' : 'idp-passkey-page'}>
  {#if !policyReady}
    <div class="py-12 text-center" role="status">
      <Typography variant="body-sm" tone="muted">{labels.loading}</Typography>
    </div>
  {:else}
    <AuthLogin
      {transport}
      {labels}
      {presetEmail}
      {federationProviders}
      {magicLinkSignIn}
      autoStartPasskey={Boolean(oauthContinuation) && policyReady && !magicLinkSignIn}
      {passkeyPresentation}
      {oauthContinuation}
      returnUrl={returnUrlParam}
      {registerHref}
      locale={$locale}
      onLoggedIn={handleLoggedIn}
    >
      <Link slot="register-new-device" href={registerHref} variant="standalone">
        {labels.loginRegisterNewDevice}
      </Link>
    </AuthLogin>
  {/if}
</div>
