import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { IdentityCustodyErrorV1 } from '@sentropic/cluster-mesh';

import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { serviceClients } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { createSentropicOAuthOptions, resolveOAuthServiceIssuer } from '../../src/routes/auth/oauth';
import { bindCmServiceClientTenant } from '../../src/services/identity/cm-service-clients';
import { createCmTenant } from '../../src/services/identity/cm-tenancy';
import { runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { findCmUserByEmail } from '../../src/services/identity/cm-users';
import { getWebAuthnConfig } from '../../src/services/webauthn-config';
import { cleanupTestUser, createTestUser, generateTestVerificationToken } from '../utils/auth-helper';
import { createSyntheticPasskey } from '../utils/synthetic-passkey';
import { cmQuery, cmTable, cmDeleteForUsers } from '../utils/cm-identity-test-store';

// The worker resolves I without a request, so the suite issues through that
// same no-request base: route, stored row and recheck then agree exactly.
const BASE = resolveOAuthServiceIssuer();
const TOKEN_URL = `${BASE}/api/v1/oauth/token`;
const INVITE_URL = `${BASE}/api/v1/invitations`;
const CLIENT = 'test-invite-admission';
const SECRET = 'test-invite-admission-secret-dev-only';
const TENANT = 'test-invite-admission-tenant';
const RUN = randomUUID().slice(0, 8);

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Admission', dpopBoundAccessTokens: false, id: 'test-invite-admission-client',
    resourceIndicators: [BASE], revokedAt: null }).onConflictDoNothing();
};

const mint = async (): Promise<string> => {
  const response = await app.request(TOKEN_URL, { body: new URLSearchParams(
    { grant_type: 'client_credentials', resource: BASE, scope: 'invitations:issue' }).toString(),
    headers: { authorization: `Basic ${Buffer.from(`${CLIENT}:${SECRET}`, 'utf8').toString('base64')}`,
    'content-type': 'application/x-www-form-urlencoded' }, method: 'POST' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};

const ISS = resolveOAuthServiceIssuer(new Request(INVITE_URL));

describe('N21 invitation approval at creation', () => {
  let token: string;
  const owned: string[] = [];

  const inviter = async (email: string): Promise<string> => {
    const id = (await createTestUser({ email, role: 'editor', withWorkspace: false })).id;
    owned.push(id);
    return id;
  };

  const issue = async (sub: string, email: string): Promise<string> => {
    const response = await app.request(INVITE_URL, { body: JSON.stringify(
      { email, inviter: { iss: ISS, sub } }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(),
      'content-type': 'application/json' }, method: 'POST' });
    expect(response.status).toBe(202);
    return ((await response.json()) as { invitationId: string }).invitationId;
  };

  const register = async (email: string): Promise<Response> => {
    const verificationToken = await generateTestVerificationToken(email);
    const optionsRes = await app.request('/api/v1/auth/register/options', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, verificationToken }) });
    expect(optionsRes.status).toBe(200);
    const options = await optionsRes.json(), config = getWebAuthnConfig();
    const passkey = createSyntheticPasskey(config.rpID,
      typeof config.origin === 'string' ? config.origin : config.origin[0], options.userId);
    return app.request('/api/v1/auth/register/verify', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, verificationToken, userId: options.userId,
        credential: passkey.registration(options.options.challenge), deviceName: 'Synthetic authenticator' }) });
  };

  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-admission' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
    token = await mint();
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    for (const id of owned.splice(0)) await cleanupTestUser(id).catch(() => {});
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id = $1`, [CLIENT]).catch(() => {});
  });

  it('RED: registration with code and passkey under an open invitation yields an active guest', async () => {
    const sub = await inviter(`owner-admit-${RUN}@example.com`);
    const email = `admit-${RUN}@example.com`;
    await issue(sub, email);
    const registered = await register(email);
    expect(registered.status).toBe(200);
    const user = await findCmUserByEmail(email);
    expect(user).toMatchObject({ accountStatus: 'active', role: 'guest' });
    owned.push(user!.id);
  });

  it('RED: an open invitation from a deleted inviter still yields an ordinary pending account', async () => {
    const sub = await inviter(`owner-gone-${RUN}@example.com`);
    const email = `gone-${RUN}@example.com`;
    await issue(sub, email);
    await cmDeleteForUsers([sub]);
    const registered = await register(email);
    expect(registered.status).toBe(200);
    const user = await findCmUserByEmail(email);
    expect(user).toMatchObject({ accountStatus: 'pending_admin_approval', role: 'editor' });
    owned.push(user!.id);
  });

  it('RED: the creation policy throws instead of falling back without a bound transaction', async () => {
    const policy = createSentropicOAuthOptions().accountPolicy;
    const email = `unbound-${RUN}@example.com`;
    const roleError = await policy.roleForNewUser({ email, isFirstUser: false }).catch((e) => e);
    expect(roleError).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((roleError as IdentityCustodyErrorV1).code).toBe('identity_transaction_unbound');
    const statusError = await policy.statusForNewUser({ email, now: new Date(), isFirstUser: false })
      .catch((e) => e);
    expect(statusError).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((statusError as IdentityCustodyErrorV1).code).toBe('identity_transaction_unbound');
  });
});
