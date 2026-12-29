/**
 * oauth-client-switch-off.test.ts — how ONE public client (pages-mcp) is switched off.
 * Test 1: empty OAUTH_CLIENT_RESOURCE_INDICATORS leaves a hole (no-resource authorize,
 * pre-issued code exchange and default-audience refresh still work; the resource-bound
 * refresh is refused and its family revoked, reason policy_denied).
 * Test 2: OAUTH_CLIENT_MODE=disable blocks every leg for pages-mcp only, revokes its
 * refresh families (reason client_disabled), and re-registration restores authorize but
 * not the revoked families. Other clients stay untouched.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { app } from '../../../src/app';
import { pool } from '../../../src/db/client';
import { registerOAuthClient } from '../../../src/scripts/oauth-register-client';
import { createJwksAdapter } from '../../../src/services/auth/jwks-adapter';
import { setCmMembershipState } from '../../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';

const base = 'http://localhost:9197/api/v1/oauth';
const verifier = 'switch-off-pkce-verifier-value-0123456789';
const SCOPE = 'pages:artifacts:read pages:artifacts:write offline_access';
const pagesEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_ID: 'pages-mcp', OAUTH_CLIENT_NAME: 'Pages MCP', OAUTH_CLIENT_TOKEN_AUTH: 'none',
  OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback',
  OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token',
  OAUTH_CLIENT_SCOPES: 'pages:artifacts:read,pages:artifacts:write,offline_access',
  OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://pages.test/api/v1/mcp/apps/pages',
};
const otherEnv: NodeJS.ProcessEnv = {
  ...pagesEnv, OAUTH_CLIENT_ID: 'other-mcp', OAUTH_CLIENT_NAME: 'Other MCP',
  OAUTH_CLIENT_REDIRECT_URIS: 'https://client.test/callback',
  OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://other.test/mcp',
};
interface Client { id: string; redirect: string; resource: string }
const pages: Client = { id: 'pages-mcp', redirect: 'http://127.0.0.1/callback', resource: 'https://pages.test/api/v1/mcp/apps/pages' };
const other: Client = { id: 'other-mcp', redirect: 'https://client.test/callback', resource: 'https://other.test/mcp' }; let cookie = '', userId = '';

const post = (clientId: string, endpoint: string, values: Record<string, string>) => app.request(`${base}/${endpoint}`, {
  method: 'POST', body: new URLSearchParams({ client_id: clientId, ...values }),
  headers: { 'content-type': 'application/x-www-form-urlencoded', Cookie: cookie },
});
const authorizeRaw = (client: Client, { resource = true, scope = SCOPE } = {}) => {
  const params = new URLSearchParams({
    client_id: client.id, response_type: 'code', redirect_uri: client.redirect,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', scope, state: 'switch-off-state',
  });
  if (resource) params.set('resource', client.resource);
  return app.request(`${base}/authorize?${params}`, { headers: { Cookie: cookie } });
};
const obtainCode = async (client: Client, opts?: { resource?: boolean; scope?: string }) => {
  const res = await authorizeRaw(client, opts);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location')!);
  let code = location.searchParams.get('code');
  if (!code) {
    const approval = await post(client.id, 'consent/decision', { decision: 'approve', state: location.searchParams.get('state')! });
    expect(approval.status).toBe(302);
    code = new URL(approval.headers.get('location')!).searchParams.get('code');
  }
  return code!;
};
const exchange = (client: Client, code: string) => post(client.id, 'token', {
  grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: client.redirect,
});
const refresh = (clientId: string, token: string) => post(clientId, 'token', { grant_type: 'refresh_token', refresh_token: token });
const issue = async (client: Client, opts?: { resource?: boolean; scope?: string }) => {
  const res = await exchange(client, await obtainCode(client, opts));
  expect(res.status).toBe(200);
  return res.json();
};
const decode = (token: string) => JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as Record<string, any>;
const rows = async (sqlText: string, params: unknown[] = []) => (await pool.query(sqlText, params)).rows; // throwaway-DB asserts

describe('OAuth client switch-off (pages-mcp)', () => {
  beforeEach(async () => {
    await registerOAuthClient(pagesEnv);
    await registerOAuthClient(otherEnv);
    const user = await createTestUser({ withSession: true, withWorkspace: false, role: 'editor' });
    userId = user.id; cookie = `session=${user.sessionToken}`;
    await cmQuery(`INSERT INTO ${cmTable('cm_tenants')} (tenant_id, slug, status, created_at)
      VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING`, [PLATFORM_TENANT_ID, new Date().toISOString()]);
    await setCmMembershipState(userId, PLATFORM_TENANT_ID, { status: 'approved', role: 'member', decidedBy: userId });
    const keys = createJwksAdapter();
    if (!await keys.getActiveKey()) await keys.generateAndStoreNewKey({ kid: 'switch-off-kid' });
  });
  afterEach(async () => {
    await pool.query('DELETE FROM oauth_clients WHERE client_id = ANY($1)', [[pages.id, other.id]]);
    await cleanupAuthData();
  });

  it('empty resource indicators refuse the resource leg but leave no-resource authorize, pre-issued code exchange and default refresh alive', async () => {
    const resourceTokens = await issue(pages);
    const defaultTokens = await issue(pages, { resource: false });
    expect(decode(defaultTokens.access_token).aud).toMatch(/\/userinfo$/);
    const plainCode = await obtainCode(pages, { scope: 'pages:artifacts:read' });
    await registerOAuthClient({ ...pagesEnv, OAUTH_CLIENT_RESOURCE_INDICATORS: '' });
    const refused = await authorizeRaw(pages);
    const refusedLocation = new URL(refused.headers.get('location')!);
    expect(refusedLocation.searchParams.get('error')).toBe('invalid_target');
    expect(refusedLocation.searchParams.get('code')).toBeNull();
    const plainExchange = await exchange(pages, plainCode);
    expect(plainExchange.status).toBe(200);
    expect(decode((await plainExchange.json()).access_token).aud).toBe(pages.resource);
    const noResource = await exchange(pages, await obtainCode(pages, { resource: false }));
    expect(noResource.status).toBe(200);
    expect(decode((await noResource.json()).access_token).aud).toMatch(/\/userinfo$/);
    expect((await refresh(pages.id, defaultTokens.refresh_token)).status).toBe(200);
    const deniedRefresh = await refresh(pages.id, resourceTokens.refresh_token);
    expect(deniedRefresh.status).toBe(400);
    expect(await deniedRefresh.json()).toMatchObject({ error: 'invalid_grant' });
    const reasons = await rows('SELECT DISTINCT revoked_reason FROM oauth_refresh_tokens WHERE client_id=$1 AND revoked_at IS NOT NULL', [pages.id]);
    expect(reasons.map((r) => r.revoked_reason)).toContain('policy_denied');
  });

  it('disable mode blocks every leg for pages-mcp only, revokes its families, and re-registration restores authorize but not old families', async () => {
    const pagesTokens = await issue(pages);
    const otherTokens = await issue(other);
    const offlineCode = await obtainCode(pages);
    const plainCode = await obtainCode(pages, { scope: 'pages:artifacts:read' });
    await registerOAuthClient({ OAUTH_CLIENT_ID: pages.id, OAUTH_CLIENT_MODE: 'disable' });
    const [stored] = await rows('SELECT redirect_uris, allowed_scopes, resource_indicators, grant_types, allowed_user_ids FROM oauth_clients WHERE client_id=$1', [pages.id]);
    expect(stored).toMatchObject({ redirect_uris: [], allowed_scopes: [], resource_indicators: [], grant_types: [], allowed_user_ids: ['__oauth_client_disabled__'] });
    for (const opts of [{}, { resource: false }]) {
      const res = await authorizeRaw(pages, opts);
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect((await exchange(pages, offlineCode)).status).toBe(400);
    expect((await exchange(pages, plainCode)).status).toBe(400);
    expect((await refresh(pages.id, pagesTokens.refresh_token)).status).toBe(400);
    const payload = decode(pagesTokens.access_token);
    expect(payload.aud).toBe(pages.resource);
    expect(Number(payload.exp) - Number(payload.iat)).toBe(3600);
    expect((await rows('SELECT count(*)::int AS n FROM revoked_tokens WHERE jti=$1', [payload.jti]))[0].n).toBe(1);
    expect((await rows("SELECT count(*)::int AS n FROM oauth_refresh_tokens WHERE client_id=$1 AND revoked_reason='client_disabled'", [pages.id]))[0].n).toBeGreaterThanOrEqual(1);
    expect((await refresh(other.id, otherTokens.refresh_token)).status).toBe(200);
    expect((await exchange(other, await obtainCode(other))).status).toBe(200);
    await registerOAuthClient(pagesEnv);
    const [restored] = await rows('SELECT redirect_uris, allowed_scopes, allowed_user_ids FROM oauth_clients WHERE client_id=$1', [pages.id]);
    expect(restored.redirect_uris).toEqual([pages.redirect]);
    expect(restored.allowed_scopes).toContain('offline_access');
    expect(restored.allowed_user_ids).toEqual([]);
    expect((await exchange(pages, await obtainCode(pages))).status).toBe(200);
    expect((await refresh(pages.id, pagesTokens.refresh_token)).status).toBe(400);
  });
});
