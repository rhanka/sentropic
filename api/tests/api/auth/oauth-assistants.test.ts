import { createHash, randomUUID } from 'node:crypto';
import { hasOfflineCoverage } from '@sentropic/auth-hono';
import { createMcpAuth } from '@sentropic/mcp-auth';
import { fromJwksPort } from '@sentropic/oauth-verify';
import { and, eq } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';

import { createIdpApp } from '../../../../apps/auth-idp/idp-app';
import { env } from '../../../src/config/env';
import { db } from '../../../src/db/client';
import { authorizationCodes, oauthClients, oauthConsents, oauthRefreshTokens } from '../../../src/db/schema';
import { createConsentStoreAdapter, createOAuthConnectionsStore } from '../../../src/services/auth/consent-store-adapter';
import { createJwksAdapter } from '../../../src/services/auth/jwks-adapter';
import { runCmIdentityWrite } from '../../../src/services/identity/cm-transaction';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { accessClaims, ensureSigningKey } from '../../utils/oauth-consent-flow';

const BASE = 'https://idp.example.test';
const PATH = '/api/v1/auth/oauth';
const connectionRequest = (idp: ReturnType<typeof createIdpApp>, cookie?: string,
  key?: Record<string, unknown>, origin = BASE) => idp.request(BASE + PATH + '/connections' + (key ? '/cut' : ''), {
  method: 'POST', headers: { origin, ...(cookie ? { cookie } : {}), ...(key ? { 'content-type': 'application/json' } : {}) },
  body: key ? JSON.stringify(key) : undefined,
});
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
    OAUTH_REFRESH_TOKEN_TTL_SEC: 12 * 86400 + 3600,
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
    scopes: expect.arrayContaining([READ, 'offline_access']),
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

  const second = await createTestUser({ role: 'editor', withSession: true, withWorkspace: false });
  const secondCookie = 'session=' + second.sessionToken;
  const secondAgreement = await idp.request(BASE + PATH + '/authorize?' + authorization, {
    headers: { cookie: secondCookie },
  });
  const secondState = new URL(secondAgreement.headers.get('location')!).searchParams.get('state')!;
  const secondApproval = await idp.request(BASE + PATH + '/consent/decision', {
    method: 'POST', headers: { cookie: secondCookie, origin: BASE },
    body: new URLSearchParams({ state: secondState, decision: 'approve' }),
  });
  const secondExchange = await postToken(idp, {
    client_id: clientId, grant_type: 'authorization_code',
    code: new URL(secondApproval.headers.get('location')!).searchParams.get('code')!,
    code_verifier: verifier, redirect_uri: CALLBACK,
  });
  expect(secondExchange.status).toBe(200);
  const secondRefresh = (await secondExchange.json()).refresh_token;
  const list = await connectionRequest(idp, cookie);
  expect(list.status).toBe(200);
  expect(list.headers.get('cache-control')).toBe('no-store');
  const result = await list.json();
  expect(result).toMatchObject({ connections: [{ name: expect.stringMatching(/^Assistant /),
    returnUris: [CALLBACK], product: 'Pages', scopes: [READ, 'offline_access'], agreedAt: expect.any(String),
  }], accessTokenTtlSeconds: env.OAUTH_ACCESS_TOKEN_TTL_SEC });
  expect(result.connections).toHaveLength(1);
  const { client, resource } = result.connections[0];
  const key = { client, resource };
  expect((await connectionRequest(idp)).status).toBe(401);
  expect((await connectionRequest(idp, undefined, key)).status).toBe(401);
  expect((await connectionRequest(idp, cookie, undefined, OTHER)).status).toBe(403);
  expect((await connectionRequest(idp, cookie, key, OTHER)).status).toBe(403);
  expect((await connectionRequest(idp, cookie, { ...key, userId: second.id })).status).toBe(400);
  expect((await connectionRequest(idp, cookie, { client, resource: OTHER })).status).toBe(204);
  expect((await (await connectionRequest(idp, cookie)).json()).connections).toHaveLength(1);
  const cuts = await Promise.all([connectionRequest(idp, cookie, key), connectionRequest(idp, cookie, key)]);
  expect(cuts.map(cut => cut.status)).toEqual([204, 204]);
  expect((await (await connectionRequest(idp, cookie)).json()).connections).toEqual([]);
  expect((await postToken(idp, { ...refresh, refresh_token: rotated })).status).toBe(400);
  expect((await postToken(idp, { ...refresh, refresh_token: secondRefresh })).status).toBe(200);
  expect(new URL((await authorize()).headers.get('location')!).pathname).toBe('/auth/oauth/consent');
  expect(await db.select().from(oauthClients).where(clientFilter)).toHaveLength(1);
});

