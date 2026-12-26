<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Input, Link, Typography } from '@sentropic/design-system-svelte';
  import type { PasskeyPresentation } from './AuthLogin.svelte.js';
  import {
    createAuthUiError,
    createDefaultAuthUiLabels,
    normalizeAuthEmail,
    type AuthUiError,
    type AuthUiFederationProvider,
    type AuthUiLabels,
    type AuthUiSession,
    type AuthUiTransport,
  } from '../contracts.js';
  import {
    isWebAuthnSupported,
    startPasskeyAuthentication,
    getWebAuthnErrorMessage,
  } from '../webauthn.js';
  // Registers <st-login-screen>: the design-system login screen shared by every Sentropic host.
  import '@sentropic/design-system-elements/login';
  import type { StLoginScreen } from '@sentropic/design-system-elements/login';

  interface Props {
    transport: AuthUiTransport;
    labels?: Partial<AuthUiLabels>;
    onLoggedIn: (session: AuthUiSession) => void | Promise<void>;
    onLostDevice?: () => void;
    onError?: (error: AuthUiError) => void;
    /**
     * BR-39r L4 — OIDC `login_hint`: optional email hint forwarded to the authentication-options
     * request so the IdP can scope the passkey challenge to a known user. Passkey login stays
     * discoverable; the hint is advisory.
     */
    presetEmail?: string;
    /**
     * BR-39e Lot 6 (D17) — optional social/enterprise providers. Each renders a DS-styled button
     * that redirects to its `startHref` (`GET /auth/federation/:provider/start`). Empty/absent →
     * no federation UI (legacy hosts unaffected, K-UI-LEGACY).
     */
    federationProviders?: AuthUiFederationProvider[];
    /**
     * Per-client policy: when true, show the one-click e-mail magic-link sign-in form as the
     * primary flow instead of WebAuthn or 6-digit-code registration.
     */
    magicLinkSignIn?: boolean;
    /**
     * Opt-in: start the passkey ceremony once on mount (WebAuthn supported and
     * `magicLinkSignIn` false) instead of waiting for a tap on the passkey button.
     * At most one automatic attempt per OAuth continuation per tab (sessionStorage
     * marker); on failure or cancellation the screen and its button stay available
     * and no further automatic attempt is made. Defaults to false.
     */
    autoStartPasskey?: boolean;
    passkeyPresentation?: PasskeyPresentation;
    /** Sealed OAuth `continue` parameter from the current login page, forwarded to magic-link request. */
    oauthContinuation?: string;
    /** Relative `returnUrl` parameter from the current login page, forwarded when no `continue` is set. */
    returnUrl?: string;
    /** Sign-up link of the design-system login screen (hosts forward their OAuth continuation). */
    registerHref?: string;
    /** Screen language; defaults to the document language. */
    locale?: 'fr' | 'en';
  }

  let {
    transport,
    labels,
    onLoggedIn,
    onLostDevice,
    onError,
    presetEmail,
    federationProviders = [],
    magicLinkSignIn = false,
    autoStartPasskey = false,
    passkeyPresentation,
    oauthContinuation,
    returnUrl,
    registerHref = '/auth/register',
    locale,
  }: Props = $props();

  const resolvedLabels = $derived(createDefaultAuthUiLabels(labels ?? {}));

  let loading = $state(false);
  let error = $state('');
  let webauthnSupported = $state(false);
  let showLostDevice = $state(false);
  let email = $state(presetEmail ?? '');
  let magicLinkSent = $state(false);

  // Loop guard for the automatic attempt: one marker per OAuth continuation per tab.
  // The authorize resume path reuses the same sealed `continue` token when it sends the
  // browser back to login, so a second arrival with the same continuation finds the
  // marker and stays on the manual screen instead of retrying automatically. The
  // marker is claimed before the ceremony starts and is never cleared by this
  // component; a manual tap on the passkey button is unaffected.
  function claimAutoStartAttempt(): boolean {
    try {
      const storage = window.sessionStorage;
      const key = `auth-ui:autoStartPasskey:${oauthContinuation || returnUrl || ''}`;
      if (storage.getItem(key)) return false;
      storage.setItem(key, '1');
      return true;
    } catch {
      return false;
    }
  }

  onMount(() => {
    webauthnSupported = isWebAuthnSupported();
    if (!magicLinkSignIn && !webauthnSupported) {
      error = resolvedLabels.loginUnsupportedBrowser;
      return;
    }
    if (autoStartPasskey && !magicLinkSignIn && webauthnSupported && claimAutoStartAttempt()) {
      void handleLogin();
    }
  });

  function isValidEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  async function handleRequestMagicLink(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    const normalized = normalizeAuthEmail(email);
    if (!normalized || !isValidEmail(normalized)) {
      error = resolvedLabels.registerErrorInvalidEmail;
      return;
    }
    if (!transport.requestMagicLink) {
      const unsupported = createAuthUiError('invalid_input', resolvedLabels.magicLinkSendFailed);
      error = unsupported.message;
      onError?.(unsupported);
      return;
    }
    email = normalized;
    loading = true;
    error = '';

    const result = await transport.requestMagicLink({
      email: normalized,
      ...(oauthContinuation ? { continue: oauthContinuation } : returnUrl ? { returnUrl } : {}),
    });
    loading = false;
    if (!result.ok) {
      error = result.error.message || resolvedLabels.magicLinkSendFailed;
      onError?.(result.error);
      return;
    }
    magicLinkSent = true;
  }

  function resetMagicLinkForm(): void {
    magicLinkSent = false;
    error = '';
  }

  async function handleLogin(): Promise<void> {
    // The screen stays interactive during the request (see `busy` below), so guard re-entry here.
    if (loading) return;
    loading = true;
    error = '';
    try {
      const optionsResult = await transport.createPasskeyAuthenticationOptions(
        presetEmail ? { email: presetEmail } : {}
      );
      if (!optionsResult.ok) {
        error = optionsResult.error.message;
        onError?.(optionsResult.error);
        loading = false;
        return;
      }

      let credential;
      try {
        credential = await startPasskeyAuthentication(optionsResult.value.options);
      } catch (err) {
        const authError = err as AuthUiError;
        error = getWebAuthnErrorMessage(authError, resolvedLabels);
        onError?.(authError);
        loading = false;
        return;
      }

      const verifyResult = await transport.verifyPasskeyAuthentication({ credential });
      if (!verifyResult.ok) {
        error = verifyResult.error.message;
        onError?.(verifyResult.error);
        loading = false;
        return;
      }

      await onLoggedIn(verifyResult.value);
    } finally {
      loading = false;
    }
  }

  function handleLostDevice(event: Event): void {
    event.preventDefault();
    showLostDevice = true;
    onLostDevice?.();
  }

  function handleProvider(event: CustomEvent<{ id: string }>): void {
    const provider = federationProviders.find((candidate) => candidate.id === event.detail.id);
    if (provider) window.location.assign(provider.startHref);
  }

  let loginScreen = $state<StLoginScreen>();

  // Properties (not attributes) so arrays and label objects reach the element intact.
  $effect(() => {
    const screen = loginScreen;
    if (!screen) return;
    screen.locale = locale ?? (document.documentElement.lang.startsWith('en') ? 'en' : 'fr');
    screen.labels = {
      title: resolvedLabels.loginTitle,
      subtitle: webauthnSupported ? resolvedLabels.loginSupportedHint : resolvedLabels.loginUnavailable,
      passkey: loading ? resolvedLabels.loginButtonLoading : resolvedLabels.loginButton,
      lostDevice: resolvedLabels.loginLostDevice,
      register: resolvedLabels.loginNoAccount,
      divider: resolvedLabels.federationDividerLabel,
      provider: resolvedLabels.federationContinueWith,
    };
    screen.providers = federationProviders.map(({ id, label }) => ({ id, label }));
    screen.registerHref = registerHref;
    // Never `busy`: the element then drops the lost-device and sign-up hrefs and blocks their
    // events, while both stay available during a pending passkey request. The passkey label shows
    // the pending state and `handleLogin` ignores repeated clicks.
    screen.busy = false;
    screen.disabled = !webauthnSupported;
    screen.error = error;
  });

  $effect(() => {
    const screen = loginScreen;
    if (!screen) return;
    screen.addEventListener('st-passkey', handleLogin);
    screen.addEventListener('st-lost-device', handleLostDevice);
    screen.addEventListener('st-provider', handleProvider);
    return () => {
      screen.removeEventListener('st-passkey', handleLogin);
      screen.removeEventListener('st-lost-device', handleLostDevice);
      screen.removeEventListener('st-provider', handleProvider);
    };
  });
