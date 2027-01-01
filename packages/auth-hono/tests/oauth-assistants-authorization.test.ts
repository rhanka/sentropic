import { describe, expect, it } from 'vitest';
import { createOAuthAssistants, validateRedirectUri } from '../src/index.js';
import { createOauthClient, oauthUser } from './__fixtures__/oauth-fixtures.js';
import {
  assistantFixture, CALLBACK, IMMO, IMMO_READ, ISSUER, PAGES, READ, responseLocation, WRITE,
} from './__fixtures__/assistant-fixtures.js';

describe('assistant approval', () => {
  it('asks again with a saved agreement, after sign-in, and returns no code for prompt=none', async () => {
    const fixture = await assistantFixture();
    const clientId = await fixture.registerId();
    const first = responseLocation(await fixture.authorize(clientId));
    expect(first.pathname).toBe('/consent');
    expect(fixture.store.clients.size).toBe(0);
    const approved = await fixture.decide(first.searchParams.get('state'));
    expect(responseLocation(approved).searchParams.get('code')).toBeTruthy();
    expect(await fixture.consentStore.getGrant(oauthUser.id, clientId)).toEqual({ scopes: [READ] });

    const logout = await fixture.router.request('/oauth/end_session?' + new URLSearchParams({
      client_id: clientId, post_logout_redirect_uri: CALLBACK,
    }), { headers: { 'sec-fetch-mode': 'cors' } });
    expect(logout.status).toBe(200);
    expect(logout.headers.has('location')).toBe(false);

    const second = responseLocation(await fixture.authorize(clientId));
    expect(second.pathname).toBe('/consent');
    expect(second.searchParams.has('code')).toBe(false);
    const silent = await fixture.authorize(clientId, { prompt: 'none' });
    expect(silent.status).toBe(302);
    expect(responseLocation(silent).href).toBe(CALLBACK +
      '?error=consent_required&iss=' + encodeURIComponent(ISSUER) + '&state=assistant-state');
    expect(fixture.store.authCodes.size).toBe(1);

    fixture.setSignedIn(false);
    const login = responseLocation(await fixture.authorize(clientId));
    expect(login.pathname).toBe('/login');
    const params = new URLSearchParams({ continue: login.searchParams.get('continue')! });
    expect((await fixture.router.request('/oauth/login-policy?' + params)).status).toBe(200);
    fixture.setSignedIn(true);
    const resumed = responseLocation(await fixture.router.request('/oauth/authorize?' + params));
    expect(resumed.pathname).toBe('/consent');
    expect(fixture.store.authCodes.size).toBe(1);
  });

  it.each([false, true])('retains the declared renewal choice after rotation (%s)', async (renewal) => {
    const fixture = await assistantFixture();
    const grants = renewal ? ['authorization_code', 'refresh_token'] : ['authorization_code'];
    const id = await fixture.registerId(renewal ? { grant_types: grants } : undefined);
    const consent = responseLocation(await fixture.authorize(id));
    expect((await fixture.decide(consent.searchParams.get('state'))).status).toBe(302);
    const rotated = createOAuthAssistants({
      mode: 'open', registrationSecret: () => 'rotated-assistant-signing-material',
      products: [{ name: 'Pages', resource: PAGES, scopes: [READ] }],
    });
    const stored = await rotated.findClient(fixture.store, id);
    expect(stored?.grantTypes).toEqual(grants);
    expect(await rotated.declaresRenewal(stored!)).toBe(renewal);
  });

  it('keeps consent bound to the exact identifier for same-name registrations', async () => {
    const fixture = await assistantFixture();
    const original = await fixture.registerId();
    const state = responseLocation(await fixture.authorize(original)).searchParams.get('state');
    expect((await fixture.decide(state)).status).toBe(302);
    const otherCallback = 'https://other.example/callback';
    const other = await fixture.registerId({ redirect_uris: [otherCallback] });
    expect(other).not.toBe(original);
    expect(await fixture.consentStore.getGrant(oauthUser.id, other)).toBeNull();
    expect(responseLocation(await fixture.authorize(other, { redirect_uri: otherCallback })).pathname).toBe('/consent');

    const secondProduct = await fixture.authorize(original, { resource: IMMO, scope: IMMO_READ });
    expect(secondProduct.status).toBe(302);
    expect(responseLocation(secondProduct).href).toBe(CALLBACK +
      '?error=invalid_scope&iss=' + encodeURIComponent(ISSUER) + '&state=assistant-state');
  });

  it.each([
    ['only OIDC scopes', 'openid profile email', [READ, WRITE]],
    ['product and OIDC scopes', 'openid profile email ' + READ, [READ]],
    ['every advertised scope', 'openid profile email ' + READ + ' ' + WRITE + ' ' + IMMO_READ, [READ, WRITE]],
  ])('shows only the selected product permissions for %s', async (_description, scope, expected) => {
    const fixture = await assistantFixture();
    const clientId = await fixture.registerId();
    const authorize = responseLocation(await fixture.authorize(clientId, { scope }));
    const details = await fixture.router.request('/oauth/consent?' + authorize.searchParams);
    expect(await details.json()).toMatchObject({ scopes: expected, assistant: { productName: 'Pages' } });
  });

  it('infers an unambiguous product and refuses missing or multiple resources at the verified callback', async () => {
    const fixture = await assistantFixture();
    const id = await fixture.registerId();
    const url = new URL(responseLocation(await fixture.authorize(id)).href);
    expect(url.pathname).toBe('/consent');
    for (const scope of [READ, READ + ' ' + IMMO_READ, 'openid']) {
      const query = new URLSearchParams({
        client_id: id, redirect_uri: CALLBACK, response_type: 'code',
        code_challenge: 'A'.repeat(43), code_challenge_method: 'S256', scope, state: 'target-state',
      });
      const inferred = await fixture.router.request('/oauth/authorize?' + query);
      expect(inferred.status).toBe(302);
      const targetError = CALLBACK + '?error=invalid_target&iss=' + encodeURIComponent(ISSUER) + '&state=target-state';
      if (scope !== READ) expect(responseLocation(inferred).href).toBe(targetError);
      query.append('resource', PAGES);
      query.append('resource', IMMO);
      const multiple = await fixture.router.request('/oauth/authorize?' + query);
      expect(multiple.status).toBe(302);
      expect(responseLocation(multiple).href).toBe(targetError);
    }
  });

  it('keeps refusal local and requires a consent decision from the sign-in origin', async () => {
    const fixture = await assistantFixture();
    const id = await fixture.registerId();
    const state = responseLocation(await fixture.authorize(id)).searchParams.get('state');
    const invalid = await fixture.decide(state, 'approve', 'https://other.example');
    expect(invalid.status).toBe(403);
    expect(invalid.headers.has('location')).toBe(false);
    const denied = responseLocation(await fixture.decide(state, 'deny'));
    expect(denied.origin).toBe(ISSUER);
    expect(denied.searchParams.get('refused')).toBe('1');
    expect(denied.searchParams.has('code')).toBe(false);
    expect(fixture.store.clients.size).toBe(0);
    expect(fixture.store.authCodes.size).toBe(0);
  });

  it('uses separate registration and continuation token formats and validates the identifier signature', async () => {
    const fixture = await assistantFixture();
    const id = await fixture.registerId();
    fixture.setSignedIn(false);
    const continuation = responseLocation(await fixture.authorize(id)).searchParams.get('continue')!;
    const signatureStart = id.lastIndexOf('.') + 1;
    const changed = id.slice(0, signatureStart) + (id[signatureStart] === 'A' ? 'B' : 'A') + id.slice(signatureStart + 1);
    for (const candidate of [changed, continuation, 'dcr.' + continuation]) {
      const invalid = await fixture.authorize(candidate);
      expect(invalid.status).toBe(400);
      expect(invalid.headers.has('location')).toBe(false);
    }
    expect(await fixture.stateCodec.unseal(id)).toBeNull();
    const reverse = await fixture.router.request('/oauth/authorize?continue=' + encodeURIComponent(id));
    expect(reverse.status).toBe(400);
    expect(reverse.headers.has('location')).toBe(false);
  });

  it('permits loopback ports and the canonical callback path only for registered assistants', async () => {
    const fixture = await assistantFixture();
    const first = 'HTTP://127.0.0.1:48123/app/' + 'A'.repeat(22);
    const second = 'http://127.0.0.1:48124/app/' + 'B'.repeat(22);
    const id = await fixture.registerId({ redirect_uris: [first, 'http://localhost:48123/callback'] });
    const consent = responseLocation(await fixture.authorize(id, { redirect_uri: second }));
    expect((await fixture.decide(consent.searchParams.get('state'))).status).toBe(302);
    expect(fixture.store.clients.get(id)?.redirectUris).toContain('http://127.0.0.1/app/{callback-id}');
    const local = await fixture.authorize(id, { redirect_uri: 'HTTP://LOCALHOST:48124/callback' });
    expect(responseLocation(local).pathname).toBe('/consent');
    const changedPath = await fixture.authorize(id, { redirect_uri: 'http://localhost:48124/other' });
    expect(changedPath.status).toBe(400);
    expect(changedPath.headers.has('location')).toBe(false);
    const typed = createOauthClient({ redirectUris: ['http://localhost:48123/callback'] });
    expect(validateRedirectUri(typed, 'http://localhost:48124/callback')).toBeTruthy();
  });
});

describe('assistant authorization validation', () => {
  it.each([
    [{ response_type: 'token' }, 'unsupported_response_type'],
    [{ code_challenge: '' }, 'invalid_request'],
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ redirect_uri: 'https://unregistered.example/callback', prompt: 'none',
      resource: 'https://unconfigured.example/mcp' }, 'invalid_request'],
  ])('keeps the error response local for %j', async (overrides, error) => {
    const fixture = await assistantFixture();
    const clientId = await fixture.registerId();
    const invalid = await fixture.authorize(clientId, overrides);
    expect(invalid.status).toBe(400);
    expect(invalid.headers.has('location')).toBe(false);
    expect(await invalid.json()).toMatchObject({ error });
    expect(fixture.store.authCodes.size).toBe(0);
  });
});
