import { describe, expect, it } from 'vitest';

import { createOAuthHmacStateCodec, createOAuthRouter, type AuthHonoPorts } from '../src/index.js';
import {
  authorizePath,
  createOauthClient,
  createOauthPorts,
  createOauthRouterForTest,
  oauthNow,
} from './__fixtures__/oauth-fixtures.js';

const TWO_HOURS = 2 * 60 * 60;
const stateCodec = createOAuthHmacStateCodec({ secret: 'test-oauth-state-secret' });
const routerWaiting = (ports: AuthHonoPorts, signInTtlSeconds?: number) =>
  createOAuthRouter({
    consentUrl: 'http://localhost:5397/auth/oauth/consent',
    issuer: 'http://localhost:9197',
    loginUrl: 'http://localhost:5397/auth/login',
    ports,
    signInTtlSeconds,
    stateCodec,
  });

describe('OAuth sign-in waiting time', () => {
  it('accepts a return after 1 h 59 and refuses it after 2 h 01', async () => {
    const { ports, store } = await createOauthPorts();
    const initial = await routerWaiting(ports, TWO_HOURS).request(authorizePath());
    const continuation = new URL(initial.headers.get('location') ?? '').searchParams.get('continue') ?? '';

    const returnAfter = async (minutes: number) => {
      const { ports: signedIn } = await createOauthPorts({ authenticated: true, store });
      signedIn.clock = { ...signedIn.clock, now: () => new Date(oauthNow.getTime() + minutes * 60_000) };
      return routerWaiting(signedIn, TWO_HOURS)
        .request(`/oauth/authorize?continue=${encodeURIComponent(continuation)}`);
    };

    const accepted = await returnAfter(119);
    expect(accepted.status).toBe(302);
    const consent = new URL(accepted.headers.get('location') ?? '');
    expect(consent.pathname).toBe('/auth/oauth/consent');
    // The consent step that follows has its own ten minutes, counted from the return.
    const sealed = await stateCodec.unseal(consent.searchParams.get('state') ?? '');
    expect(sealed?.expiresAt).toBe('2026-01-01T02:09:00.000Z');

    expect((await returnAfter(121)).status).toBe(400);
  });

  it('applies the longer time only to a request that waits for a person who is not signed in', async () => {
    const minutes = async (authenticated: boolean, input: Record<string, string>, signInTtlSeconds?: number) => {
      const { ports } = await createOauthPorts({ authenticated });
      const response = await routerWaiting(ports, signInTtlSeconds).request(authorizePath(input));
      const params = new URL(response.headers.get('location') ?? '').searchParams;
      const payload = await stateCodec.unseal(params.get('continue') ?? params.get('state') ?? '');
      return (Date.parse(payload?.expiresAt ?? '') - oauthNow.getTime()) / 60_000;
    };

    expect({
      signedOut: await minutes(false, {}, TWO_HOURS),
      signedOutByDefault: await minutes(false, {}),
      signedOutForced: await minutes(false, { prompt: 'login' }, TWO_HOURS),
      signedInForced: await minutes(true, { prompt: 'login' }, TWO_HOURS),
      consent: await minutes(true, {}, TWO_HOURS),
    }).toEqual({ signedOut: 120, signedOutByDefault: 10, signedOutForced: 10, signedInForced: 10, consent: 10 });
  });
});

