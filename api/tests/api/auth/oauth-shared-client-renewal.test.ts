/**
 * Several command-line agents share one public client id. A second sign-in that adds nothing keeps the
 * renewal of the first; a wider approval, a withdrawal and a replay still cancel.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { app } from '../../../src/app';
import { db } from '../../../src/db/client';
import { oauthClients } from '../../../src/db/schema';
import { registerOAuthClient } from '../../../src/scripts/oauth-register-client';
import { revokeCmOAuthConsent } from '../../../src/services/auth/consent-store-adapter';
import { createCmTenant, setCmMembershipState } from '../../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmDeleteTenants, cmQuery, cmTable } from '../../utils/cm-identity-test-store';
import { accessClaims, ensureSigningKey, refreshFamilies } from '../../utils/oauth-consent-flow';

const base = 'http://localhost:9197/api/v1/oauth';
const CLIENT = 'shared-renewal-mcp';
const verifier = 'shared-renewal-pkce-verifier-value-0123456789-extra';
const PAGES = 'https://pages.test/api/v1/mcp/apps/pages', OTHER = 'https://pages.test/other';
const SCOPE = 'pages:artifacts:read pages:artifacts:write offline_access';
const CODEX = 'http://127.0.0.1:1455/callback/oR3tAGjv5qe4';
const MUSE = 'http://127.0.0.1:5000/oauth/callback/Ab3_-Zz9Ab3_-Zz9Ab3_-Z';
const ORGS = ['shared-renewal-org-a', 'shared-renewal-org-b'];
interface Tokens { access_token: string; refresh_token: string; scope: string }
let cookie = '';
let userId = '';

const post = (endpoint: string, values: Record<string, string>) => app.request(`${base}/${endpoint}`, {
  method: 'POST', body: new URLSearchParams({ client_id: CLIENT, ...values }),
  headers: { 'content-type': 'application/x-www-form-urlencoded', Cookie: cookie } });

/** One agent sign-in with `prompt=consent`, as the MCP SDKs send it: the page is always shown. */
const signIn = async (redirect: string, scope = SCOPE, resource = PAGES): Promise<Tokens> => {
  const authorize = await app.request(`${base}/authorize?${new URLSearchParams({ client_id: CLIENT, scope, resource,
    response_type: 'code', redirect_uri: redirect, prompt: 'consent', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url') })}`, { headers: { Cookie: cookie } });
  const consent = new URL(authorize.headers.get('location')!);
  expect(consent.pathname).toBe('/auth/oauth/consent');
  const approval = await post('consent/decision', { decision: 'approve', state: consent.searchParams.get('state')! });
  expect(approval.status).toBe(302);
  const code = new URL(approval.headers.get('location')!).searchParams.get('code')!;
  const token = await post('token', { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect });
  expect(token.status).toBe(200);
  return token.json() as Promise<Tokens>;
};
const renew = (tokens: Tokens) => post('token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token });
const renewed = async (tokens: Tokens): Promise<Tokens> => {
  const response = await renew(tokens);
  expect(response.status).toBe(200);
  return response.json() as Promise<Tokens>;
};

describe('renewal of several agents with one client id', () => {
  beforeEach(async () => {
    await registerOAuthClient({ OAUTH_CLIENT_ID: CLIENT, OAUTH_CLIENT_NAME: 'Shared renewal', OAUTH_CLIENT_TOKEN_AUTH: 'none',
      OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token', OAUTH_CLIENT_REQUIRE_TENANT: 'false',
      OAUTH_CLIENT_SCOPES: 'openid,pages:artifacts:read,pages:artifacts:write,offline_access',
      OAUTH_CLIENT_RESOURCE_INDICATORS: `${PAGES},${OTHER}`,
      OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback/oR3tAGjv5qe4,http://127.0.0.1/oauth/callback/{callback-id}' });
    const user = await createTestUser({ withSession: true, withWorkspace: false, role: 'editor' });
    userId = user.id; cookie = `session=${user.sessionToken}`;
    await cmQuery(`INSERT INTO ${cmTable('cm_tenants')} (tenant_id, slug, status, created_at)
      VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING`, [PLATFORM_TENANT_ID, new Date().toISOString()]);
    await ensureSigningKey('shared-renewal-kid');
  });
  afterEach(async () => {
    await cmQuery(`DELETE FROM ${cmTable('cm_oauth_consents')} WHERE client_id = $1`, [CLIENT]);
    await db.delete(oauthClients).where(eq(oauthClients.clientId, CLIENT));
    await cleanupAuthData();
    await cmDeleteTenants(ORGS);
  });

  it('keeps both agents renewing after the second sign-in, also when it asks for less', async () => {
    const codex = await signIn(CODEX);
    const muse = await signIn(MUSE);
    const narrow = await signIn(CODEX, 'pages:artifacts:read offline_access');
    expect(narrow.scope).toBe('pages:artifacts:read offline_access');
    for (const tokens of [codex, muse, narrow]) await renewed(await renewed(tokens));
    expect((await refreshFamilies(userId, CLIENT)).map((family) => family.revoked_reason)).toEqual([null, null, null]);
  });

  it.each([
    ['a wider scope', `openid ${SCOPE}`, PAGES],
    ['another resource', SCOPE, OTHER],
  ])('cancels the earlier renewals after an approval for %s', async (_label, scope, resource) => {
    const agents = [await signIn(CODEX), await signIn(MUSE)];
    const wider = await signIn(CODEX, scope, resource);
    for (const tokens of agents) expect((await renew(tokens)).status).toBe(400);
    expect((await refreshFamilies(userId, CLIENT)).map((family) => family.revoked_reason))
      .toEqual(['consent_revoked', 'consent_revoked', null]);
    await renewed(wider);
  });

  it('cancels every agent when the consent is withdrawn, and a new approval revives none', async () => {
    const agents = [await signIn(CODEX), await signIn(MUSE)];
    expect(await revokeCmOAuthConsent({ userId, clientId: CLIENT })).toBe(true);
    await renewed(await signIn(CODEX));
    for (const tokens of agents) expect((await renew(tokens)).status).toBe(400);
  });

  it('cancels the whole chain of the agent whose token is replayed, and only that one', async () => {
    const codex = await signIn(CODEX);
    const muse = await signIn(MUSE);
    const next = await renewed(codex);
    expect((await renew(codex)).status).toBe(400);
    expect((await renew(next)).status).toBe(400);
    await renewed(muse);
  });

  it.each([0, 1, 2])('signs in and renews an account with %i organisations', async (count) => {
    for (const tenantId of ORGS.slice(0, count)) {
      await createCmTenant({ tenantId });
      await setCmMembershipState(userId, tenantId, { status: 'approved', role: 'member', decidedBy: userId });
    }
    const tid = count === 1 ? ORGS[0] : undefined;
    const issued = await signIn(CODEX);
    expect(accessClaims(issued.access_token).tid).toBe(tid);
    expect(accessClaims((await renewed(issued)).access_token).tid).toBe(tid);
  });
});
