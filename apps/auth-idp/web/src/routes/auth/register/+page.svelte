<script lang="ts">
  import { onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import AuthRegister from '@sentropic/auth-ui/components/AuthRegister.svelte';
  import { Typography } from '@sentropic/design-system-svelte';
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

  // BR-39r L4: invitation → device-enrollment deep link. authorize forwards `login_hint`
  // (→ presetEmail) and `sentropic_invite_token` (→ presetVerificationToken) as plain params,
  // with the sealed OAuth request in `continue`. A valid invite is proof-of-email → skip the
  // email-code step (`skipEmailVerification`).
  const initialSearch = typeof window !== 'undefined' ? window.location.search : '';
  const params = new URLSearchParams(initialSearch);
  const oauthContinuation = params.get('continue');
  const newKey = params.get('newKey') === '1';
  const presetEmail = params.get('login_hint') ?? undefined;
  const presetVerificationToken = params.get('sentropic_invite_token') ?? undefined;
  const skipEmailVerification = Boolean(presetVerificationToken);
  const loginHref = `/auth/login${buildAuthForwardQuery(initialSearch)}`;
  let policyReady = $state(!oauthContinuation);
  let notice = $state<OAuthResumeNotice | null>(null);
  let registered = $state(false);
  let retrying = $state(false);
  let redirectTimer: ReturnType<typeof setTimeout> | undefined;
  // SvelteKit restores the result on reload for this history entry.
  export const snapshot = {
    capture: () => registered ? { notice } : null,
    restore: (completed: { notice: OAuthResumeNotice | null } | null) => {
      if (!completed) return;
      registered = true;
      notice = completed.notice;
    },
  };

  // BR-39e Lot 6 (D17) — social federation. Same start route as login; on an unknown provider
  // identity this enrolls a new account (auto-link into a non-credentialed shell per D7/D8 for
  // Google). One button per provider configured on the server, none by default. Forwarding the
  // query preserves the OAuth `continue` so invited RP flows resume.
  let federationProviders = $state<AuthUiFederationProvider[]>([]);
  onMount(() => {
    void fetchFederationProviders(initialSearch).then((providers) => {
      federationProviders = providers;
    });
    if (oauthContinuation && !registered) void tryContinuation();
    return () => clearTimeout(redirectTimer);
  });

  async function tryContinuation() {
    if (retrying) return;
    retrying = true;
    if (!oauthContinuation) {
      clearTimeout(redirectTimer);
      await goto(resolveSafeReturnUrl(params.get('returnUrl')));
    } else if (registered) {
      notice = await resumeOAuthContinuation(oauthContinuation);
    } else {
      const policy = await fetchOAuthLoginPolicy(oauthContinuation);
      if (!registered) notice = policy.notice;
      policyReady = true;
    }
    retrying = false;
  }

  async function handleRegistered(_session: AuthUiSession): Promise<void> {
    // Mirror the login page: after enrollment, RESUME the OAuth continuation so an invited user
    // returns to the RP. Without this the invited RP flow would dead-end on the IdP.
    registered = true;
    if (oauthContinuation) {
      await tryContinuation();
      return;
    }
    redirectTimer = setTimeout(tryContinuation, 2000);
  }
</script>

<div class="auth-page px-4 pb-16 pt-6">
  {#if registered || notice}
    <AuthContinuationNotice {notice} {registered} {newKey} {retrying} onRetry={tryContinuation} />
  {:else if !policyReady}
    <div class="py-12 text-center" role="status">
      <Typography variant="body-sm" tone="muted">{labels.loading}</Typography>
    </div>
  {:else}
    <AuthRegister
      {transport}
      {labels}
      {presetEmail}
      {presetVerificationToken}
      {skipEmailVerification}
      {federationProviders}
      onRegistered={handleRegistered}
    >
      <a slot="login-link" href={loginHref} class="font-medium text-primary hover:opacity-80">
        {labels.registerAlreadyHaveAccount}
      </a>
    </AuthRegister>
  {/if}
</div>