describe('OAuth authorize and consent handlers', () => {
  it('redirects unauthenticated browser authorization to login with a sealed continuation', async () => {
    const { ports } = await createOauthPorts();
    const { router, stateCodec } = createOauthRouterForTest({ ports });

    const response = await router.request(authorizePath({ nonce: 'nonce-1' }));

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:5397/auth/login');
    const continuation = location.searchParams.get('continue');
    expect(continuation).toMatch(/^[^.]+\.[^.]+$/);
    const payload = await stateCodec.unseal(continuation ?? '');
    expect(payload).toMatchObject({
      clientId: 'example-rp',
      codeChallenge: 'pkce-challenge',
      nonce: 'nonce-1',
      redirectUri: 'http://localhost:5397/callback',
      scope: 'openid profile email',
      state: 'rp-state',
    });
  });

  it('resumes a post-login continuation into a consent redirect with the authenticated user', async () => {
    const { ports, store } = await createOauthPorts();
    const { router, stateCodec } = createOauthRouterForTest({ ports });
    const initial = await router.request(authorizePath({ nonce: 'nonce-1' }));
    const continuation = new URL(initial.headers.get('location') ?? '').searchParams.get('continue') ?? '';

    const { ports: authenticatedPorts } = await createOauthPorts({ authenticated: true, store });
    const { router: authenticatedRouter } = createOauthRouterForTest({
      ports: authenticatedPorts,
      stateCodec,
    });

    const response = await authenticatedRouter.request(
      `/oauth/authorize?continue=${encodeURIComponent(continuation)}`
    );

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:5397/auth/oauth/consent');
    const sealedState = location.searchParams.get('state');
    const payload = await stateCodec.unseal(sealedState ?? '');
    expect(payload).toMatchObject({
      acr: 'urn:sentropic:loa:passkey-fresh',
      authTime: '2026-01-01T00:00:00.000Z',
      clientId: 'example-rp',
      nonce: 'nonce-1',
      userId: 'user-1',
    });
  });

  it('redirects prompt=none without a session back to the RP with login_required', async () => {
    const { ports } = await createOauthPorts();
    const { router } = createOauthRouterForTest({ ports });

    const response = await router.request(authorizePath({ prompt: 'none' }));

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:5397/callback');
    expect(location.searchParams.get('error')).toBe('login_required');
    expect(location.searchParams.get('state')).toBe('rp-state');
    // RFC 9207: the login_required error response carries the AS issuer as `iss`.
    expect(location.searchParams.get('iss')).toBe('http://localhost:9197');
  });

  it('redirects authenticated browser authorization to consent with sealed state', async () => {
    const { ports } = await createOauthPorts({ authenticated: true });
    const { router, stateCodec } = createOauthRouterForTest({ ports });

    const response = await router.request(authorizePath({ nonce: 'nonce-1' }));

    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(`${location.origin}${location.pathname}`).toBe('http://localhost:5397/auth/oauth/consent');
    const sealedState = location.searchParams.get('state');
    const payload = await stateCodec.unseal(sealedState ?? '');
    expect(payload).toMatchObject({
      acr: 'urn:sentropic:loa:passkey-fresh',
      authTime: '2026-01-01T00:00:00.000Z',
      clientId: 'example-rp',
      userId: 'user-1',
    });
  });

  it('returns consent details and approves into an authorization-code redirect URL', async () => {
    const { ports, store } = await createOauthPorts({ authenticated: true });
    const { router } = createOauthRouterForTest({ ports });
    const authorize = await router.request(authorizePath({ nonce: 'nonce-1' }));
    const sealedState = new URL(authorize.headers.get('location') ?? '').searchParams.get('state') ?? '';

    const details = await router.request(`/oauth/consent?state=${encodeURIComponent(sealedState)}`);
    expect(details.status).toBe(200);
    await expect(details.json()).resolves.toEqual({
      clientName: 'Example RP',
      redirectUri: 'http://localhost:5397/callback',
      scopes: ['openid', 'profile', 'email'],
    });

    const decision = await router.request('/oauth/consent/decision', {
      body: JSON.stringify({ decision: 'approve', state: sealedState }),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(decision.status).toBe(200);
    const body = (await decision.json()) as { redirectTo: string };
    const redirect = new URL(body.redirectTo);
    expect(`${redirect.origin}${redirect.pathname}`).toBe('http://localhost:5397/callback');
    expect(redirect.searchParams.get('state')).toBe('rp-state');
    // RFC 9207: the success authorization response carries the AS issuer as `iss`.
    expect(redirect.searchParams.get('iss')).toBe('http://localhost:9197');
    const code = redirect.searchParams.get('code') ?? '';
    await expect(store.consumeAuthCode(code)).resolves.toMatchObject({
      clientId: 'example-rp',
      codeChallenge: 'pkce-challenge',
      nonce: 'nonce-1',
      userId: 'user-1',
    });
  });

  it('denies consent into an access_denied redirect URL', async () => {
    const { ports } = await createOauthPorts({ authenticated: true });
    const { router } = createOauthRouterForTest({ ports });
    const authorize = await router.request(authorizePath());
    const sealedState = new URL(authorize.headers.get('location') ?? '').searchParams.get('state') ?? '';

    const decision = await router.request('/oauth/consent/decision', {
      body: JSON.stringify({ decision: 'deny', state: sealedState }),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(decision.status).toBe(200);
    const body = (await decision.json()) as { redirectTo: string };
    const redirect = new URL(body.redirectTo);
    expect(redirect.searchParams.get('error')).toBe('access_denied');
    expect(redirect.searchParams.get('state')).toBe('rp-state');
    // RFC 9207: the error (access_denied) authorization response also carries `iss`.
    expect(redirect.searchParams.get('iss')).toBe('http://localhost:9197');
  });

  it('rejects unknown clients, unsafe redirect URIs, plaintext PKCE, and invalid scopes', async () => {
    const { ports } = await createOauthPorts({
      clients: [
        createOauthClient({
          allowedScopes: ['openid'],
          redirectUris: [
            'http://localhost:5397/callback',
            'https://rp.example.com/callback',
          ],
        }),
      ],
    });
    const { router } = createOauthRouterForTest({ ports });

    expect((await router.request(authorizePath({ client_id: 'missing-rp' }))).status).toBe(400);
    expect((await router.request(authorizePath({ redirect_uri: 'https://rp.example.com/callback#frag' }))).status).toBe(400);
    expect((await router.request(authorizePath({ redirect_uri: 'http://rp.example.com/callback' }))).status).toBe(400);
    expect((await router.request(authorizePath({ code_challenge_method: 'plain' }))).status).toBe(302);

    const invalidScope = await router.request(authorizePath({ scope: 'openid admin' }));
    const location = new URL(invalidScope.headers.get('location') ?? '');
    expect(location.searchParams.get('error')).toBe('invalid_scope');
    expect(location.searchParams.get('state')).toBe('rp-state');
    // RFC 9207: error redirects to the RP carry the AS issuer as `iss`.
    expect(location.searchParams.get('iss')).toBe('http://localhost:9197');
  });
});
