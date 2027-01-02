<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Alert, Button, Input, Typography } from '@sentropic/design-system-svelte';
  import {
    createDefaultAuthUiLabels,
    formatRateLimitedError,
    normalizeAuthEmail,
    type AuthUiError,
    type AuthUiFederationProvider,
    type AuthUiLabels,
    type AuthUiSession,
    type AuthUiTransport,
  } from '../contracts.js';
  import {
    isWebAuthnSupported,
    startPasskeyRegistration,
    getWebAuthnErrorMessage,
  } from '../webauthn.js';
  import AuthFederationButtons from './AuthFederationButtons.svelte';

  type Step = 'email' | 'code' | 'webauthn' | 'success';

  interface Props {
    transport: AuthUiTransport;
    labels?: Partial<AuthUiLabels>;
    onRegistered: (session: AuthUiSession) => void | Promise<void>;
    onError?: (error: AuthUiError) => void;
    /**
     * When true, the component skips the email + code steps and renders only
     * the WebAuthn registration. Hosts must then supply `presetEmail`
     * and `presetVerificationToken` (obtained through their own pre-auth flow).
     */
    skipEmailVerification?: boolean;
    presetEmail?: string;
    presetVerificationToken?: string;
    /** Optional default device name passed to the passkey registration. */
    deviceName?: string;
    /**
     * BR-39e Lot 6 (D17) — optional social/enterprise providers. Each renders a DS-styled button
     * that redirects to its `startHref` (`GET /auth/federation/:provider/start`). Empty/absent →
     * no federation UI (legacy hosts unaffected, K-UI-LEGACY). Only shown on the initial email step.
     */
    federationProviders?: AuthUiFederationProvider[];
  }

  let {
    transport,
    labels,
    onRegistered,
    onError,
    skipEmailVerification = false,
    presetEmail,
    presetVerificationToken,
    deviceName,
    federationProviders = [],
  }: Props = $props();

  const resolvedLabels = $derived(createDefaultAuthUiLabels(labels ?? {}));
  const CODE_LENGTH = 6;
  const emptyCode = () => Array<string>(CODE_LENGTH).fill('');

  // BR-39r L4 (C3, invite fall-through): only a SYNTACTIC `sit_`-prefixed token is treated as
  // an invite. When the server later rejects the invite it answers with the GENERIC
  // `email_verification_required` (never an `invalid_invite` signal); the component then silently
  // falls back to the cold email-first register, indistinguishable from a normal registration.
  const INVITE_TOKEN_PREFIX = 'sit_';

  // The fetch transport surfaces the raw server payload `{ error: { code, message } }` in
  // `AuthUiError.cause`; the generic invalid-invite outcome is `error.code === 'email_verification_required'`.
  const isEmailVerificationRequired = (err: AuthUiError): boolean => {
    const cause = err.cause as { error?: { code?: unknown } } | undefined;
    return cause?.error?.code === 'email_verification_required';
  };

  let email = $state(presetEmail ?? '');
  let codeDigits = $state(emptyCode());
  let loading = $state(false);
  let error = $state('');
  let success = $state('');
  let webauthnSupported = $state(false);
  let step = $state<Step>(skipEmailVerification ? 'webauthn' : 'email');
  let verificationToken = $state(presetVerificationToken ?? '');
  let userId = $state('');

  const codeString = $derived(codeDigits.join(''));

  onMount(() => {
    webauthnSupported = isWebAuthnSupported();
    if (!webauthnSupported) {
      error = resolvedLabels.registerUnsupportedBrowser;
    }
  });

  function isValidEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }

  async function focusCodeInput(index: number): Promise<void> {
    await tick();
    const target = document.getElementById(`auth-ui-code-${index}`) as HTMLInputElement | null;
    target?.focus();
  }

  function reportError(err: AuthUiError, fallback: string): void {
    // A 429 keeps the current step and its proof (verified code, email) untouched:
    // only the localized wait replaces the raw status.
    error = err.code === 'rate_limited'
      ? formatRateLimitedError(resolvedLabels, err.retryAfterSeconds)
      : err.message || fallback;
    onError?.(err);
  }

  async function handleRequestCode(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    const normalized = normalizeAuthEmail(email);
    if (!normalized || !isValidEmail(normalized)) {
      error = resolvedLabels.registerErrorInvalidEmail;
      return;
    }
    email = normalized;
    loading = true;
    error = '';
    success = '';

    const result = await transport.requestEmailCode({ email: normalized });
    loading = false;
    if (!result.ok) {
      reportError(result.error, resolvedLabels.registerErrorSendCode);
      if (result.error.code === 'rate_limited') {
        // A code from an earlier request may still be inside its 10-minute life:
        // open the code step so the person can finish with it.
        step = 'code';
        await focusCodeInput(0);
      }
      return;
    }
    success = resolvedLabels.registerSuccessCodeSent;
    step = 'code';
    await focusCodeInput(0);
  }

  function updateDigit(index: number, input: HTMLInputElement): void {
    const digits = input.value.replace(/[^0-9]/g, '');
    const digit = digits.slice(0, 1);
    input.value = digit;
    if (index === 0 && digits.length >= CODE_LENGTH) {
      applyCode(digits);
      return;
    }
    codeDigits[index] = digit;
    if (codeString.length === CODE_LENGTH) {
      void handleCodeSubmit();
    } else if (digit && index < CODE_LENGTH - 1) {
      void focusCodeInput(index + 1);
    }
  }

  function handleCodeKeydown(index: number, event: KeyboardEvent): void {
    if (event.key === 'Backspace' && !codeDigits[index] && index > 0) {
      codeDigits[index - 1] = '';
      void focusCodeInput(index - 1);
    } else if (event.key === 'ArrowLeft' && index > 0) {
      void focusCodeInput(index - 1);
    } else if (event.key === 'ArrowRight' && index < CODE_LENGTH - 1) {
      void focusCodeInput(index + 1);
    }
  }

  function handleCodePaste(event: ClipboardEvent): void {
    event.preventDefault();
    applyCode((event.clipboardData?.getData('text') ?? '').replace(/[^0-9]/g, ''));
  }

  function applyCode(value: string): void {
    const digits = value.slice(0, CODE_LENGTH).split('');
    digits.forEach((digit, index) => {
      codeDigits[index] = digit;
    });
    if (digits.length === CODE_LENGTH) {
      void handleCodeSubmit();
    } else {
      void focusCodeInput(digits.length);
    }
  }

  async function handleCodeSubmit(event?: SubmitEvent): Promise<void> {
    event?.preventDefault();
    if (step !== 'code' || loading || codeString.length !== CODE_LENGTH) {
      return;
    }
    loading = true;
    error = '';
    success = '';

    const result = await transport.verifyEmailCode({
      email: normalizeAuthEmail(email),
      code: codeString,
    });
    loading = false;
    if (!result.ok) {
      reportError(result.error, result.error.message);
      if (result.error.code !== 'rate_limited') {
        codeDigits = emptyCode();
        await focusCodeInput(0);
      }
      return;
    }
    verificationToken = result.value.verificationToken;
    step = 'webauthn';
  }

  // An expired or consumed proof collapses into the generic
  // `email_verification_required`: go back to the email step (silently when the
  // dropped proof is an invitation, with the expired-code label when it came from
  // a mailed code) so a fresh code finishes.
  function backToEmailForExpiredProof(err: AuthUiError): boolean {
    if (!isEmailVerificationRequired(err)) return false;
    const droppedInvite = verificationToken.startsWith(INVITE_TOKEN_PREFIX);
    verificationToken = '';
    codeDigits = emptyCode();
    step = 'email';
    success = '';
    error = droppedInvite ? '' : resolvedLabels.registerErrorCodeExpired;
    return true;
  }

  async function handleWebAuthnRegister(): Promise<void> {
    loading = true;
    error = '';
    success = '';

    const optionsResult = await transport.createPasskeyRegistrationOptions({
      email: normalizeAuthEmail(email),
      verificationToken,
      deviceName,
    });
    if (!optionsResult.ok) {
      if (backToEmailForExpiredProof(optionsResult.error)) {
        loading = false;
        return;
      }
      reportError(optionsResult.error, optionsResult.error.message);
      loading = false;
      return;
    }
    userId = optionsResult.value.userId;

    let credential;
    try {
      credential = await startPasskeyRegistration(optionsResult.value.options);
    } catch (err) {
      const authError = err as AuthUiError;
      error = getWebAuthnErrorMessage(authError, resolvedLabels);
      onError?.(authError);
      loading = false;
      return;
    }

    const verifyResult = await transport.verifyPasskeyRegistration({
      email: normalizeAuthEmail(email),
      verificationToken,
      userId,
      credential,
      deviceName,
    });
    loading = false;
    if (!verifyResult.ok) {
      if (backToEmailForExpiredProof(verifyResult.error)) return;
      reportError(verifyResult.error, verifyResult.error.message);
      return;
    }
    step = 'success';
    success = resolvedLabels.registerSuccessRedirecting;
    await onRegistered(verifyResult.value);
  }

  function backToEmail(): void {
    step = 'email';
    codeDigits = emptyCode();
  }