</script>

<div class:auth-ui-login={magicLinkSignIn || showLostDevice || !passkeyPresentation}>
  {#if magicLinkSignIn}
    <header class="auth-ui-header">
      <Typography variant="h2" align="center">{resolvedLabels.magicLinkLoginTitle}</Typography>
      <Typography variant="body-sm" tone="muted" align="center">
        {resolvedLabels.magicLinkLoginSubtitle}
      </Typography>
    </header>

    {#if magicLinkSent}
      <div class="auth-ui-section">
        <Alert
          tone="success"
          title={resolvedLabels.magicLinkSentTitle}
          message={resolvedLabels.magicLinkSentMessage.replace('{email}', email)}
        />
        <div class="auth-ui-actions">
          <Button variant="ghost" type="button" onclick={resetMagicLinkForm}>
            {resolvedLabels.magicLinkChangeEmail}
          </Button>
        </div>
      </div>
    {:else}
      <form class="auth-ui-section" onsubmit={handleRequestMagicLink}>
        <Input
          id="auth-ui-magic-link-email"
          label={resolvedLabels.registerEmailLabel}
          type="email"
          required
          bind:value={email}
          disabled={loading}
          placeholder={resolvedLabels.emailPlaceholder}
        />
        {#if error}
          <Alert tone="error" title={error} />
        {/if}
        <Button
          variant="primary"
          type="submit"
          disabled={loading || !email.trim() || !isValidEmail(email.trim())}
        >
          {loading ? resolvedLabels.magicLinkSending : resolvedLabels.magicLinkSendButton}
        </Button>
      </form>
    {/if}
  {:else if passkeyPresentation && !showLostDevice}
    <main class="passkey">
      <div class="passkey-content">
        <div class="passkey-brand">
          <img src={passkeyPresentation.logoSrc} alt="" width="32" height="32" />
          <span>Sentropic</span>
        </div>
        <Typography variant="body" align="center">{passkeyPresentation.message}</Typography>
        <Button
          variant="primary"
          size="lg"
          class="passkey-action"
          disabled={!webauthnSupported}
          onclick={handleLogin}
        >
          {loading ? resolvedLabels.loginButtonLoading : passkeyPresentation.actionLabel}
        </Button>
        {#if error}<Alert tone="error" title={error} />{/if}
      </div>
      <details class="passkey-options">
        <summary>{passkeyPresentation.optionsLabel}</summary>
        <div class="auth-ui-section">
          <Button variant="ghost" onclick={handleLostDevice}>{resolvedLabels.loginLostDevice}</Button>
          <Link href={registerHref} variant="standalone">{resolvedLabels.loginNoAccount}</Link>
          {#each federationProviders as provider (provider.id)}
            <Link href={provider.startHref} variant="standalone">
              {resolvedLabels.federationContinueWith.replace('{label}', provider.label)}
            </Link>
          {/each}
        </div>
      </details>
    </main>
  {:else if !showLostDevice}
    <section aria-label={resolvedLabels.loginTitle}>
      <st-login-screen bind:this={loginScreen} data-testid="auth-ui-login-screen"></st-login-screen>
    </section>
  {:else}
    <div class="auth-ui-section">
      <Alert tone="info" title={resolvedLabels.loginLostDeviceTitle} message={resolvedLabels.webauthnRegisterNotice} />
      <div class="auth-ui-actions">
        <slot name="register-new-device">
          <Typography variant="body-sm" tone="muted">{resolvedLabels.loginRegisterNewDevice}</Typography>
        </slot>
      </div>
      <div class="auth-ui-actions">
        <Button variant="ghost" type="button" onclick={() => (showLostDevice = false)}>
          {resolvedLabels.loginBackToLogin}
        </Button>
      </div>
    </div>
  {/if}
</div>

<style>
  .passkey {
    background: var(--st-semantic-surface-default);
    color: var(--st-semantic-text-primary);
    display: grid;
    grid-template-rows: 1fr auto 1fr;
    justify-items: center;
    min-height: 100svh;
    box-sizing: border-box;
    padding: var(--st-spacing-6, 1.5rem);
  }
  .passkey-content {
    grid-row: 2;
    display: grid;
    gap: var(--st-spacing-6, 1.5rem);
    justify-items: center;
    max-width: 100%;
  }
  .passkey-brand {
    align-items: center;
    display: inline-flex;
    gap: 0.75rem;
    font-size: var(--st-font-size-lg, 1.125rem);
    font-weight: 760;
  }
  .passkey :global(.passkey-action) {
    --st-component-button-primaryBackground: var(--st-semantic-text-primary);
    --st-component-button-anatomy-states-hover-bg: var(--st-semantic-text-secondary);
    --st-component-button-primaryText: var(--st-semantic-surface-default);
  }
  .passkey-options {
    grid-row: 3;
    align-self: end;
    text-align: center;
    color: var(--st-semantic-text-secondary);
    font-size: var(--st-font-size-sm, 0.875rem);
  }
  .passkey-options summary {
    cursor: pointer;
    padding: var(--st-spacing-3, 0.75rem);
  }
  @media (prefers-color-scheme: dark) {
    .passkey {
      /* Sent Tech dark tokens for hosts using a light-only ThemeProvider. */
      color-scheme: dark;
      --st-semantic-surface-default: oklch(15% 0.012 250);
      --st-semantic-text-primary: oklch(96% 0.005 250);
      --st-semantic-text-secondary: oklch(78% 0.012 250);
    }
  }
  .auth-ui-login {
    display: flex;
    flex-direction: column;
    gap: 1.5rem;
    max-width: 28rem;
    margin: 0 auto;
    padding: 2rem 1rem;
  }
  .auth-ui-header {
    text-align: center;
  }
  .auth-ui-section {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
  .auth-ui-actions {
    text-align: center;
  }
</style>
