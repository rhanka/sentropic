import { describe, expect, it } from 'vitest';

import { createSiteLogin } from '../src/site-login/index.js';

import {
  ACR,
  PUBLIC_ORIGIN,
  REDIRECT_URI,
  createFakeIdp,
  readSetCookie,
  readSetCookieAttributes,
} from './__fixtures__/site-login/fake-idp.js';
import { createTestClock, createTestPolicy } from './__fixtures__/site-login/policy.js';

const setup = async () => {
  const idp = await createFakeIdp();
  const clock = createTestClock();
  const policy = createTestPolicy(idp, clock);
  const login = createSiteLogin(policy);
  return { clock, idp, login, policy };
};

describe('createSiteLogin — GET /auth/login', () => {
  it('redirects to the discovered authorize endpoint with forced prompt=login and PKCE S256', async () => {
    const { login, policy } = await setup();

    const response = await login.router.request('/auth/login?return_to=/sessions');

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin + location.pathname).toBe(
      'https://auth.test.sent-tech.ca/api/v1/auth/oauth/authorize',
    );
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('scope')).toBe('openid profile email');
    expect(location.searchParams.get('client_id')).toBe('remote');
    expect(location.searchParams.get('redirect_uri')).toBe(REDIRECT_URI);
    expect(location.searchParams.get('prompt')).toBe('login');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('code_challenge')).not.toContain('=');
    expect(location.searchParams.get('tenant')).toBe(policy.tenantId);
    expect(location.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(location.searchParams.get('nonce')).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  });

  it('seals a 10-minute HttpOnly Secure SameSite=Lax __Host- preauth cookie', async () => {
    const { login } = await setup();

    const response = await login.router.request('/auth/login');
    const attributes = readSetCookieAttributes(response, '__Host-remote_session_preauth') ?? '';

    expect(attributes).toContain('HttpOnly');
    expect(attributes).toContain('Secure');
    expect(attributes).toContain('Path=/');
    expect(attributes).toContain('SameSite=Lax');
    expect(readSetCookie(response, '__Host-remote_session_preauth')).toMatch(/^v1\./);
  });

  it.each(['//attacker.tld', '/%2fattacker.tld', 'https://attacker.tld/x', '/\\attacker.tld'])(
    'sanitizes hostile return_to=%s to the site root',
    async (returnTo) => {
      const { login } = await setup();

      const response = await login.router.request(`/auth/login?return_to=${encodeURIComponent(returnTo)}`);
      const cookie = readSetCookie(response, '__Host-remote_session_preauth') ?? '';

      expect(response.status).toBe(302);
      expect(response.headers.get('location')).not.toContain('attacker');
      expect(login.verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/auth/login`))).toBe(false);
      expect(cookie).toMatch(/^v1\./);
      expect(await login.readPendingAuthorization(response)).toEqual(
        expect.objectContaining({ returnTo: '/' }),
      );
    },
  );
});

describe('createSiteLogin — verifyExactOrigin', () => {
  it.each([
    ['missing Origin', undefined],
    ['null Origin', 'null'],
    ['parent origin', 'https://sent-tech.ca'],
    ['sibling site', 'https://pages.sent-tech.ca'],
  ])('refuses %s', async (_label, origin) => {
    const { login, policy } = await setup();
    const headers = origin === undefined ? {} : { origin };

    expect(login.verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/auth/logout`, { headers }))).toBe(false);
    expect(
      login.verifyExactOrigin(
        new Request(`${PUBLIC_ORIGIN}/auth/logout`, { headers: { ...headers, 'sec-fetch-site': 'same-origin' } }),
      ),
    ).toBe(false);
    expect(login.verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/auth/logout`, { headers: { origin: policy.publicOrigin } }))).toBe(true);
  });

  it('accepts only the byte-exact public origin', async () => {
    const { login } = await setup();

    for (const origin of [`${PUBLIC_ORIGIN}/`, `${PUBLIC_ORIGIN}.evil.tld`, 'HTTPS://REMOTE.SENT-TECH.CA']) {
      expect(login.verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/x`, { headers: { origin } }))).toBe(false);
    }
    expect(login.verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/x`, { headers: { origin: PUBLIC_ORIGIN } }))).toBe(true);
  });

  it('exports the standalone guard and defaults requiredAcr to the passkey-fresh assurance', async () => {
    const { verifyExactOrigin } = await import('../src/site-login/index.js');
    const { login } = await setup();

    expect(verifyExactOrigin(new Request(`${PUBLIC_ORIGIN}/x`, { headers: { origin: PUBLIC_ORIGIN } }), PUBLIC_ORIGIN)).toBe(true);
    expect(login.policy.requiredAcr).toBe(ACR);
    expect(login.policy.requiredAmr).toEqual(['hwk', 'user', 'mfa']);
  });
});