</script>

<div class="auth-ui-register">
  <header class="auth-ui-header">
    <Typography variant="h2" align="center">{resolvedLabels.registerTitle}</Typography>
    <Typography variant="body-sm" tone="muted" align="center">{resolvedLabels.registerSubtitle}</Typography>
  </header>

  {#if !webauthnSupported}
    <Alert tone="error" title={resolvedLabels.registerUnsupportedBrowserTitle} message={error} />
  {:else if step === 'email'}
    <form class="auth-ui-form" onsubmit={handleRequestCode}>
      <Input
        id="auth-ui-register-email"
        label={resolvedLabels.registerEmailLabel}
        type="email"
        required
        bind:value={email}
        disabled={loading}
        placeholder={resolvedLabels.emailPlaceholder}
      />
      {#if success}
        <Alert tone="success" title={success} />
      {/if}
      <Button
        variant="primary"
        type="submit"
        disabled={loading || !email.trim() || !isValidEmail(email.trim())}
      >
        {loading ? resolvedLabels.registerSendingCode : resolvedLabels.registerGetCode}
      </Button>
      {#if error}
        <Alert tone="error" title={error} />
      {/if}
      <div class="auth-ui-actions">
        <Typography variant="body-sm" tone="muted">
          {resolvedLabels.registerAlreadyHaveAccountPrompt}
          <slot name="login-link">
            <a class="st-link st-link--standalone" href="/auth/login">{resolvedLabels.registerAlreadyHaveAccount}</a>
          </slot>
        </Typography>
      </div>
      <AuthFederationButtons providers={federationProviders} {labels} />
    </form>
  {:else if step === 'code'}
    <form class="auth-ui-form" onsubmit={handleCodeSubmit}>
      <Input
        id="auth-ui-register-email-readonly"
        label={resolvedLabels.registerEmailLabel}
        type="email"
        value={email}
        disabled
      />
      <div class="auth-ui-field">
        <label id="auth-ui-code-label" class="auth-ui-label" for="auth-ui-code-0">{resolvedLabels.registerCodeLabel}</label>
        <div class="auth-ui-code-row" role="group" aria-labelledby="auth-ui-code-label" onpaste={handleCodePaste}>
          {#each codeDigits as digit, index (index)}
            <input
              id={`auth-ui-code-${index}`}
              type="text"
              inputmode="numeric"
              maxlength={index === 0 ? CODE_LENGTH : 1}
              aria-label={resolvedLabels.registerCodeDigitLabel
                ?.replace('{index}', String(index + 1))
                .replace('{total}', String(codeDigits.length))}
              disabled={loading}
              value={digit}
              oninput={(e) => updateDigit(index, e.currentTarget)}
              onkeydown={(e) => handleCodeKeydown(index, e)}
              autocomplete={index === 0 ? 'one-time-code' : 'off'}
              class="auth-ui-code-input"
            />
          {/each}
        </div>
        <Typography variant="caption" tone="muted" align="center">{resolvedLabels.registerCodeHelp}</Typography>
      </div>
      {#if error}
        <Alert tone="error" title={error} />
      {/if}
      <Button variant="primary" type="submit" disabled={loading || codeString.length !== CODE_LENGTH}>
        {loading ? resolvedLabels.registerVerifyingCode : resolvedLabels.registerVerifyCode}
      </Button>
      <Button variant="secondary" type="button" onclick={backToEmail} aria-label={resolvedLabels.registerChangeEmail}>
        {resolvedLabels.registerChangeEmailShort ?? resolvedLabels.registerChangeEmail}
      </Button>
    </form>
  {:else if step === 'webauthn'}
    <div class="auth-ui-section">
      <Alert tone="info" title={resolvedLabels.registerCodeVerifiedTitle} message={resolvedLabels.registerDeviceNow} />
      {#if error}
        <Alert tone="error" title={error} />
      {/if}
      <Button variant="primary" type="button" disabled={loading} onclick={handleWebAuthnRegister}>
        {loading ? resolvedLabels.registerRegistering : resolvedLabels.registerPasskeyButton}
      </Button>
    </div>
  {:else if step === 'success'}
    <Alert tone="success" title={resolvedLabels.registerSuccessTitle} message={success} />
  {/if}
</div>

<style>
  .auth-ui-register {
    display: flex; flex-direction: column; gap: 1.5rem;
    max-width: 28rem; margin: 0 auto; padding: 2rem 1rem;
  }
  .auth-ui-header { text-align: center; display: flex; flex-direction: column; gap: 0.5rem; }
  .auth-ui-form, .auth-ui-section {
    display: flex; flex-direction: column; gap: 1rem;
  }
  .auth-ui-field { display: flex; flex-direction: column; gap: 0.375rem; }
  .auth-ui-label { font-size: 0.875rem; font-weight: 500; }
  .auth-ui-code-row { display: flex; gap: 0.5rem; justify-content: center; }
  .auth-ui-code-input {
    width: 3rem; height: 3.5rem;
    text-align: center;
    font-size: 1.5rem; font-weight: 600;
    border: 2px solid var(--st-color-border, #d1d5db);
    border-radius: var(--st-radius-lg, 0.5rem);
  }
  .auth-ui-code-input:focus {
    border-color: var(--st-component-control-focusRing, var(--st-semantic-border-interactive, currentColor));
    outline: 2px solid var(--st-component-control-focusRing, var(--st-semantic-border-interactive, currentColor));
    outline-offset: 1px;
  }
  .auth-ui-code-input:disabled { opacity: 0.5; cursor: not-allowed; }
  .auth-ui-actions { text-align: center; }
</style>
