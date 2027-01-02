<script lang="ts">
  import { Alert, Button, Input, Typography } from '@sentropic/design-system-svelte';
  import {
    createAuthUiError,
    createDefaultAuthUiLabels,
    formatRateLimitedError,
    normalizeAuthEmail,
    type AuthUiError,
    type AuthUiLabels,
    type AuthUiTransport,
  } from '../contracts.js';

  // A provider that shares no verified email (Facebook always, GitHub without a verified primary
  // email) lands here from the federation callback. The user proves an email with the existing
  // code flow, then the challenge completion signs them in and returns the next location.
  interface Props {
    transport: AuthUiTransport;
    labels?: Partial<AuthUiLabels>;
    /** Display name of the provider that started the flow (e.g. `'Facebook'`). */
    providerLabel: string;
    onCompleted: (location: string) => void | Promise<void>;
    onError?: (error: AuthUiError) => void;
  }

  let { transport, labels, providerLabel, onCompleted, onError }: Props = $props();

  const resolvedLabels = $derived(createDefaultAuthUiLabels(labels ?? {}));

  let step = $state<'email' | 'code'>('email');
  let email = $state('');
  let code = $state('');
  let loading = $state(false);
  let error = $state('');
  let success = $state('');

  function fail(err: AuthUiError, fallback: string): void {
    error = err.code === 'rate_limited'
      ? formatRateLimitedError(resolvedLabels, err.retryAfterSeconds)
      : err.message || fallback;
    onError?.(err);
  }

  async function requestCode(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    const normalized = normalizeAuthEmail(email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      error = resolvedLabels.registerErrorInvalidEmail;
      return;
    }
    email = normalized;
    loading = true;
    error = '';
    const result = await transport.requestEmailCode({ email: normalized });
    loading = false;
    if (!result.ok) {
      fail(result.error, resolvedLabels.registerErrorSendCode);
      // A code from an earlier request may still work: open the code step.
      if (result.error.code === 'rate_limited') step = 'code';
      return;
    }
    success = resolvedLabels.registerSuccessCodeSent;
    step = 'code';
  }

  async function verifyCode(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (loading || code.trim().length !== 6) return;
    loading = true;
    error = '';
    const verified = await transport.verifyEmailCode({ email, code: code.trim() });
    if (!verified.ok) {
      loading = false;
      code = '';
      return fail(verified.error, verified.error.message);
    }
    const complete = transport.completeFederationChallenge;
    if (!complete) {
      loading = false;
      return fail(createAuthUiError('invalid_input', resolvedLabels.federationVerifyMissing), '');
    }
    const result = await complete({ email, verificationToken: verified.value.verificationToken });
    loading = false;
    if (!result.ok) return fail(result.error, resolvedLabels.federationVerifyMissing);
    await onCompleted(result.value.location);
  }

  function changeEmail(): void {
    step = 'email';
    code = '';
    success = '';
    error = '';
  }
</script>

<div class="auth-ui-federation-verify">
  <header class="auth-ui-header">
    <Typography variant="h2" align="center">{resolvedLabels.federationVerifyTitle}</Typography>
    <Typography variant="body-sm" tone="muted" align="center">
      {resolvedLabels.federationVerifySubtitle.replace('{provider}', providerLabel)}
    </Typography>
  </header>

  {#if step === 'email'}
    <form class="auth-ui-form" onsubmit={requestCode}>
      <Input id="auth-ui-federation-email" label={resolvedLabels.registerEmailLabel} type="email" required
        bind:value={email} disabled={loading} placeholder={resolvedLabels.emailPlaceholder} />
      {#if error}<Alert tone="error" title={error} />{/if}
      <Button variant="primary" type="submit" disabled={loading || !email.trim()}>
        {loading ? resolvedLabels.registerSendingCode : resolvedLabels.registerGetCode}
      </Button>
    </form>
  {:else}
    <form class="auth-ui-form" onsubmit={verifyCode}>
      {#if success}<Alert tone="success" title={success} />{/if}
      <Input id="auth-ui-federation-code" label={resolvedLabels.registerCodeLabel} inputmode="numeric"
        autocomplete="one-time-code" maxlength={6} required bind:value={code} disabled={loading} />
      <Typography variant="caption" tone="muted">{resolvedLabels.registerCodeHelp}</Typography>
      {#if error}<Alert tone="error" title={error} />{/if}
      <Button variant="primary" type="submit" disabled={loading || code.trim().length !== 6}>
        {loading ? resolvedLabels.registerVerifyingCode : resolvedLabels.registerVerifyCode}
      </Button>
      <Button variant="secondary" type="button" onclick={changeEmail} aria-label={resolvedLabels.registerChangeEmail}>
        {resolvedLabels.registerChangeEmailShort ?? resolvedLabels.registerChangeEmail}
      </Button>
    </form>
  {/if}
</div>

<style>
  .auth-ui-federation-verify {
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
  .auth-ui-form {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }
</style>
