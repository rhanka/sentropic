import { describe, expect, it } from 'vitest';

import type { SiteLoginHandle, SiteLoginSession } from '../src/site-login/index.js';
import { createSiteLogin } from '../src/site-login/index.js';

import { ACR, PUBLIC_ORIGIN, USER_ID, createFakeIdp, readSetCookie } from './__fixtures__/site-login/fake-idp.js';
import { createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

const sessionCookieOf = (response: Response): string =>
  readSetCookie(response, '__Host-remote_session') ?? '';

const sessionRequest = (cookie: string): Request =>
  new Request(`${PUBLIC_ORIGIN}/auth/session`, {
    headers: { cookie: `__Host-remote_session=${cookie}` },
  });

const boot = async (overrides: Parameters<typeof createTestPolicy>[2] = {}) => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const logoutEvents: string[] = [];
  const login = createSiteLogin(
    createTestPolicy(idp, clock, {
      onLogout: (siteSessionId) => void logoutEvents.push(siteSessionId),
      ...overrides,
    }),
  );
  return { clock, idp, login, logoutEvents };
};

interface LoginResult {
  readonly authorizeUrl: URL;
  readonly login: SiteLoginHandle;
  readonly loginResponse: Response;
  readonly pending: { nonce: string; returnTo: string; state: string };
  readonly setup: Awaited<ReturnType<typeof boot>>;
}

const startLogin = async (returnTo = '/sessions'): Promise<LoginResult> => {
  const setup = await boot();
  const loginResponse = await setup.login.router.request(
    `/auth/login?return_to=${encodeURIComponent(returnTo)}`,
  );
  const pending = await setup.login.readPendingAuthorization(loginResponse);
  if (!pending) throw new Error('preauth cookie did not open');

  return {
    authorizeUrl: new URL(loginResponse.headers.get('location') ?? ''),
    login: setup.login,
    loginResponse,
    pending,
    setup,
  };
};

const callback = async (
  claims: Record<string, unknown> = {},
  cookieOverride?: string,
  prepared?: LoginResult,
): Promise<{
  location: string;
  login: SiteLoginHandle;
  response: Response;
  session: SiteLoginSession | null;
  cookie: string;
  setup: Awaited<ReturnType<typeof boot>>;
}> => {
  const { authorizeUrl, login, loginResponse, pending, setup } = prepared ?? (await startLogin());
  setup.idp.nextClaims = {
    acr: ACR,
    amr: ['hwk', 'user', 'mfa'],
    auth_time: Math.floor(setup.clock.now() / 1000),
    nonce: pending.nonce,
    tid: 'sentropic',
    ...claims,
  };
  const preauth = readSetCookie(loginResponse, '__Host-remote_session_preauth') ?? '';
  const query = new URLSearchParams({ code: 'auth-code-1', state: authorizeUrl.searchParams.get('state') ?? '' });
  const response = await login.router.request(`/auth/callback?${query.toString()}`, {
    headers: { cookie: `__Host-remote_session_preauth=${cookieOverride ?? preauth}` },
  });
  const cookie = sessionCookieOf(response);

  return {
    cookie,
    location: response.headers.get('location') ?? '',
    login,
    response,
    session: cookie ? await login.readSession(sessionRequest(cookie)) : null,
    setup,
  };
};

