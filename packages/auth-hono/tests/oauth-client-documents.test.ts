import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';

import type { AuthHonoConsentGrant, OAuthRefreshRecord } from '../src/index.js';
import { createWellKnownRouter } from '../src/index.js';
import { createOauthClient, createOauthPorts, createOauthRouterForTest, oauthNow } from './__fixtures__/oauth-fixtures.js';
import { createPkceChallenge, oauthVerifier } from './__fixtures__/oauth-flow-fixtures.js';

// A provisioned public client row as the allowlist pilot writes it: client id
// is the document URL, name is the local label; handlers read only this row.
const CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const RESOURCE = 'https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages';
const ISSUER = 'http://localhost:9197';
const SCOPE = 'pages:artifacts:read pages:artifacts:write offline_access';
const challenge = createPkceChallenge(oauthVerifier);

const createFixture = async () => {
  const client = createOauthClient({
    allowedScopes: ['pages:artifacts:read', 'pages:artifacts:write', 'offline_access'],
    clientId: CLIENT_ID, clientMetadataCheckedAt: oauthNow, clientMetadataDocumentDigest: 'digest-1',
    clientMetadataDocumentUrl: CLIENT_ID, clientSecretHash: null,
    grantTypes: ['authorization_code', 'refresh_token'],
    name: 'ChatGPT', redirectUris: [REDIRECT], requireTenant: false,
    resourceIndicators: [RESOURCE], tokenEndpointAuthMethod: 'none',
  });
  const { ports, store } = await createOauthPorts({ authenticated: true, clients: [client] });
  const rows = new Map<string, OAuthRefreshRecord>();
  ports.oauthRefresh = {
    consume: async (id, childId, at) => {
      const row = rows.get(id)!;
      if (row.consumedAt || row.revokedAt) return false;
      row.consumedAt = at;
      row.replacedById = childId;
      return true;
    },
    findAnchor: async (id) => rows.get(id) ?? null,
    findByHash: async (hash) => [...rows.values()].find((row) => row.tokenHash === hash) ?? null,
    revokeFamily: async (id, reason, at) => {
      for (const row of rows.values()) if (row.familyId === id) {
        row.revokedAt ??= at;
        row.revokedReason ??= reason;
      }
      for (const { meta } of store.tokens.values()) if (meta.refreshFamilyId === id) await store.revokeToken(meta.jti);
    },
    save: async (row) => { rows.set(row.id, { ...row }); },
    transaction: async (_lock, work) => work(ports),
  };
  let grant: AuthHonoConsentGrant | null = null;
  ports.consentStore = {
    getGrant: async () => grant,
    saveGrant: async (_userId, _clientId, scopes, _tenantId, offline) => {
      grant = {
        approvedResources: offline?.resource ? [offline.resource] : [],
        offlineConsentedAt: oauthNow,
        offlineGrantId: 'grant-1',
        offlineIssuer: offline?.issuer ?? ISSUER,
        offlineScopes: [...scopes],
        scopes: [...scopes],
      };
    },
  };
  const { router } = createOauthRouterForTest({ ports });
  return { client, ports, router, rows, store };
};

type Fixture = Awaited<ReturnType<typeof createFixture>>;

const authorize = (router: Fixture['router'], overrides: Record<string, string> = {}): Promise<Response> => {
  const params = new URLSearchParams({
    client_id: CLIENT_ID, code_challenge: challenge, code_challenge_method: 'S256',
    redirect_uri: REDIRECT, resource: RESOURCE, response_type: 'code',
    scope: SCOPE, state: 'state-1', ...overrides,
  });
  return router.request(`/oauth/authorize?${params.toString()}`);
};

const issueCode = async (fixture: Fixture, scope: string = SCOPE): Promise<string> => {
  const response = await authorize(fixture.router, { scope });
  expect(response.status).toBe(302);
  const state = new URL(response.headers.get('location') ?? '').searchParams.get('state') ?? '';
  expect(state).toBeTruthy();
  const approved = await fixture.router.request('/oauth/consent/decision', {
    body: JSON.stringify({ decision: 'approve', state }),
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    method: 'POST',
  });
  expect(approved.status).toBe(200);
  const { redirectTo } = (await approved.json()) as { redirectTo: string };
  const back = new URL(redirectTo);
  expect(back.searchParams.get('iss')).toBe(ISSUER);
  expect(back.searchParams.get('state')).toBe('state-1');
  return back.searchParams.get('code') ?? '';
};

