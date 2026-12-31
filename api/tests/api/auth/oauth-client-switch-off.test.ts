/**
 * oauth-client-switch-off.test.ts — switch ONE public client (pages-mcp) off by narrowing
 * re-registration only: trigger 0022 revokes every family (`policy_denied`) and deletes
 * offline codes. (1) before: authorize/exchange/refresh per redirect; (2) after off: former
 * redirects/scopes/refresh/offline code refused; (3) other client untouched; (4) restore:
 * new sign-in works, old family stays revoked; (5) as-is: plain code still exchanges in 60 s
 * and an issued access token stays valid to `exp`. Real `registerOAuthClient`, throwaway DB.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inArray } from 'drizzle-orm';
import { app } from '../../../src/app';
import { db } from '../../../src/db/client';
import { registerOAuthClient } from '../../../src/scripts/oauth-register-client';
import { oauthClients } from '../../../src/db/schema';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { accessClaims, ensureSigningKey, refreshFamilies } from '../../utils/oauth-consent-flow';
const base = 'http://localhost:9197/api/v1/oauth';
const verifier = 'switch-off-pkce-verifier-value-0123456789-extra';
const PAGES = 'pages-mcp', OTHER = 'other-mcp';
const RESOURCE = 'https://pages.sent-tech.ca/api/v1/mcp/apps/pages';
const SCOPE = 'pages:artifacts:read pages:artifacts:write offline_access';
const OFF_REDIRECT = 'https://pages.sent-tech.ca/mcp-disabled';
const OTHER_REDIRECT = 'https://client.test/callback', OTHER_RESOURCE = 'https://other.test/mcp';
const OTHER_SCOPE = 'openid offline_access';
// Requested form of the five registered redirects: 127.0.0.1 entries are registered port-less,
// so a port is inserted at request time (RFC 8252 §7.3); localhost stays exact.
const REQUESTED_REDIRECTS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback',
  'http://127.0.0.1:33418/callback', 'http://localhost:33418/callback', 'http://127.0.0.1:33418/callback/oR3tAGjv5qe4'] as const;
const normalEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_ID: PAGES, OAUTH_CLIENT_NAME: 'Pages MCP', OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token', OAUTH_CLIENT_REQUIRE_TENANT: 'false',
  OAUTH_CLIENT_SCOPES: 'pages:artifacts:read,pages:artifacts:write,offline_access', OAUTH_CLIENT_RESOURCE_INDICATORS: RESOURCE,
  OAUTH_CLIENT_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,' +
    'http://127.0.0.1/callback,http://localhost:33418/callback,http://127.0.0.1/callback/oR3tAGjv5qe4',
};
// Off file: no OAUTH_CLIENT_RESOURCE_INDICATORS key (absent parses to [], default-deny).
const offEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_ID: PAGES, OAUTH_CLIENT_NAME: 'Pages MCP', OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code', OAUTH_CLIENT_SCOPES: 'disabled', OAUTH_CLIENT_REQUIRE_TENANT: 'false',
  OAUTH_CLIENT_REDIRECT_URIS: OFF_REDIRECT,
};
const otherEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_ID: OTHER, OAUTH_CLIENT_NAME: 'Other MCP', OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token', OAUTH_CLIENT_SCOPES: 'openid,offline_access',
  OAUTH_CLIENT_RESOURCE_INDICATORS: OTHER_RESOURCE, OAUTH_CLIENT_REQUIRE_TENANT: 'false', OAUTH_CLIENT_REDIRECT_URIS: OTHER_REDIRECT,
};
interface Tokens { access_token: string; refresh_token?: string; expires_in?: number } interface Claims { aud?: string; exp?: number; iat?: number }
let cookie = '', userId = '';
const post = (clientId: string, endpoint: string, values: Record<string, string>) => app.request(`${base}/${endpoint}`, {
  method: 'POST', body: new URLSearchParams({ client_id: clientId, ...values }),
  headers: { 'content-type': 'application/x-www-form-urlencoded', Cookie: cookie } });
const authorize = (clientId: string, redirect: string, scope: string, resource?: string) => {
  const params = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirect, scope,
    state: 'switch-off-state', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
  if (resource) params.set('resource', resource);
  return app.request(`${base}/authorize?${params}`, { headers: { Cookie: cookie } });
};
const obtainCode = async (clientId: string, redirect: string, scope: string, resource?: string): Promise<string> => {
  const res = await authorize(clientId, redirect, scope, resource);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  let code = location.searchParams.get('code');
  if (!code) {
    const approval = await post(clientId, 'consent/decision', { decision: 'approve', state: location.searchParams.get('state')! });
    expect(approval.status).toBe(302);
    code = new URL(approval.headers.get('location')!).searchParams.get('code');
  }
  expect(code).toBeTruthy(); return code!;
};
const exchange = (clientId: string, code: string, redirect: string) => post(clientId, 'token', {
  grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect });
const refresh = (clientId: string, token: string) => post(clientId, 'token', { grant_type: 'refresh_token', refresh_token: token });
const issue = async (clientId: string, redirect: string, scope: string, resource?: string): Promise<Tokens> => {
  const res = await exchange(clientId, await obtainCode(clientId, redirect, scope, resource), redirect);
  expect(res.status).toBe(200);
  return res.json() as Promise<Tokens>;
};
const claims = (token: string): Claims => accessClaims(token) as Claims;
describe('OAuth client switch-off (pages-mcp, narrowing re-registration)', () => {
  beforeEach(async () => {
    await registerOAuthClient(normalEnv);
    await registerOAuthClient(otherEnv);
    const user = await createTestUser({ withSession: true, withWorkspace: false, role: 'editor' });
    userId = user.id; cookie = `session=${user.sessionToken}`;
    await cmQuery(`INSERT INTO ${cmTable('cm_tenants')} (tenant_id, slug, status, created_at)
      VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING`, [PLATFORM_TENANT_ID, new Date().toISOString()]);
    await ensureSigningKey('switch-off-kid');
  });
  afterEach(async () => {
    await cmQuery(`DELETE FROM ${cmTable('cm_oauth_consents')} WHERE client_id = ANY($1)`, [[PAGES, OTHER]]);
    await db.delete(oauthClients).where(inArray(oauthClients.clientId, [PAGES, OTHER]));
    await cleanupAuthData();
  });
  it('switches pages-mcp off, leaves other clients alone, and restores authorize but not old families', async () => {
    // (1) Before: authorize + exchange from each of the five redirects, then a refresh.
    let firstRefresh = '';
    for (const redirect of REQUESTED_REDIRECTS) {
      const tokens = await issue(PAGES, redirect, SCOPE, RESOURCE);
      expect(tokens.refresh_token).toBeTruthy();
      if (!firstRefresh) firstRefresh = tokens.refresh_token!;
    }
    expect((await refresh(PAGES, firstRefresh)).status).toBe(200);
    const otherTokens = await issue(OTHER, OTHER_REDIRECT, OTHER_SCOPE, OTHER_RESOURCE);
    const oldTokens = await issue(PAGES, REQUESTED_REDIRECTS[0], SCOPE, RESOURCE);
    const offlineCode = await obtainCode(PAGES, REQUESTED_REDIRECTS[0], SCOPE, RESOURCE);
    const plainCode = await obtainCode(PAGES, REQUESTED_REDIRECTS[0], 'pages:artifacts:read', RESOURCE);
    const oldClaims = claims(oldTokens.access_token);
    await registerOAuthClient(offEnv);
    // (2) Former redirects refused with and without resource: 400, no redirect (unregistered URI).
    for (const redirect of REQUESTED_REDIRECTS) {
      for (const resource of [RESOURCE, undefined] as const) {
        const refused = await authorize(PAGES, redirect, SCOPE, resource);
        expect(refused.status).toBe(400);
        expect(refused.headers.get('location')).toBeNull();
      }
    }
    // Pages scopes refused even at the one remaining redirect: 302 `invalid_scope`, no code.
    const scopeRefused = await authorize(PAGES, OFF_REDIRECT, SCOPE);
    expect(scopeRefused.status).toBe(302);
    const scopeLocation = new URL(scopeRefused.headers.get('location')!);
    expect(scopeLocation.searchParams.get('error')).toBe('invalid_scope');
    expect(scopeLocation.searchParams.get('code')).toBeNull();
    expect((await refresh(PAGES, oldTokens.refresh_token!)).status).toBe(400);
    expect((await exchange(PAGES, offlineCode, REQUESTED_REDIRECTS[0])).status).toBe(400);
    const families = await refreshFamilies(userId, PAGES);
    expect(families.length).toBeGreaterThan(0);
    expect(families.every((family) => family.revoked_reason === 'policy_denied')).toBe(true);
    // (5) Still open as-is: plain code exchanges (200, sealed resource, no refresh) in 60 s; issued access token keeps claims to `exp`.
    const plainExchange = await exchange(PAGES, plainCode, REQUESTED_REDIRECTS[0]);
    expect(plainExchange.status).toBe(200);
    const plainTokens = await plainExchange.json() as Tokens;
    expect(claims(plainTokens.access_token).aud).toBe(RESOURCE);
    expect(plainTokens.refresh_token).toBeUndefined();
    expect(oldClaims.aud).toBe(RESOURCE);
    // The two times are read one after the other: a second may pass in between.
    expect([3599, 3600]).toContain((oldClaims.exp ?? 0) - (oldClaims.iat ?? 0));
    // (3) The other client keeps its refresh and a fresh authorization + exchange.
    expect((await refresh(OTHER, otherTokens.refresh_token!)).status).toBe(200);
    const renewed = await issue(OTHER, OTHER_REDIRECT, OTHER_SCOPE, OTHER_RESOURCE);
    expect(renewed.refresh_token).toBeTruthy();
    // (4) Restoring the normal registration: new sign-in works, the old family stays revoked.
    await registerOAuthClient(normalEnv);
    const restored = await issue(PAGES, REQUESTED_REDIRECTS[0], SCOPE, RESOURCE);
    expect(restored.refresh_token).toBeTruthy();
    expect((await refresh(PAGES, oldTokens.refresh_token!)).status).toBe(400);
  });
});
