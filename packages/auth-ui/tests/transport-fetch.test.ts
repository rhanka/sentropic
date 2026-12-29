import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatRateLimitedError, formatRateLimitedRetry } from '../src/errors.js';
import { createDefaultAuthUiLabels, createFrenchAuthUiLabels } from '../src/labels.js';
import { createDefaultFetchTransport } from '../src/transport-fetch.js';
import { assertAuthUiTransport } from '../src/index.js';

const makeResponse = (body: unknown, init: { status?: number } = {}): Response =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'Content-Type': 'application/json' },
  });

describe('default fetch transport', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
  });

  it('exposes the full AuthUiTransport contract', () => {
    fetchMock.mockResolvedValue(makeResponse({}));
    const transport = createDefaultFetchTransport({ baseUrl: '/auth', fetch: fetchMock });
    expect(assertAuthUiTransport(transport)).toBe(transport);
  });

  it('mounts each method under the configured base URL prefix', async () => {
    fetchMock.mockResolvedValue(makeResponse({ delivery: 'email' }));
    const transport = createDefaultFetchTransport({ baseUrl: '/admin/auth', fetch: fetchMock });

    await transport.requestEmailCode({ email: 'user@example.com' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/admin/auth/email/verify-request',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('posts magic-link requests with optional continue/returnUrl', async () => {
    fetchMock.mockResolvedValue(makeResponse({ delivery: 'magic_link', success: true }));
    const transport = createDefaultFetchTransport({ baseUrl: '/api/v1/auth', fetch: fetchMock });

    await transport.requestMagicLink?.({ email: 'user@example.com', continue: 'sealed-continue' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/auth/magic-link/request');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({
      email: 'user@example.com',
      continue: 'sealed-continue',
    });
  });

  it('sends static headers and credentials by default', async () => {
    fetchMock.mockResolvedValue(makeResponse({}));
    const transport = createDefaultFetchTransport({
      baseUrl: '/auth',
      fetch: fetchMock,
      headers: { 'x-tenant': 'workspace-42' },
    });

    await transport.listCredentials();
    const [, init] = fetchMock.mock.calls[0];
    expect(init.credentials).toBe('include');
    expect((init.headers as Record<string, string>)['x-tenant']).toBe('workspace-42');
  });

  it('maps approveDevicePairing camelCase input to snake_case body', async () => {
    fetchMock.mockResolvedValue(makeResponse({ deviceName: 'Laptop' }));
    const transport = createDefaultFetchTransport({ baseUrl: '/auth', fetch: fetchMock });

    await transport.approveDevicePairing({ userCode: 'PAIR-1234', deviceName: 'Laptop' });
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body as string)).toEqual({ user_code: 'PAIR-1234', device_name: 'Laptop' });
  });

  it('returns AuthUiResult error on non-2xx responses with server message', async () => {
    fetchMock.mockResolvedValue(makeResponse({ message: 'Invalid code' }, { status: 400 }));
    const transport = createDefaultFetchTransport({ baseUrl: '/auth', fetch: fetchMock });

    const result = await transport.verifyEmailCode({ email: 'u@example.com', code: '000000' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('transport_error');
      expect(result.error.message).toBe('Invalid code');
    }
  });

  it('surfaces the closed code of a nested { error: { code, message } } DTO', async () => {
    fetchMock.mockResolvedValue(makeResponse(
      { error: { code: 'authentication_verification_failed', message: 'Authentication verification failed.' } },
      { status: 401 },
    ));
    const transport = createDefaultFetchTransport({ baseUrl: '/auth', fetch: fetchMock });

    const result = await transport.verifyEmailCode({ email: 'u@example.com', code: '000000' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.message).toBe('Authentication verification failed. (authentication_verification_failed)');
      expect(result.error.retryable).toBe(false);
    }

    fetchMock.mockResolvedValue(makeResponse({ error: { code: 'credential_not_found' } }, { status: 401 }));
    const codeOnly = await transport.verifyEmailCode({ email: 'u@example.com', code: '000000' });
    expect(codeOnly.ok ? null : codeOnly.error.message).toBe('credential_not_found');
  });

  it('maps a 429 to a typed rate_limited error carrying the wait', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'rate_limited', message: 'Too many attempts. Try again later.', retryAfterSeconds: 1800 },
    }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1800' } }));
    const transport = createDefaultFetchTransport({ baseUrl: '/api/v1/auth', fetch: fetchMock });

    const result = await transport.verifyPasskeyRegistration({
      email: 'u@example.com', verificationToken: 'token', userId: 'user-1',
      credential: {} as never, deviceName: 'Laptop',
    } as never);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('rate_limited');
      expect(result.error.retryAfterSeconds).toBe(1800);
      expect(result.error.retryable).toBe(true);
    }

    fetchMock.mockResolvedValue(makeResponse(
      { error: { code: 'rate_limited', retryAfterSeconds: 3661 } }, { status: 429 },
    ));
    const fromBody = await transport.createPasskeyRegistrationOptions({ email: 'u@example.com' });
    expect(fromBody.ok ? null : fromBody.error.retryAfterSeconds).toBe(3661);
  });

  it('formats the localized retry wait in whole minutes', () => {
    const labels = createFrenchAuthUiLabels();
    expect(formatRateLimitedRetry(labels.registerErrorRateLimited, 1800))
      .toBe("Trop d'essais. Réessayez dans environ 30 minutes.");
    expect(formatRateLimitedRetry(labels.registerErrorRateLimited, 61)).toContain('2 minutes');
    expect(formatRateLimitedError(labels, 1)).toBe("Trop d'essais. Réessayez dans environ 2 minutes.");
    expect(formatRateLimitedError(createDefaultAuthUiLabels(), 60))
      .toBe('Too many attempts. Try again in about 2 minutes.');
    expect(formatRateLimitedRetry(
      labels.registerErrorRateLimited, undefined, labels.registerErrorRateLimitedNoWait))
      .toBe("Trop d'essais. Réessayez plus tard.");
    expect(labels.registerErrorCodeExpired).toBe('Votre code a expiré. Demandez-en un nouveau.');
  });

  it('says a wait above 90 minutes in hours, in both languages', () => {
    const french = createFrenchAuthUiLabels();
    const english = createDefaultAuthUiLabels();
    expect(formatRateLimitedError(french, 5_400)).toBe("Trop d'essais. Réessayez dans environ 90 minutes.");
    expect(formatRateLimitedError(french, 5_401)).toBe("Trop d'essais. Réessayez dans environ 2 heures.");
    expect(formatRateLimitedError(english, 5_401)).toBe('Too many attempts. Try again in about 2 hours.');
    expect(formatRateLimitedError(french, 86_400)).toBe("Trop d'essais. Réessayez dans environ 24 heures.");
    expect(formatRateLimitedError(english, 86_399)).toBe('Too many attempts. Try again in about 24 hours.');
    expect(formatRateLimitedError(english, 5_400)).toBe('Too many attempts. Try again in about 90 minutes.');
    expect(formatRateLimitedError(english, undefined)).toBe('Too many attempts. Try again later.');
  });

  it('triggers onUnauthorized when an authenticated request gets 401', async () => {
    const onUnauthorized = vi.fn();
    fetchMock.mockResolvedValue(makeResponse({ message: 'no session' }, { status: 401 }));
    const transport = createDefaultFetchTransport({
      baseUrl: '/auth',
      fetch: fetchMock,
      onUnauthorized,
    });

    await transport.listCredentials();
    expect(onUnauthorized).toHaveBeenCalledOnce();
  });

  it('does not trigger onUnauthorized for public 401s (login/options)', async () => {
    const onUnauthorized = vi.fn();
    fetchMock.mockResolvedValue(makeResponse({ message: 'rate-limited' }, { status: 401 }));
    const transport = createDefaultFetchTransport({
      baseUrl: '/auth',
      fetch: fetchMock,
      onUnauthorized,
    });

    await transport.createPasskeyAuthenticationOptions({});
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it('classifies network exceptions as retryable transport_error', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const transport = createDefaultFetchTransport({ baseUrl: '/auth', fetch: fetchMock });

    const result = await transport.refreshSession();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('transport_error');
      expect(result.error.retryable).toBe(true);
    }
  });
});