const tokenForm = (router: Fixture['router'], input: Record<string, string>): Promise<Response> =>
  router.request('/oauth/token', {
    body: new URLSearchParams(input).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    method: 'POST',
  });

describe('public client from a metadata document (integration)', () => {
  it('runs discovery, authorize, consent, code exchange and refresh on the local row', async () => {
    const fixture = await createFixture();
    const discoveryResponse = await createWellKnownRouter({
      clientIdMetadataDocumentSupported: true,
      issuer: ISSUER,
      ports: fixture.ports,
    }).request('/openid-configuration');
    const discovered = (await discoveryResponse.json()) as Record<string, unknown>;
    expect(discovered.client_id_metadata_document_supported).toBe(true);

    const consentResponse = await authorize(fixture.router);
    const state = new URL(consentResponse.headers.get('location') ?? '').searchParams.get('state') ?? '';
    const detailsResponse = await fixture.router.request(`/oauth/consent?state=${encodeURIComponent(state)}`);
    const details = (await detailsResponse.json()) as { clientName: string; redirectUri: string };
    expect(details.clientName).toBe('ChatGPT');
    expect(details.redirectUri).toBe(REDIRECT);

    const code = await issueCode(fixture);
    expect(code).toBeTruthy();
    const exchanged = await tokenForm(fixture.router, {
      client_id: CLIENT_ID,
      code,
      code_verifier: oauthVerifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string };
    expect(typeof tokens.refresh_token).toBe('string');
    expect(decodeJwt(tokens.access_token)).toMatchObject({ aud: RESOURCE, client_id: CLIENT_ID });
    expect(decodeJwt(tokens.access_token).scope).toContain('pages:artifacts:read');

    const renewed = await tokenForm(fixture.router, {
      client_id: CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      resource: RESOURCE,
    });
    expect(renewed.status).toBe(200);
    const renewedTokens = (await renewed.json()) as { access_token: string; refresh_token: string };
    expect(renewedTokens.refresh_token).toBeTruthy();
    expect(renewedTokens.refresh_token).not.toBe(tokens.refresh_token);
    expect(decodeJwt(renewedTokens.access_token)).toMatchObject({ aud: RESOURCE });
  });

  it('refuses other resources, scopes and callbacks at authorize, with iss on redirects', async () => {
    const fixture = await createFixture();
    const wrongResource = new URL((await authorize(fixture.router, {
      resource: 'https://other.example/mcp',
    })).headers.get('location') ?? '');
    expect(wrongResource.searchParams.get('error')).toBe('invalid_target');
    expect(wrongResource.searchParams.get('iss')).toBe(ISSUER);
    expect(`${wrongResource.origin}${wrongResource.pathname}`).toBe(REDIRECT);

    const wrongScope = new URL((await authorize(fixture.router, {
      scope: 'openid',
    })).headers.get('location') ?? '');
    expect(wrongScope.searchParams.get('error')).toBe('invalid_scope');
    expect(wrongScope.searchParams.get('iss')).toBe(ISSUER);

    const wrongCallback = await authorize(fixture.router, {
      redirect_uri: 'https://chatgpt.com/other-callback',
    });
    expect(wrongCallback.status).toBe(400);
    expect(await wrongCallback.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('refuses a token exchange whose redirect differs from the authorization request', async () => {
    const fixture = await createFixture();
    const code = await issueCode(fixture);
    const exchanged = await tokenForm(fixture.router, {
      client_id: CLIENT_ID,
      code,
      code_verifier: oauthVerifier,
      grant_type: 'authorization_code',
      redirect_uri: 'https://chatgpt.com/other-callback',
      resource: RESOURCE,
    });
    expect(exchanged.status).toBe(400);
  });

  it('stops renewal and new authorizations once the row is narrowed off', async () => {
    const fixture = await createFixture();
    const code = await issueCode(fixture);
    const exchanged = await tokenForm(fixture.router, {
      client_id: CLIENT_ID,
      code,
      code_verifier: oauthVerifier,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      resource: RESOURCE,
    });
    expect(exchanged.status).toBe(200);
    const { refresh_token: refreshToken } = (await exchanged.json()) as { refresh_token: string };

    // The switch-off values the provisioning entry writes for a withdrawn row.
    fixture.client.allowedScopes = ['disabled'];
    fixture.client.grantTypes = ['authorization_code'];
    fixture.client.redirectUris = ['https://preprod.pages.sent-tech.ca/mcp-disabled'];
    fixture.client.resourceIndicators = [];

    const renewed = await tokenForm(fixture.router, {
      client_id: CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      resource: RESOURCE,
    });
    expect(renewed.status).toBe(400);
    const fresh = await authorize(fixture.router);
    expect(fresh.status).toBe(400);
    expect(await fresh.json()).toMatchObject({ error: 'invalid_request' });
  });

  it('refuses an in-flight consent after the client is narrowed off', async () => {
    const fixture = await createFixture();
    const response = await authorize(fixture.router, {
      scope: 'pages:artifacts:read pages:artifacts:write',
    });
    expect(response.status).toBe(302);
    const state = new URL(response.headers.get('location') ?? '').searchParams.get('state') ?? '';
    fixture.client.allowedScopes = ['disabled'];
    fixture.client.redirectUris = ['https://preprod.pages.sent-tech.ca/mcp-disabled'];
    fixture.client.resourceIndicators = [];
    const approved = await fixture.router.request('/oauth/consent/decision', {
      body: JSON.stringify({ decision: 'approve', state }),
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      method: 'POST',
    });
    expect(approved.status).toBe(400);
    expect(await approved.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('refuses a code exchange after its redirect URI is revoked (plain and offline)', async () => {
    const plain = await createFixture();
    const plainCode = await issueCode(plain, 'pages:artifacts:read pages:artifacts:write');
    plain.client.redirectUris = ['https://preprod.pages.sent-tech.ca/mcp-disabled'];
    const plainExchange = await tokenForm(plain.router, {
      client_id: CLIENT_ID, code: plainCode, code_verifier: oauthVerifier,
      grant_type: 'authorization_code', redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(plainExchange.status).toBe(400);
    expect(await plainExchange.json()).toMatchObject({ error: 'invalid_grant' });

    const offline = await createFixture();
    const offlineCode = await issueCode(offline);
    offline.client.redirectUris = ['https://preprod.pages.sent-tech.ca/mcp-disabled'];
    const offlineExchange = await tokenForm(offline.router, {
      client_id: CLIENT_ID, code: offlineCode, code_verifier: oauthVerifier,
      grant_type: 'authorization_code', redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(offlineExchange.status).toBe(400);
    expect(await offlineExchange.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('leaves a static row (no document URL) byte-identical to legacy: a plain code still exchanges after narrowing', async () => {
    const fixture = await createFixture();
    const code = await issueCode(fixture, 'pages:artifacts:read pages:artifacts:write');
    fixture.client.clientMetadataDocumentUrl = null;
    fixture.client.clientMetadataDocumentDigest = null;
    fixture.client.clientMetadataCheckedAt = null;
    fixture.client.allowedScopes = ['disabled'];
    fixture.client.redirectUris = ['https://preprod.pages.sent-tech.ca/mcp-disabled'];
    fixture.client.resourceIndicators = [];
    const exchanged = await tokenForm(fixture.router, {
      client_id: CLIENT_ID, code, code_verifier: oauthVerifier,
      grant_type: 'authorization_code', redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(exchanged.status).toBe(200);
  });

  it('keeps a provisioned client usable without a recent document check', async () => {
    const fixture = await createFixture();
    const code = await issueCode(fixture, 'pages:artifacts:read pages:artifacts:write');
    fixture.client.clientMetadataCheckedAt = new Date(oauthNow.getTime() - 8 * 24 * 60 * 60 * 1000);
    const staleAuthorize = await authorize(fixture.router);
    const staleLocation = new URL(staleAuthorize.headers.get('location') ?? '');
    expect(staleAuthorize.status).toBe(302);
    expect(staleLocation.pathname).toBe('/auth/oauth/consent');
    expect(staleLocation.searchParams.has('state')).toBe(true);
    const exchanged = await tokenForm(fixture.router, {
      client_id: CLIENT_ID, code, code_verifier: oauthVerifier,
      grant_type: 'authorization_code', redirect_uri: REDIRECT, resource: RESOURCE,
    });
    expect(exchanged.status).toBe(200);
    expect(await exchanged.json()).toMatchObject({ scope: 'pages:artifacts:read pages:artifacts:write' });
  });
});
