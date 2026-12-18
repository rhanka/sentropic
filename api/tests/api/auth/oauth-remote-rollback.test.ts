import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inArray } from 'drizzle-orm';
import { afterEach, expect, it } from 'vitest';
import { createIdpApp } from '../../../../apps/auth-idp/idp-app';
import { db } from '../../../src/db/client';
import { oauthClients } from '../../../src/db/schema';
import { runReplicaExport } from '../../../src/scripts/identity-replica-export';
import { runReplicaSync } from '../../../src/scripts/identity-replica-sync';
import { remoteOAuth } from '../../../src/scripts/oauth-remote';
import { buildOAuthClientRegistration, registerOAuthClient } from '../../../src/scripts/oauth-register-client';
import { createJwksAdapter } from '../../../src/services/auth/jwks-adapter';
import { setCmMembershipState } from '../../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../../utils/auth-helper';
import { cmQuery, cmTable } from '../../utils/cm-identity-test-store';

const app = createIdpApp();
const ns = 'sentropic-preprod';
const base = 'http://localhost:9197/api/v1/auth/oauth/';
const callback = 'https://preprod.remote.sent-tech.ca/auth/callback';
const verifier = randomBytes(32).toString('base64url');
const secret = randomBytes(32).toString('hex');
const token = (params: Record<string, string>) => app.request(base + 'token', {
  method: 'POST', body: new URLSearchParams(params),
  headers: { authorization: 'Basic ' + Buffer.from('remote:' + secret).toString('base64') },
});
const exchange = (code: string) => token({
  grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback,
});
const audit = () => cmQuery(`SELECT kind, actor_id, subject_id, detail::jsonb AS detail
  FROM ${cmTable('cm_identity_audit_events')} WHERE kind LIKE 'oauth.remote.%' ORDER BY ordinal`);

afterEach(async () => {
  await db.delete(oauthClients).where(inArray(oauthClients.clientId, ['remote', 'pages-rollback-control']));
  await cleanupAuthData();
});

