import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';

import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { serviceClients } from '../../src/db/schema';
import { env } from '../../src/config/env';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { resolveOAuthServiceIssuer } from '../../src/routes/auth/oauth';
import { bindCmServiceClientTenant } from '../../src/services/identity/cm-service-clients';
import { createCmTenant } from '../../src/services/identity/cm-tenancy';
import { runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { findCmUserByEmail } from '../../src/services/identity/cm-users';
import { getWebAuthnConfig } from '../../src/services/webauthn-config';
import { cleanupTestUser, createTestUser, generateTestVerificationToken } from '../utils/auth-helper';
import { createSyntheticPasskey } from '../utils/synthetic-passkey';
import { cmQuery, cmTable, cmDeleteForUsers } from '../utils/cm-identity-test-store';
import { runCmIdentityRead, runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { afterCmUserCreated } from '../../src/services/identity/cm-invite-settlement';
import { IdentityCustodyErrorV1 } from '@sentropic/cluster-mesh';

const BASE = resolveOAuthServiceIssuer();
const TOKEN_URL = `${BASE}/api/v1/oauth/token`;
const INVITE_URL = `${BASE}/api/v1/invitations`;
const CLIENT = 'test-invite-settle';
const SECRET = 'test-invite-settle-secret-dev-only';
const TENANT = 'test-invite-settle-tenant';
const RUN = randomUUID().slice(0, 8);
// Same frozen env object the policy and settlement read.
const ADMIN_EMAIL = env.ADMIN_EMAIL ?? 'admin@example.com';

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Settle', dpopBoundAccessTokens: false, id: 'test-invite-settle-client',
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
describe('N22 invitation settlement at creation', () => {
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
  const auditFor = async (subjectId: string) =>
    cmQuery<{ kind: string; actor_id: string | null; detail: string | null }>(
      `SELECT kind, actor_id, detail FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`,
      [subjectId]);
  const offerOf = async (id: string) =>
    (await cmQuery<{ state: string; consumed_by: string | null; client: string }>(
      `SELECT state, consumed_by, client FROM public.invite_offers WHERE id = $1`, [id]))[0];
  const offerStateOf = async (id: string): Promise<string | null> =>
    (await cmQuery<{ state: string }>(`SELECT state FROM public.invite_offers WHERE id = $1`, [id]))[0]?.state ?? null;
  const kindsFor = async (id: string): Promise<string[]> => (await cmQuery<{ kind: string }>(
    `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
    .map((e) => e.kind);
  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-settle' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
    token = await mint();
    // Quota rows persist across runs on the shared test database: the fixed
    // bootstrap address would exhaust its recipient bucket, and the shared
    // client its hourly bucket.
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`,
      [`client-hour:${CLIENT}:${hour}`]);
    const day = new Date();
    const dayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    const adminHash = createHash('sha256').update(ADMIN_EMAIL).digest('hex');
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`,
      [`recipient-day:${adminHash}:${dayStart}`]);
  });
  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    for (const id of owned.splice(0)) await cleanupTestUser(id).catch(() => {});
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id = $1`, [CLIENT]).catch(() => {});
  });
  it('RED: the approved account names its approver and consumes the invitation', async () => {
    const sub = await inviter(`owner-settle-${RUN}@example.com`);
    const email = `settle-${RUN}@example.com`;
    const invitationId = await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const user = await findCmUserByEmail(email);
    expect(user).toMatchObject({ accountStatus: 'active', role: 'guest', approvedByUserId: sub });
    const events = await auditFor(user!.id);
    expect(events.map((e) => e.kind)).toContain('account.approved');
    expect(events.find((e) => e.kind === 'account.approved')).toMatchObject({ actor_id: sub,
      detail: JSON.stringify({ invitation: invitationId, client: CLIENT }) });
    expect(await offerOf(invitationId)).toMatchObject(
      { state: 'granted', consumed_by: user!.id, client: CLIENT });
    owned.push(user!.id);
  });
  it('RED: every granted invitation carries its own audit event', async () => {
    const sub = await inviter(`owner-grant-${RUN}@example.com`);
    const other = await inviter(`owner-grant2-${RUN}@example.com`);
    const email = `granted-${RUN}@example.com`;
    const first = await issue(sub, email);
    const second = await issue(other, email);
    expect((await register(email)).status).toBe(200);
    const user = await findCmUserByEmail(email);
    expect(await offerStateOf(first)).toBe('granted');
    expect(await offerStateOf(second)).toBe('granted');
    for (const [invitationId, inviterSub] of [[first, sub], [second, other]] as const) {
      const kinds = await kindsFor(invitationId);
      expect(kinds).toContain('invitation.granted');
      const events = await auditFor(invitationId);
      expect(events.find((e) => e.kind === 'invitation.granted')).toMatchObject({ actor_id: inviterSub,
        detail: JSON.stringify({ client: CLIENT }) });
    }
    owned.push(user!.id);
  });

  it('RED: the same invitation does not approve a second account', async () => {
    const sub = await inviter(`owner-twice-${RUN}@example.com`);
    const email = `twice-${RUN}@example.com`;
    await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const first = await findCmUserByEmail(email);
    await cmDeleteForUsers([first!.id]);
    expect((await register(email)).status).toBe(200);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'pending_admin_approval' });
    owned.push((await findCmUserByEmail(email))!.id);
  });
  it('RED: an invitation whose inviter lost the right is declined at settlement', async () => {
    const sub = await inviter(`owner-demoted-${RUN}@example.com`);
    const email = `demoted-${RUN}@example.com`;
    const invitationId = await issue(sub, email);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET global_role = 'guest' WHERE user_id = $1`,
      [sub]);
    expect((await register(email)).status).toBe(200);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'pending_admin_approval' });
    expect(await offerStateOf(invitationId)).toBe('declined');
    expect(await kindsFor(invitationId)).toEqual(['invitation.issued', 'invitation.declined']);
    owned.push((await findCmUserByEmail(email))!.id);
  });
  it('RED: the bootstrap admin address is never altered', async () => {
    const sub = await inviter(`owner-admin-${RUN}@example.com`);
    const invitationId = await issue(sub, ADMIN_EMAIL);
    expect((await register(ADMIN_EMAIL)).status).toBe(200);
    expect(await findCmUserByEmail(ADMIN_EMAIL)).toMatchObject({ accountStatus: 'active', role: 'admin_app' });
    expect(await offerStateOf(invitationId)).toBe('queued');
    expect(await kindsFor(invitationId)).toEqual(['invitation.issued']);
    owned.push((await findCmUserByEmail(ADMIN_EMAIL))!.id);
  });
  it('RED: the invited account opens in the neutral workspace', async () => {
    const sub = await inviter(`owner-neutral-${RUN}@example.com`);
    const email = `neutral-${RUN}@example.com`;
    await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const user = await findCmUserByEmail(email);
    const rows = await cmQuery<{ id: string }>(
      `SELECT id FROM public.workspaces WHERE owner_user_id = $1 AND type = 'neutral'`, [user!.id]);
    expect(rows.length).toBeGreaterThan(0);
    owned.push(user!.id);
  });

  it('RED: a revoked invitation aborts the settlement instead of approving', async () => {
    const sub = await inviter(`owner-abort-${RUN}@example.com`);
    const email = `abort-${RUN}@example.com`;
    const invitationId = await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const user = (await findCmUserByEmail(email))!;
    await cmQuery(`UPDATE public.invite_offers SET state = 'revoked' WHERE id = $1`, [invitationId]);
    const before = await kindsFor(invitationId);
    const error = await runCmIdentityWrite((tx) => afterCmUserCreated(user, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_record_conflict');
    expect(await offerStateOf(invitationId)).toBe('revoked');
    expect(await kindsFor(invitationId)).toEqual(before);
    owned.push(user.id);
  });

  it('RED: a demoted inviter aborts the settlement', async () => {
    const sub = await inviter(`owner-abort2-${RUN}@example.com`);
    const email = `abort2-${RUN}@example.com`;
    const invitationId = await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const user = (await findCmUserByEmail(email))!;
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET global_role = 'guest' WHERE user_id = $1`,
      [sub]);
    const before = await kindsFor(invitationId);
    const error = await runCmIdentityWrite((tx) => afterCmUserCreated(user, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_record_conflict');
    expect(await kindsFor(invitationId)).toEqual(before);
    owned.push(user.id);
  });

  it('RED: an unverified address aborts the settlement', async () => {
    const sub = await inviter(`owner-abort3-${RUN}@example.com`);
    const email = `abort3-${RUN}@example.com`;
    await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'active' WHERE user_id = $1`,
      [sub]);
    const stale = (await findCmUserByEmail(email))!;
    await cmQuery(`UPDATE "cm_identity"."identity_account_profiles" SET email_verified = false WHERE user_id = $1`,
      [stale.id]);
    const user = (await findCmUserByEmail(email))!;
    const error = await runCmIdentityWrite((tx) => afterCmUserCreated(user, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_record_conflict');
    owned.push(user.id);
  });

  it('RED: a non-guest active account aborts the settlement', async () => {
    const sub = await inviter(`owner-abort4-${RUN}@example.com`);
    const email = `abort4-${RUN}@example.com`;
    await issue(sub, email);
    expect((await register(email)).status).toBe(200);
    const created = (await findCmUserByEmail(email))!;
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET global_role = 'editor' WHERE user_id = $1`,
      [created.id]);
    const user = (await findCmUserByEmail(email))!;
    const error = await runCmIdentityWrite((tx) => afterCmUserCreated(user, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_record_conflict');
    owned.push(user.id);
  });

  it('RED: a pending account with an entitled invitation aborts the settlement', async () => {
    const sub = await inviter(`owner-abort5-${RUN}@example.com`);
    const email = `abort5-${RUN}@example.com`;
    const pending = (await createTestUser({ email, role: 'editor', emailVerified: false,
      withWorkspace: false }));
    owned.push(pending.id);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'pending_admin_approval'
      WHERE user_id = $1`, [pending.id]);
    const invitationId = await issue(sub, email);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'pending_admin_approval' });
    await cmQuery(`UPDATE "cm_identity"."identity_account_profiles" SET email_verified = true WHERE user_id = $1`,
      [pending.id]);
    const user = (await findCmUserByEmail(email))!;
    const before = await kindsFor(invitationId);
    const error = await runCmIdentityWrite((tx) => afterCmUserCreated(user, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_record_conflict');
    expect(await kindsFor(invitationId)).toEqual(before);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'pending_admin_approval' });
  });

  it('RED: settlement without a bound write transaction throws instead of reading through the pool', async () => {
    const user = { id: 'ghost-subject', email: `ghost-${RUN}@example.com`, accountStatus: 'active',
      emailVerified: true, role: 'guest', displayName: null, approvalDueAt: null,
      createdAt: new Date(), updatedAt: new Date() };
    const error = await runCmIdentityRead((tx) => afterCmUserCreated(user as never, tx)).catch((e) => e);
    expect(error).toBeInstanceOf(IdentityCustodyErrorV1);
    expect((error as IdentityCustodyErrorV1).code).toBe('identity_transaction_unbound');
  });
});