describe('createSiteLogin — GET /auth/callback', () => {
  it('mints an 8-hour absolute session bound to the sentropic tenant', async () => {
    const { response, session, setup, location, cookie } = await callback();

    expect(response.status).toBe(303);
    expect(location).toBe('/sessions');
    expect(session).toEqual(
      expect.objectContaining({
        acr: ACR,
        amr: ['hwk', 'user', 'mfa'],
        emailVerified: expect.any(Boolean),
        meshId: 'remote-preprod',
        site: 'remote',
        tenantId: 'sentropic',
        userId: USER_ID,
      }),
    );
    expect(session?.expiresAt).toBe(setup.clock.now() + 8 * 60 * 60 * 1000);
    expect(session?.siteSessionId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie).toMatch(/^v1\./);
  });

  it('exchanges the code as client_secret_basic with the PKCE verifier and redirect: error', async () => {
    const { setup } = await callback();

    expect(setup.idp.tokenRequests).toHaveLength(1);
    expect(setup.idp.tokenRequests[0]).toMatchObject({
      authorization: `Basic ${btoa('remote:client-secret-value')}`,
      redirect: 'error',
    });
    expect(setup.idp.tokenRequests[0]?.body).toMatchObject({
      client_id: 'remote',
      code: 'auth-code-1',
      code_verifier: expect.stringMatching(/^[A-Za-z0-9._~-]{43,128}$/),
      grant_type: 'authorization_code',
      redirect_uri: 'https://remote.sent-tech.ca/auth/callback',
    });
  });

  it('clears the preauth cookie on the callback response', async () => {
    const { response } = await callback();

    expect(response.headers.getSetCookie()).toEqual(
      expect.arrayContaining([expect.stringContaining('__Host-remote_session_preauth=;')]),
    );
  });

  it('accepts a 9-minute-old auth_time and refuses an 11-minute-old one', async () => {
    const clock = createTestClock();
    const nowSec = Math.floor(clock.now() / 1000);
    const fresh = await callback({ auth_time: nowSec - 9 * 60 });
    const stale = await callback({ auth_time: nowSec - 11 * 60 });

    expect(fresh.session).not.toBeNull();
    expect(stale.response.status).toBe(401);
    await expect(stale.response.json()).resolves.toEqual({ code: 'auth_time_too_old' });
  });

  it('tolerates 4 s of future auth_time but refuses 10 s', async () => {
    const clock = createTestClock();
    const nowSec = Math.floor(clock.now() / 1000);
    const skewed = await callback({ auth_time: nowSec + 4 });
    const future = await callback({ auth_time: nowSec + 10 });

    expect(skewed.session).not.toBeNull();
    expect(future.response.status).toBe(401);
    await expect(future.response.json()).resolves.toEqual({ code: 'auth_time_in_future' });
  });

  it.each([
    ['wrong acr', { acr: 'urn:sentropic:loa:bearer' }, 'acr_mismatch'],
    ['missing hwk in amr', { amr: ['user', 'mfa'] }, 'amr_mismatch'],
    ['non-allowlisted subject', { sub: 'intruder' }, 'subject_not_allowed'],
    ['mismatched tid', { tid: 'other' }, 'tenant_mismatch'],
    ['missing jti', { jti: undefined }, 'jti_missing'],
  ])('refuses %s', async (_label, claims, code) => {
    const { response, session } = await callback(claims);

    expect(session).toBeNull();
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ code });
  });

  it('refuses a nonce that does not echo the sealed preauth nonce', async () => {
    const { response } = await callback({ nonce: 'attacker-nonce' });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ code: 'nonce_mismatch' });
  });

  it('refuses a cross-browser state', async () => {
    const { response } = await callback({}, 'preauth-from-another-browser');

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'state_mismatch' });
  });

  it('refuses a minted token when the IdP token endpoint fails', async () => {
    const prepared = await startLogin();
    prepared.setup.idp.failTokenExchange = true;

    const { response } = await callback({}, undefined, prepared);

    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toEqual({ code: 'token_exchange_failed' });
  });

  it('keeps expiresAt frozen across repeated reads (8 h absolute, never sliding)', async () => {
    const { session, login, setup, cookie } = await callback();

    setup.clock.advance(7 * 60 * 60 * 1000);
    const again = await login.readSession(sessionRequest(cookie));
    expect(again?.expiresAt).toBe(session?.expiresAt);
    expect(again?.issuedAt).toBe(session?.issuedAt);
    expect(again?.siteSessionId).toBe(session?.siteSessionId);

    setup.clock.advance(60 * 60 * 1000 + 1);
    await expect(login.readSession(sessionRequest(cookie))).resolves.toBeNull();
  });

  it('rejects duplicate __Host- cookies with 400 duplicate_cookie', async () => {
    const { login, cookie } = await callback();

    const response = await login.router.request('/auth/session', {
      headers: { cookie: `__Host-remote_session=${cookie}; __Host-remote_session=${cookie}` },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ code: 'duplicate_cookie' });
  });

  it('fails closed when the allowlist is empty', async () => {
    const idp = await createFakeIdp();
    const clock = createTestClock();

    expect(() => createSiteLogin(createTestPolicy(idp, clock, { allowedUserIds: [] }))).toThrow(
      /allowedUserIds/,
    );
  });
});