it('removes only Remote and prevents old grants from working even after re-registration', async ({ onTestFinished }) => {
  const relayDir = await mkdtemp(join(tmpdir(), 'remote-rollback-'));
  onTestFinished(() => rm(relayDir, { recursive: true, force: true }));
  const user = await createTestUser({ withSession: true, withWorkspace: false, role: 'editor' });
  const headers = { cookie: 'session=' + user.sessionToken };
  await cmQuery(`INSERT INTO ${cmTable('cm_tenants')} (tenant_id, slug, status, created_at)
    VALUES ($1, $1, 'active', $2) ON CONFLICT (tenant_id) DO NOTHING`, [PLATFORM_TENANT_ID, new Date().toISOString()]);
  await setCmMembershipState(user.id, PLATFORM_TENANT_ID, { status: 'approved', role: 'member', decidedBy: user.id });
  const keys = createJwksAdapter();
  if (!await keys.getActiveKey()) await keys.generateAndStoreNewKey({ kid: 'remote-rollback-kid' });
  const registration = {
    OAUTH_CLIENT_PRESET: 'remote', OAUTH_CLIENT_ALLOWED_USER_IDS: user.id,
    OAUTH_CLIENT_SECRET: secret, OAUTH_CLIENT_REDIRECT_URIS: callback,
  };
  expect(() => buildOAuthClientRegistration({ ...registration, OAUTH_CLIENT_ID: 'pages' })).toThrow(/CLIENT_ID/);
  const values = buildOAuthClientRegistration(registration);
  const preset = { ...values, magicLinkSignIn: false, requireTenant: true };
  // Remote normally refuses offline access. Simulate a prior refresh-capable
  // policy to prove deletion even with usable, outstanding refresh families.
  const prior = { ...preset, allowedScopes: ['openid', 'offline_access'],
    requiredAcr: null, grantTypes: ['authorization_code', 'refresh_token'] };
  const pages = { ...preset, id: 'pages-rollback-control', clientId: 'pages-rollback-control',
    redirectUris: ['https://preprod.pages.sent-tech.ca/auth/callback'] };
  await db.insert(oauthClients).values([prior, pages]);
  const authorize = (scope: string) => app.request(base + 'authorize?' + new URLSearchParams({
    client_id: 'remote', response_type: 'code', redirect_uri: callback, scope,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  }), { headers });
  const issueCode = async (scope = 'openid offline_access') => {
    const response = await authorize(scope);
    expect(response.status).toBe(302);
    let location = new URL(response.headers.get('location')!);
    if (!location.searchParams.has('code')) {
      const approval = await app.request(base + 'consent/decision', { method: 'POST', headers,
        body: new URLSearchParams({ decision: 'approve', state: location.searchParams.get('state')! }) });
      expect(approval.status).toBe(302);
      location = new URL(approval.headers.get('location')!);
    }
    expect(location.searchParams.get('code')).toBeTruthy();
    return location.searchParams.get('code')!;
  };
  const issued = await exchange(await issueCode());
  expect(issued.status).toBe(200);
  const { refresh_token, access_token } = await issued.json();
  expect(refresh_token).toBeTruthy();
  const refresh = () => token({ grant_type: 'refresh_token', refresh_token });
  // Userinfo rejects offline_access independently of revocation. Keep an online control token.
  const online = await exchange(await issueCode('openid'));
  expect(online.status).toBe(200);
  const onlineToken = (await online.json()).access_token;
  const onlineInfo = () => app.request(base + 'userinfo', { headers: { authorization: 'Bearer ' + onlineToken } });
  expect((await onlineInfo()).status).toBe(200);
  const oldCode = await issueCode();
  const grants = (clientId: string) => cmQuery(`SELECT revoked_at IS NOT NULL AS revoked
    FROM ${cmTable('cm_oauth_consents')} WHERE client_id = $1 AND user_id = $2`, [clientId, user.id]);
  expect(await grants('remote')).toEqual([{ revoked: false }]);
  // Capture a real CM batch with live consent. The SQL leg has separate fixtures.
  await writeFile(join(relayDir, 'clients.csv'), 'client_id\nremote\n');
  await writeFile(join(relayDir, 'consents.csv'), 'client_id\nremote\n');
  await runReplicaExport({ relayDir, placement: 'prod' });
  await cmQuery(`INSERT INTO ${cmTable('cm_oauth_consents')} (consent_id, tenant_id, user_id, client_id, granted_at)
    VALUES ($1, $2, $3, $4, $5)`, [`pages-${user.id}`, PLATFORM_TENANT_ID, user.id, pages.clientId, new Date().toISOString()]);
  const snapshot = await remoteOAuth('capture', ns);
  expect(snapshot.policies.some(c => c.client_id === pages.clientId)).toBe(true);
  await expect(remoteOAuth('disable', 'sentropic')).rejects.toThrow(/callback/);
  await expect(remoteOAuth('verify', ns)).rejects.toThrow();
  const others = snapshot.policies.filter(c => c.client_id !== 'remote');
  const policyBefore = snapshot.policies.find(c => c.client_id === 'remote')!.sha256;
  const counts = { codes: 3, tokens: 4, refreshFamilies: 1, protocolConsents: 1, consents: 1 };
  const detail = { clientId: 'remote', policyBefore, policyAfter: null, counts };
  const actor_id = 'oauth-remote:' + ns;
  expect(await audit()).toEqual([]);
  for (const action of ['disable', 'revoke']) {
    const preview = await remoteOAuth(action, ns, { dryRun: true });
    expect(preview).toMatchObject({ action, outcome: 'rolled_back', counts, policyBefore,
      policyAfter: action === 'disable' ? null : policyBefore,
      policies: action === 'disable' ? others : snapshot.policies });
    expect(await audit()).toEqual([]);
    expect(await remoteOAuth('capture', ns)).toEqual(snapshot);
    expect(await grants('remote')).toEqual([{ revoked: false }]);
    expect(await grants(pages.clientId)).toEqual([{ revoked: false }]);
    expect((await onlineInfo()).status).toBe(200);
  }
  expect((await remoteOAuth('disable', ns)).policies).toEqual(others);
  const events = await audit();
  expect(events).toEqual([
    { kind: 'oauth.remote.consent_revoked', actor_id, subject_id: user.id, detail: {
      ...detail, consentId: expect.any(String), counts: { ...counts, codes: 0, tokens: 0, refreshFamilies: 0, protocolConsents: 0 },
    } },
    { kind: 'oauth.remote.grants_revoked', actor_id, subject_id: null, detail },
    { kind: 'oauth.remote.disabled', actor_id, subject_id: null, detail },
  ]);
  for (const value of [secret, prior.clientSecretHash, oldCode, refresh_token, access_token, onlineToken]) {
    expect(JSON.stringify(events)).not.toContain(value);
  }
  expect(await grants('remote')).toEqual([{ revoked: true }]);
  expect(await grants(pages.clientId)).toEqual([{ revoked: false }]);
  expect((await remoteOAuth('disable', ns)).policies).toEqual(others);
  expect((await remoteOAuth('verify', ns)).policies).toEqual(others);
  expect((await runReplicaSync({ commit: true, relayDir })).outcome).toBe('committed');
  expect((await remoteOAuth('verify', ns)).policies).toEqual(others);
  // A new source grant may arrive without a corresponding local tombstone.
  await cmQuery(`DELETE FROM ${cmTable('cm_oauth_consents')} WHERE client_id = 'remote' AND user_id = $1`, [user.id]);
  expect((await runReplicaSync({ commit: true, relayDir })).outcome).toBe('committed');
  expect((await audit()).at(-1)).toMatchObject({ kind: 'oauth.remote.consent_revoked',
    actor_id: 'identity-replica-sync', subject_id: user.id, detail: { clientId: 'remote', counts: { consents: 1 } } });
  expect(await grants('remote')).toEqual([{ revoked: true }]);
  expect(await grants(pages.clientId)).toEqual([{ revoked: false }]);
  expect((await remoteOAuth('verify', ns)).policies).toEqual(others);
  const refusal = await authorize('openid');
  expect(refusal.status).toBe(400);
  expect(refusal.headers.has('location')).toBe(false);
  for (const response of [await exchange(oldCode), await refresh()]) {
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: 'invalid_client' });
  }
  const userinfo = await app.request(base + 'userinfo', { headers: { authorization: 'Bearer ' + access_token } });
  expect(userinfo.status).toBe(401);
  expect((await onlineInfo()).status).toBe(401);

  // Even restoring the same client credentials and permissive policy cannot recover a grant.
  await db.insert(oauthClients).values(prior);
  for (const response of [await exchange(oldCode), await refresh()]) {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'invalid_grant' });
  }
  expect((await remoteOAuth('capture', ns)).policies).toEqual(snapshot.policies);
  const fresh = await issueCode();
  expect(await remoteOAuth('revoke', ns)).toMatchObject({ outcome: 'committed', remote: 'present',
    policies: snapshot.policies, counts: { codes: 1, consents: 1 } });
  expect((await audit()).slice(-2)).toMatchObject([
    { kind: 'oauth.remote.consent_revoked', actor_id, subject_id: user.id },
    { kind: 'oauth.remote.grants_revoked', actor_id,
      detail: { clientId: 'remote', policyBefore, policyAfter: policyBefore, counts: { codes: 1, consents: 1 } } },
  ]);
  expect(await grants('remote')).toEqual([{ revoked: true }]);
  expect(await grants(pages.clientId)).toEqual([{ revoked: false }]);
  expect(await (await exchange(fresh)).json()).toMatchObject({ error: 'invalid_grant' });
  await remoteOAuth('disable', ns);
  await registerOAuthClient(registration);
  const restored = (await remoteOAuth('capture', ns)).policies.find(c => c.client_id === 'remote')!.sha256;
  const enabled = { kind: 'oauth.remote.enabled', actor_id: 'oauth-register-client', subject_id: null,
    detail: { clientId: 'remote', policyBefore: null, policyAfter: restored,
      counts: { codes: 0, tokens: 0, refreshFamilies: 0, protocolConsents: 0, consents: 0 } } };
  expect((await audit()).at(-1)).toEqual(enabled);
  await registerOAuthClient(registration);
  expect((await audit()).slice(-2)).toEqual([enabled, { ...enabled, detail: { ...enabled.detail, policyBefore: restored } }]);
  expect((await authorize('openid')).status).toBe(302);
  expect((await remoteOAuth('capture', ns)).policies.filter(c => c.client_id !== 'remote')).toEqual(others);
});