it('cuts a typed assistant for one product and clears only that product’s pending codes', async () => {
  env.OAUTH_ISSUER_URL = BASE;
  const user = await createTestUser({ role: 'editor', withSession: true, withWorkspace: false });
  const cookie = 'session=' + user.sessionToken;
  await cmQuery(
    'INSERT INTO ' + cmTable('cm_tenants') + ' (tenant_id, slug, status, created_at) ' +
    "VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING",
    [PLATFORM_TENANT_ID, new Date().toISOString()],
  );
  clientId = 'typed-' + randomUUID();
  await db.insert(oauthClients).values({
    id: clientId, clientId, name: 'Typed assistant', redirectUris: [CALLBACK], allowedScopes: [READ, 'offline_access'],
    grantTypes: ['authorization_code', 'refresh_token'], resourceIndicators: [PAGES, OTHER], requireTenant: false, tokenEndpointAuthMethod: 'none',
  });
  await ensureSigningKey('typed-assistant-flow-test-key');
  const idp = createIdpApp();
  const verifier = 'typed-assistant-consent-test-verifier-' + randomUUID();
  const authorize = (resource: string) => idp.request(BASE + PATH + '/authorize?' + new URLSearchParams({
    client_id: clientId!, response_type: 'code', redirect_uri: CALLBACK, resource, scope: resource === OTHER ? READ + ' offline_access' : READ,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }), { headers: { cookie } });
  async function approve(resource: string) {
    const response = await authorize(resource);
    const consent = new URL(response.headers.get('location')!);
    expect(consent.pathname).toBe('/auth/oauth/consent');
    const decision = await idp.request(BASE + PATH + '/consent/decision', {
      method: 'POST', headers: { cookie, origin: BASE },
      body: new URLSearchParams({ decision: 'approve', state: consent.searchParams.get('state')! }),
    });
    return new URL(decision.headers.get('location')!).searchParams.get('code')!;
  }
  const pagesCode = await approve(PAGES);
  const otherCode = await approve(OTHER);
  const { connections } = await (await connectionRequest(idp, cookie)).json();
  expect(connections).toHaveLength(2);
  expect(connections).toContainEqual(expect.objectContaining({ name: 'Typed assistant', resource: PAGES }));
  expect((await connectionRequest(idp, cookie, { client: clientId, resource: PAGES })).status).toBe(204);
  const exchange = (code: string) => idp.request(BASE + PATH + '/token', {
    method: 'POST', body: new URLSearchParams({
      client_id: clientId!, code, redirect_uri: CALLBACK, grant_type: 'authorization_code', code_verifier: verifier,
    }),
  });
  expect((await exchange(pagesCode)).status).toBe(400);
  const otherExchange = await exchange(otherCode);
  expect(otherExchange.status).toBe(200);
  const { refresh_token } = await otherExchange.json();
  expect(refresh_token).toEqual(expect.any(String));
  const cutAgain = await approve(PAGES);
  expect((await connectionRequest(idp, cookie, { client: clientId, resource: PAGES })).status).toBe(204);
  expect((await exchange(cutAgain)).status).toBe(400);
  const renewal = await idp.request(BASE + PATH + '/token', {
    method: 'POST', body: new URLSearchParams({ client_id: clientId!, grant_type: 'refresh_token', refresh_token }),
  });
  expect(renewal.status).toBe(200);
  expect(new URL((await authorize(PAGES)).headers.get('location')!).pathname).toBe('/auth/oauth/consent');
  expect(new URL((await authorize(OTHER)).headers.get('location')!).href).toContain(CALLBACK);
});

async function createAdapterClient() {
  await cmQuery(
    'INSERT INTO ' + cmTable('cm_tenants') + ' (tenant_id, slug, status, created_at) ' +
    "VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING",
    [PLATFORM_TENANT_ID, new Date().toISOString()],
  );
  const id = clientId = 'typed-adapter-' + randomUUID();
  await db.insert(oauthClients).values({
    id, clientId: id, tenantId: PLATFORM_TENANT_ID, name: 'Typed assistant', redirectUris: [CALLBACK],
    allowedScopes: [READ, WRITE, 'offline_access'], grantTypes: ['authorization_code', 'refresh_token'],
    resourceIndicators: [PAGES, OTHER], requireTenant: false, tokenEndpointAuthMethod: 'none',
  });
  return id;
}

