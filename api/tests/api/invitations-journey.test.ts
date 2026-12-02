import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { serviceClients } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { resolveOAuthServiceIssuer } from '../../src/routes/auth/oauth';
import { bindCmServiceClientTenant } from '../../src/services/identity/cm-service-clients';
import { createCmTenant } from '../../src/services/identity/cm-tenancy';
import { runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { runInviteDeliveryTick } from '../../src/services/identity/cm-invite-delivery';
import { findCmUserByEmail } from '../../src/services/identity/cm-users';
import { getWebAuthnConfig } from '../../src/services/webauthn-config';
import { cleanupTestUser, createTestUser, generateTestVerificationToken } from '../utils/auth-helper';
import { createSyntheticPasskey } from '../utils/synthetic-passkey';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';

const BASE = resolveOAuthServiceIssuer();
const TOKEN_URL = `${BASE}/api/v1/oauth/token`;
const INVITE_URL = `${BASE}/api/v1/invitations`;
const CLIENT = 'test-invite-journey';
const SECRET = 'test-invite-journey-secret-dev-only';
const TENANT = 'test-invite-journey-tenant';
const ENTRY = 'https://pages.sent-tech.ca/invitations/{id}';
const RUN = randomUUID().slice(0, 8);

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Journey', dpopBoundAccessTokens: false, id: 'test-invite-journey-client',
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
describe('N26 invitation journey without product change', () => {
  let token: string;
  const owned: string[] = [];
  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-journey' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([{ clientId: CLIENT, entryUrl: ENTRY }]);
    token = await mint();
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`, [`client-hour:${CLIENT}:${hour}`]);
  });
  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    for (const id of owned.splice(0)) await cleanupTestUser(id).catch(() => {});
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id = $1`, [CLIENT]).catch(() => {});
  });
  it('RED: token, issue, captured mail, sign-up, active guest, status granted', async () => {
    const sub = (await createTestUser({ email: `owner-journey-${RUN}@example.com`, role: 'editor',
      withWorkspace: false })).id;
    owned.push(sub);
    const email = `journey-${RUN}@example.com`;
    const issued = await app.request(INVITE_URL, { body: JSON.stringify(
      { email, inviter: { iss: ISS, sub } }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(),
      'content-type': 'application/json' }, method: 'POST' });
    expect(issued.status).toBe(202);
    const invitationId = ((await issued.json()) as { invitationId: string }).invitationId;
    await cmQuery(`UPDATE public.invite_outbox SET next_attempt_at = $2 WHERE offer_id = $1`,
      [invitationId, '2019-01-01T00:00:00.000Z']);
    const tick = await runInviteDeliveryTick({ limit: 1 });
    expect(tick).toMatchObject({ claimed: 1, sent: 1 });
    const entryUrl = ENTRY.replace('{id}', invitationId);
    const mailbox = await (await fetch('http://maildev:1080/email')).json() as Array<{
      to?: Array<{ address?: string }>; subject?: string; text?: string }>;
    const mail = mailbox.find((m) => (m.to ?? []).some((t) => t.address === email));
    expect(mail).toBeDefined();
    expect(mail!.subject).toContain('Invitation');
    expect(mail!.text).toContain(entryUrl);
    const verificationToken = await generateTestVerificationToken(email);
    const optionsRes = await app.request('/api/v1/auth/register/options', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, verificationToken }) });
    expect(optionsRes.status).toBe(200);
    const options = await optionsRes.json(), config = getWebAuthnConfig();
    const passkey = createSyntheticPasskey(config.rpID,
      typeof config.origin === 'string' ? config.origin : config.origin[0], options.userId);
    const verified = await app.request('/api/v1/auth/register/verify', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, verificationToken, userId: options.userId,
        credential: passkey.registration(options.options.challenge), deviceName: 'Journey authenticator' }) });
    expect(verified.status).toBe(200);
    const user = (await findCmUserByEmail(email))!;
    expect(user).toMatchObject({ accountStatus: 'active', role: 'guest', approvedByUserId: sub });
    const read = await app.request(`${INVITE_URL}/${invitationId}`,
      { headers: { authorization: `Bearer ${token}` }, method: 'GET' });
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({ invitationId, status: 'granted', delivery: 'sent' });
    const row = (await cmQuery<{ consumed_by: string | null }>(
      `SELECT consumed_by FROM public.invite_offers WHERE id = $1`, [invitationId]))[0];
    expect(row?.consumed_by).toBe(user.id);
    owned.push(user.id);
  });
});
