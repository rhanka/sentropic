import { createHash, randomUUID } from 'node:crypto';
import { createMcpAuth } from '@sentropic/mcp-auth';
import { fromJwksPort } from '@sentropic/oauth-verify';
import { eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';

import { createIdpApp } from '../../../../apps/auth-idp/idp-app';
import { env } from '../../../src/config/env';
import { db } from '../../../src/db/client';
import { oauthClients, oauthConsents } from '../../../src/db/schema';
import { createJwksAdapter } from '../../../src/services/auth/jwks-adapter';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { accessClaims, ensureSigningKey } from '../../utils/oauth-consent-flow';

const BASE = 'https://idp.example.test';
const PATH = '/api/v1/auth/oauth';
const CALLBACK = 'https://assistant.example.test/callback';
const PAGES = 'https://pages.example.test/mcp';
const OTHER = 'https://other.example.test/mcp';
const READ = 'pages:artifacts:read';
const WRITE = 'pages:artifacts:write';

const original = {
  DISABLE_RATE_LIMIT: env.DISABLE_RATE_LIMIT,
  OAUTH_ASSISTANTS: env.OAUTH_ASSISTANTS,
  OAUTH_ASSISTANT_PRODUCTS_JSON: env.OAUTH_ASSISTANT_PRODUCTS_JSON,
  OAUTH_ISSUER_URL: env.OAUTH_ISSUER_URL,
  OAUTH_REFRESH_TOKEN_TTL_SEC: env.OAUTH_REFRESH_TOKEN_TTL_SEC,
};
let clientId: string | undefined;

afterEach(async () => {
  Object.assign(env, original);
  if (clientId) {
    await cmQuery('DELETE FROM ' + cmTable('cm_oauth_consents') + ' WHERE client_id = $1', [clientId]);
    await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId));
    clientId = undefined;
  }
  await cleanupAuthData();
});

it('stores tenantless consent, issues one resource audience, and renews only when open', async () => {
  Object.assign(env, {
    DISABLE_RATE_LIMIT: '',
    OAUTH_ASSISTANTS: undefined,
    OAUTH_ASSISTANT_PRODUCTS_JSON: JSON.stringify([{ name: 'Pages', resource: PAGES, scopes: [READ, WRITE] }]),
    OAUTH_ISSUER_URL: BASE,
    OAUTH_REFRESH_TOKEN_TTL_SEC: 12 * 86400,
  });
  const user = await createTestUser({ role: 'editor', withSession: true, withWorkspace: false });
  await cmQuery(
    'INSERT INTO ' + cmTable('cm_tenants') + ' (tenant_id, slug, status, created_at) ' +
    "VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING",
    [PLATFORM_TENANT_ID, new Date().toISOString()],
  );
  await ensureSigningKey('assistant-flow-test-key');
  const idp = createIdpApp();
  const discovery = await idp.request(BASE + '/.well-known/oauth-authorization-server');
  expect(await discovery.json()).toMatchObject({ registration_endpoint: BASE + PATH + '/register' });
  const registered = await idp.request(BASE + PATH + '/register', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Assistant ' + randomUUID(), redirect_uris: [CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'] }),
  });
  expect(registered.status).toBe(201);
  expect(registered.headers.has('ratelimit-policy')).toBe(false);
  clientId = ((await registered.json()) as { client_id: string }).client_id;
  const clientFilter = eq(oauthClients.clientId, clientId);
  expect(await db.select().from(oauthClients).where(clientFilter)).toEqual([]);

  const cookie = 'session=' + user.sessionToken;
  const verifier = 'assistant-consent-test-verifier-512bits-' + randomUUID();
  const authorization = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: CALLBACK, resource: PAGES,
    scope: READ + ' openid profile email immo:artifacts:read',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  const authorize = () => idp.request(BASE + PATH + '/authorize?' + authorization, { headers: { cookie } });
  const agreement = await authorize();
  expect(agreement.status).toBe(302);
  expect(agreement.headers.has('ratelimit-policy')).toBe(true);
  const consent = new URL(agreement.headers.get('location')!);
  expect(consent.origin + consent.pathname).toBe(BASE + '/auth/oauth/consent');
  const details = await idp.request(BASE + PATH + '/consent' + consent.search, { headers: { cookie } });
  expect(await details.json()).toMatchObject({
    scopes: [READ, 'offline_access'], offline: { familyLifetimeDays: 12, resource: PAGES },
    assistant: { productName: 'Pages', returnSite: 'assistant.example.test' },
  });
  expect(await db.select().from(oauthClients).where(clientFilter)).toEqual([]);

  const approved = await idp.request(BASE + PATH + '/consent/decision', {
    method: 'POST', headers: { cookie, origin: BASE },
    body: new URLSearchParams({ state: consent.searchParams.get('state')!, decision: 'approve' }),
  });
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
  expect(code).toBeTruthy();
  expect(await db.select().from(oauthClients).where(clientFilter)).toMatchObject([{
    tenantId: PLATFORM_TENANT_ID, requireTenant: false, requirePkce: true, requiredAcr: null, clientSecretHash: null,
    allowedScopes: [READ, WRITE, 'offline_access'], resourceIndicators: [PAGES],
    grantTypes: ['authorization_code', 'refresh_token'], tokenEndpointAuthMethod: 'none',
  }]);
  expect(await db.select().from(oauthConsents).where(eq(oauthConsents.clientId, clientId))).toMatchObject([{
    userId: user.id, tenantId: null, offlineGrantId: expect.any(String), approvedResources: [PAGES],
    scopes: [READ, 'offline_access'],
  }]);

  const postToken = (app: ReturnType<typeof createIdpApp>, form: Record<string, string>) =>
    app.request(BASE + PATH + '/token', { method: 'POST', body: new URLSearchParams(form) });
  const exchanged = await postToken(idp, {
    client_id: clientId, grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: CALLBACK,
  });
  expect(exchanged.status).toBe(200);
  const tokens = (await exchanged.json()) as { access_token: string; refresh_token: string; scope: string };
  expect(tokens.scope).toBe(READ + ' offline_access');
  expect(accessClaims(tokens.access_token)).toMatchObject({ aud: PAGES, scope: tokens.scope });

  const mcpFor = (resource: string) => createMcpAuth({
    resource, authorizationServers: [BASE], keySource: fromJwksPort(createJwksAdapter()),
  });
  const headers = { authorization: 'Bearer ' + tokens.access_token };
  await expect(mcpFor(PAGES).verify(new Request(PAGES, { headers }))).resolves.toMatchObject({ sub: user.id });
  const other = mcpFor(OTHER);
  const wrongAudience = await other.verify(new Request(OTHER, { headers })).catch(error => other.challenge(error));
  expect(wrongAudience).toBeInstanceOf(Response);
  expect((wrongAudience as Response).status).toBe(401);

  const refresh = { client_id: clientId, grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
  const renewed = await postToken(idp, refresh);
  expect(renewed.status).toBe(200);
  const rotated = ((await renewed.json()) as { refresh_token: string }).refresh_token;
  expect(rotated).not.toBe(tokens.refresh_token);
  expect(new URL((await authorize()).headers.get('location')!).pathname).toBe('/auth/oauth/consent');
  env.OAUTH_ASSISTANTS = 'closed';
  const closed = createIdpApp();
  expect((await postToken(closed, { ...refresh, refresh_token: rotated })).status).toBe(400);
});