it('lists legacy resources and withdraws the agreement for the selected owner', async () => {
  const id = await createAdapterClient();
  const owner = await createTestUser({ role: 'editor', withWorkspace: false });
  const other = await createTestUser({ role: 'editor', withWorkspace: false });
  const renewalResource = 'https://legacy.example.test/mcp';
  const expiresAt = new Date(Date.now() + 600_000);
  await runCmIdentityWrite(async transaction => {
    const consent = createConsentStoreAdapter({ transaction });
    await consent.saveGrant(owner.id, id, [READ, 'offline_access'], undefined, { issuer: BASE, resource: OTHER });
    await consent.saveGrant(other.id, id, [READ, 'offline_access'], undefined, { issuer: BASE, resource: OTHER });
  });
  await db.insert(authorizationCodes).values([owner.id, other.id].map(userId => ({
    code: randomUUID(), userId, clientId: id, payload: { resource: PAGES }, redirectUri: CALLBACK,
    scope: READ, codeChallenge: 'A'.repeat(43), codeChallengeMethod: 'S256', expiresAt,
  })));
  const grants = await db.select().from(oauthConsents).where(eq(oauthConsents.clientId, id));
  await db.insert(oauthRefreshTokens).values(grants.map(grant => {
    const familyId = randomUUID();
    return { id: familyId, familyId, tokenHash: randomUUID(), userId: grant.userId, clientId: id,
      scope: READ + ' offline_access', issuer: BASE, audience: renewalResource, resource: renewalResource, acr: 'urn:mfa',
      amr: ['pwd'], authTime: new Date(), offlineGrantId: grant.offlineGrantId!, expiresAt, familyExpiresAt: expiresAt };
  }));
  await runCmIdentityWrite(async transaction => {
    const connections = createOAuthConnectionsStore(transaction);
    expect((await connections.list(owner.id)).map(item => item.resource).sort()).toEqual([OTHER, PAGES, renewalResource].sort());
    await connections.cut(owner.id, { client: id, resource: OTHER });
    expect(await connections.list(owner.id)).toEqual([]);
  });
  expect(await db.select().from(authorizationCodes).where(eq(authorizationCodes.clientId, id)))
    .toMatchObject([{ userId: other.id }]);
  const renewals = await db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, id));
  expect(renewals).toEqual(expect.arrayContaining([
    expect.objectContaining({ userId: owner.id, revokedReason: 'consent_revoked' }),
    expect.objectContaining({ userId: other.id, revokedAt: null }),
  ]));
});

it('reads product and plain approvals together and skips malformed agreement entries', async () => {
  const id = await createAdapterClient();
  const user = await createTestUser({ role: 'editor', withWorkspace: false });
  const offline = { issuer: BASE, resource: OTHER };
  await runCmIdentityWrite(async transaction => {
    const consent = createConsentStoreAdapter({ transaction });
    await consent.saveGrant(user.id, id, [READ], undefined, undefined, { resource: PAGES, redirectUri: CALLBACK });
    await consent.saveGrant(user.id, id, [WRITE, 'offline_access'], undefined, offline);
  });
  const verify = () => runCmIdentityWrite(async transaction => {
    const consent = createConsentStoreAdapter({ transaction });
    const scope = WRITE + ' offline_access';
    expect(await consent.getGrant(user.id, id, undefined, PAGES)).toMatchObject({ scopes: [READ] });
    expect(hasOfflineCoverage(await consent.getGrant(user.id, id, undefined, OTHER), { ...offline, scope })).toBe(true);
    expect(hasOfflineCoverage(await consent.getGrant(user.id, id), { ...offline, scope })).toBe(true);
  });
  await verify();
  const filter = and(eq(oauthConsents.clientId, id), eq(oauthConsents.userId, user.id));
  const [row] = await db.select().from(oauthConsents).where(filter);
  await db.update(oauthConsents).set({ scopes: [...row.scopes, 'agreement {', 'agreement null',
    'agreement ' + JSON.stringify({ resource: PAGES, agreedAt: new Date().toISOString() }),
    'agreement ' + JSON.stringify({ resource: PAGES, agreedAt: 'invalid date', returnUris: [], scopes: [] }),
  ] }).where(filter);
  await verify();
  await runCmIdentityWrite(async transaction => {
    const connections = createOAuthConnectionsStore(transaction);
    expect(await connections.list(user.id)).toMatchObject([{ resource: PAGES, scopes: [READ] }]);
    await connections.cut(user.id, { client: id, resource: PAGES });
    expect(await connections.list(user.id)).toEqual([]);
  });
});
