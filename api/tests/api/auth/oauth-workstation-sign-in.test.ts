/** A workstation sign-in on the routes of the standalone service, with the row written by its start. */
import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { createIdpApp } from '../../../../apps/auth-idp/idp-app';
import { db } from '../../../src/db/client';
import {
  authorizationCodes, oauthClients, oauthConsents, oauthRefreshTokens, oauthTokens, revokedTokens,
} from '../../../src/db/schema';
import { startWorkstationClients } from '../../../src/services/auth/oauth-workstation-clients';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { accessClaims, ensureSigningKey } from '../../utils/oauth-consent-flow';

const app = createIdpApp();
const base = 'http://localhost:9197/api/v1/auth/oauth/';
const clientId = 'remote-workstation-flow';
const resource = 'https://remote.example.test/enrolment/v1';
const callback = (port: number) => `http://127.0.0.1:${port}/callback`;
const verifier = randomBytes(32).toString('base64url');
const start = (...clients: object[]) => startWorkstationClients(JSON.stringify(clients));
let cookie = '';
let userId = '';

const authorize = (change: Record<string, string> = {}, signedIn = true) => app.request(base + 'authorize?' + new URLSearchParams({
  client_id: clientId, response_type: 'code', redirect_uri: callback(41001), scope: 'openid', resource, state: 'flow-state',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...change,
}), signedIn ? { headers: { cookie } } : {});
const codeFor = async (port: number) => {
  const answer = await authorize({ redirect_uri: callback(port) });
  expect(answer.status).toBe(302);
  let location = new URL(answer.headers.get('location')!);
  if (!location.searchParams.has('code')) {
    const approval = await app.request(base + 'consent/decision', { method: 'POST', headers: { cookie },
      body: new URLSearchParams({ decision: 'approve', state: location.searchParams.get('state')! }) });
    expect(approval.status).toBe(302);
    location = new URL(approval.headers.get('location')!);
  }
  expect(location.origin + location.pathname).toBe(callback(port));
  return location.searchParams.get('code')!;
};
const exchange = (port: number, code: string, proof: Record<string, string> = { code_verifier: verifier }) =>
  app.request(base + 'token', { method: 'POST', body: new URLSearchParams({
    grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: callback(port), resource, ...proof,
  }) });

beforeEach(async () => {
  await start({ clientId, resource });
  const user = await createTestUser({ withSession: true, withWorkspace: false, role: 'editor' });
  userId = user.id;
  cookie = `session=${user.sessionToken}`;
  await cmQuery(`INSERT INTO ${cmTable('cm_tenants')} (tenant_id, slug, status, created_at)
    VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING`, [PLATFORM_TENANT_ID, new Date().toISOString()]);
  await ensureSigningKey('workstation-flow-kid');
});
afterEach(async () => {
  await cmQuery(`DELETE FROM ${cmTable('cm_oauth_consents')} WHERE client_id = $1`, [clientId]);
  await db.delete(oauthClients).where(eq(oauthClients.clientId, clientId));
  await cleanupAuthData();
});

it('signs in on two ports with a token for the enrolment resource and no refresh token', async () => {
  for (const port of [41001, 52002]) {
    const answer = await exchange(port, await codeFor(port));
    expect(answer.status).toBe(200);
    const tokens = await answer.json() as { access_token: string; refresh_token?: string; token_type: string };
    expect(tokens.token_type).toBe('Bearer');
    expect(tokens.refresh_token).toBeUndefined();
    expect(accessClaims(tokens.access_token)).toMatchObject({ aud: resource, client_id: clientId, sub: userId });
  }
});

it('refuses another callback, another resource, a wrong scope and a missing or wrong verifier', async () => {
  for (const redirect of ['http://127.0.0.1:41001/other', 'http://localhost:41001/callback', 'https://127.0.0.1:41001/callback']) {
    const refused = await authorize({ redirect_uri: redirect });
    expect(refused.status).toBe(400);
    expect(refused.headers.get('location')).toBeNull();
  }
  for (const [change, error] of [
    [{ resource: 'https://other.example.test/enrolment/v1' }, 'invalid_target'],
    [{ scope: 'openid email' }, 'invalid_scope'], [{ code_challenge: '' }, 'invalid_request'],
  ] as const) {
    const refused = await authorize(change);
    expect(refused.status).toBe(302);
    const location = new URL(refused.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(callback(41001));
    expect(location.searchParams.get('error')).toBe(error);
  }
  const proofs: Record<string, string>[] = [{}, { code_verifier: randomBytes(32).toString('base64url') }];
  for (const proof of proofs) {
    const refused = await exchange(41001, await codeFor(41001), proof);
    expect(refused.status).toBe(400);
    expect(await refused.json()).not.toHaveProperty('access_token');
  }
});

it('sends a person who is not signed in to the sign-in page', async () => {
  const answer = await authorize({}, false);
  expect(answer.status).toBe(302);
  expect(new URL(answer.headers.get('location')!).pathname).toBe('/auth/login');
});

it('revokes the grants of a removed entry', async () => {
  const answer = await exchange(41001, await codeFor(41001));
  expect(answer.status).toBe(200);
  const { jti } = accessClaims((await answer.json() as { access_token: string }).access_token);
  const pending = await codeFor(41001);
  // This client never receives a refresh token; the row stands for a client that did.
  const expiresAt = new Date(Date.now() + 600_000);
  await db.insert(oauthRefreshTokens).values({ id: 'flow-family', familyId: 'flow-family', tokenHash: 'f'.repeat(64), userId,
    clientId, scope: 'openid', issuer: base, audience: resource, resource, acr: 'urn:mfa', amr: ['pwd'],
    authTime: new Date(), offlineGrantId: 'flow-grant', expiresAt, familyExpiresAt: expiresAt });
  const stored = () => db.select().from(authorizationCodes).where(eq(authorizationCodes.clientId, clientId));
  expect(await stored()).not.toEqual([]);
  await start();
  expect(await stored()).toEqual([]);
  // One sign-in gives an access token and an identity token.
  const revoked = await db.select().from(revokedTokens).where(eq(revokedTokens.clientId, clientId));
  expect(revoked.map((row) => row.userId)).toEqual([userId, userId]);
  expect(revoked.map((row) => row.jti)).toContain(jti);
  // The client table revokes each refresh family itself when its row is narrowed, with its own reason.
  expect(await db.select().from(oauthRefreshTokens).where(eq(oauthRefreshTokens.clientId, clientId)))
    .toMatchObject([{ revokedAt: expect.any(Date), revokedReason: 'policy_denied' }]);
  for (const table of [oauthTokens, oauthConsents]) {
    expect(await db.select().from(table).where(eq(table.clientId, clientId))).toEqual([]);
  }
  expect((await exchange(41001, pending)).status).toBe(400);
  expect((await authorize()).status).toBe(400);
});
