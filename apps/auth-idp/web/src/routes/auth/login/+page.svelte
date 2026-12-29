<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import AuthLogin from '@sentropic/auth-ui/components/AuthLogin.svelte';
  import { Link, Typography } from '@sentropic/design-system-svelte';
  import type { AuthUiFederationProvider, AuthUiSession } from '@sentropic/auth-ui';
  import { locale } from '$lib/locale';
  import AuthContinuationNotice from '$lib/AuthContinuationNotice.svelte';
  import { createIdpAuthTransport, resolveAuthUiLabels } from '$lib/auth-transport';
  import {
    buildAuthForwardQuery,
    fetchFederationProviders,
    fetchOAuthLoginPolicy,
    resumeOAuthContinuation,
    resolveSafeReturnUrl,
    type OAuthResumeNotice,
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
  const forwardQuery = buildAuthForwardQuery(initialSearch);
  const registerHref = `/auth/register${forwardQuery}`;
  const newKeyHref = `${registerHref}${forwardQuery ? '&' : '?'}newKey=1`;

  let policyReady = $state(!oauthContinuation);
  let magicLinkSignIn = $state(false);
  let notice = $state<OAuthResumeNotice | null>(null);
  let signedIn = false;
  let retrying = $state(false);

  // BR-39e Lot 6 (D17) — social federation. One button per provider configured on the server
  // (`GET /api/v1/auth/federation/providers`); none when no provider is configured. Each button
  // redirects to the federation start route; forwarding the current query preserves the
  // `continue`/`returnUrl` continuation so post-federation login resumes the OAuth flow.
  let federationProviders = $state<AuthUiFederationProvider[]>([]);

  onMount(async () => {
    void fetchFederationProviders(initialSearch).then((providers) => {
      federationProviders = providers;
    });
    await tryContinuation();
  });

  async function tryContinuation() {
    if (!oauthContinuation || retrying) return;
    retrying = true;
    if (signedIn) {
      notice = await resumeOAuthContinuation(oauthContinuation);
    } else {
      const policy = await fetchOAuthLoginPolicy(oauthContinuation);
      magicLinkSignIn = policy.magicLinkSignIn;
      notice = policy.notice;
      policyReady = true;
    }
    retrying = false;
  }

  function widenLoginScreen(node: HTMLElement) {
    // The installed element has an open shadow root and no panel part.
    const widenPanel = () => {
      const root = node.querySelector('st-login-screen')?.shadowRoot;
      if (!root || root.querySelector('style[data-idp-panel]')) return;
      const style = document.createElement('style');
      style.dataset.idpPanel = '';
      style.textContent = ':host .st-login__panel { width: 100%; padding-inline: 0; }';
      root.append(style);
    };
    const observer = new MutationObserver(widenPanel);
    observer.observe(node, { childList: true, subtree: true });
    widenPanel();
    return { destroy: () => observer.disconnect() };
  }

  // Same continuation contract as the product `ui/` login screen: after a
  // successful login the IdP resumes the OAuth authorize flow (`continue`) it
  // was redirected away from, or honours a plain `returnUrl`. The session
  // cookie is set same-origin by @sentropic/auth-hono — no SPA session store.
  async function handleLoggedIn(_session: AuthUiSession): Promise<void> {
    if (oauthContinuation) {
      signedIn = true;
      await tryContinuation();
      return;
    }
    const returnUrl = resolveSafeReturnUrl(returnUrlParam);
    await goto(returnUrl);
  }
</script>

<div class="auth-page px-4 pb-16 pt-6" use:widenLoginScreen>
  {#if notice}
    <AuthContinuationNotice {notice} {retrying} onRetry={tryContinuation} />
  {:else if !policyReady}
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
      {oauthContinuation}
      returnUrl={returnUrlParam}
      {registerHref}
      locale={$locale}
      onLoggedIn={handleLoggedIn}
    >
      <Link slot="register-new-device" href={newKeyHref} variant="standalone">
        {labels.loginRegisterNewDevice}
      </Link>
    </AuthLogin>
  {/if}
</div>
