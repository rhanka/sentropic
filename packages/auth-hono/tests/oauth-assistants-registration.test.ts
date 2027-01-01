import { describe, expect, it } from 'vitest';
import { createWellKnownRouter } from '../src/index.js';
import { assistantFixture, CALLBACK, ISSUER, responseLocation } from './__fixtures__/assistant-fixtures.js';

describe('assistant registration', () => {
  it('publishes registration in both discovery documents for an open product list', async () => {
    const { assistants, ports } = await assistantFixture();
    const discovery = createWellKnownRouter({ assistants, issuer: ISSUER, ports, oauthPathPrefix: '/oauth' });
    for (const path of ['/openid-configuration', '/oauth-authorization-server']) {
      const response = await discovery.request(path);
      const manifest = await response.json();
      expect(manifest.registration_endpoint).toBe(ISSUER + '/oauth/register');
      expect(manifest.client_id_metadata_document_supported).toBeUndefined();
    }
    const closed = await assistantFixture('closed');
    expect((await closed.register()).status).toBe(404);
    const closedMetadata = createWellKnownRouter({ assistants: closed.assistants, issuer: ISSUER, ports });
    const response = await closedMetadata.request('/oauth-authorization-server');
    expect(await response.json()).not.toHaveProperty('registration_endpoint');
  });

  it('returns deterministic public client metadata and keeps the database empty', async () => {
    const { register, registerId, store } = await assistantFixture();
    const response = await register({
      client_name: ' Cl\u202eaude\u200b ',
      redirect_uris: [CALLBACK, 'native://callback', 'http://[::1]:48123/callback'],
      grant_types: ['refresh_token', 'client_credentials'],
      scope: 'openid',
      logo_uri: 'https://assistant.example/logo',
      token_endpoint_auth_method: 'client_secret_basic',
    });
    expect(response.status).toBe(201);
    const payload = await response.json();
    expect(payload).toEqual({
      client_id: expect.stringMatching(/^dcr\./), client_name: 'Claude', redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(await registerId({ grant_types: ['refresh_token'] })).toBe(payload.client_id);
    expect(await registerId({ redirect_uris: ['https://other.example/callback'] })).not.toBe(payload.client_id);
    expect(store.clients.size).toBe(0);
  });

  it.each([
    'http://remote.example/callback',
    'http://[::1]:48123/callback',
    'https://127.0.0.1/callback',
    'https://assistant.example/callback#',
    'https://assistant.example/*',
    'https://assistant.example/{callback-id}',
  ])('rejects an unsupported callback %s without a redirect', async (redirect) => {
    const { register } = await assistantFixture();
    const response = await register({ redirect_uris: [redirect] });
    expect(response.status).toBe(400);
    expect(response.headers.has('location')).toBe(false);
    expect(await response.json()).toMatchObject({ error: 'invalid_redirect_uri' });
  });

  it('keeps registrations usable with a long fallback name', async () => {
    const fixture = await assistantFixture();
    const callback = 'https://' + 'a'.repeat(62) + '.example/callback';
    const id = await fixture.registerId({ client_name: '', redirect_uris: [callback] });
    const authorized = await fixture.authorize(id, { redirect_uri: callback });
    expect(responseLocation(authorized).pathname).toBe('/consent');
  });

  it('limits body bytes, callback count and identifier length', async () => {
    const { register } = await assistantFixture();
    expect((await register({ extra: 'a'.repeat(8192) })).status).toBe(413);
    expect((await register({ redirect_uris: Array(11).fill(CALLBACK) })).status).toBe(400);
    const long = await register({ redirect_uris: [CALLBACK + 'a'.repeat(1500)] });
    expect(long.status).toBe(400);
    expect(await long.json()).toMatchObject({ error: 'invalid_client_metadata' });
  });

  it('limits 1,000 registration requests independently of sign-in', async () => {
    const fixture = await assistantFixture();
    const registered = await fixture.registerId();
    const attempts = await Promise.all(Array.from({ length: 999 }, () => fixture.register()));
    expect(attempts.filter(response => response.status === 201)).toHaveLength(299);
    const limited = attempts.filter(response => response.status === 429);
    expect(limited).toHaveLength(700);
    expect(limited.every(response => response.headers.get('Retry-After') === '60')).toBe(true);
    expect(fixture.store.clients.size).toBe(0);
    expect(responseLocation(await fixture.authorize(registered)).pathname).toBe('/consent');
    fixture.nextMinute();
    expect((await fixture.register()).status).toBe(201);
  });
});
