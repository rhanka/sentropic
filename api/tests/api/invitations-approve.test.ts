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
import { findCmUserByEmail } from '../../src/services/identity/cm-users';
import { cleanupTestUser, createTestUser } from '../utils/auth-helper';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';

const BASE = resolveOAuthServiceIssuer();
const TOKEN_URL = `${BASE}/api/v1/oauth/token`;
const INVITE_URL = `${BASE}/api/v1/invitations`;
const CLIENT = 'test-invite-approve';
const SECRET = 'test-invite-approve-secret-dev-only';
const TENANT = 'test-invite-approve-tenant';
const RUN = randomUUID().slice(0, 8);

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Approve', dpopBoundAccessTokens: false, id: 'test-invite-approve-client',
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

describe('N24 approval at issue', () => {
  let token: string;
  const owned: string[] = [];

  const inviter = async (email: string): Promise<string> => {
    const id = (await createTestUser({ email, role: 'editor', withWorkspace: false })).id;
    owned.push(id);
    return id;
  };

  const issue = async (sub: string, email: string): Promise<{ invitationId: string; status: number; body: unknown }> => {
    const response = await app.request(INVITE_URL, { body: JSON.stringify(
      { email, inviter: { iss: ISS, sub } }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(),
      'content-type': 'application/json' }, method: 'POST' });
    return { invitationId: ((await response.clone().json()) as { invitationId: string }).invitationId,
      status: response.status, body: await response.json() };
  };

  const kindsFor = async (id: string): Promise<string[]> => (await cmQuery<{ kind: string }>(
    `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
    .map((e) => e.kind);

  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-approve' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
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

  it('RED: inviting a pending verified address approves it as guest with one audit', async () => {
    const sub = await inviter(`owner-approve-${RUN}@example.com`);
    const email = `approve-${RUN}@example.com`;
    await createTestUser({ email, role: 'editor', withWorkspace: false });
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'pending_admin_approval'
      WHERE user_id = $1`, [(await findCmUserByEmail(email))!.id]);
    const { invitationId, status, body } = await issue(sub, email);
    expect(status).toBe(202);
    expect(body).toEqual({ invitationId, status: 'queued', expiresAt: expect.any(String) });
    const user = (await findCmUserByEmail(email))!;
    expect(user).toMatchObject({ accountStatus: 'active', role: 'guest', approvedByUserId: sub });
    const events = await cmQuery<{ kind: string; actor_id: string | null; detail: string | null }>(
      `SELECT kind, actor_id, detail FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`,
      [user.id]);
    expect(events.map((e) => e.kind)).toEqual(['account.approved']);
    expect(events[0]).toMatchObject({ actor_id: sub,
      detail: JSON.stringify({ invitation: invitationId, client: CLIENT }) });
    expect((await cmQuery<{ state: string; consumed_by: string | null }>(
      `SELECT state, consumed_by FROM public.invite_offers WHERE id = $1`, [invitationId]))[0])
      .toMatchObject({ state: 'queued', consumed_by: user.id });
    owned.push(user.id);
  });

  it('RED: an unverified pending address is left alone and revokes normally', async () => {
    const sub = await inviter(`owner-unverified-${RUN}@example.com`);
    const email = `unverified-${RUN}@example.com`;
    const pending = await createTestUser({ email, role: 'editor', emailVerified: false, withWorkspace: false });
    owned.push(pending.id);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'pending_admin_approval'
      WHERE user_id = $1`, [pending.id]);
    const { invitationId, status } = await issue(sub, email);
    expect(status).toBe(202);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'pending_admin_approval', role: 'editor' });
    expect(await kindsFor(pending.id)).toEqual([]);
    expect((await cmQuery<{ state: string; consumed_by: string | null }>(
      `SELECT state, consumed_by FROM public.invite_offers WHERE id = $1`, [invitationId]))[0])
      .toMatchObject({ state: 'queued', consumed_by: pending.id });
    const revoked = await app.request(`${INVITE_URL}/${invitationId}`,
      { headers: { authorization: `Bearer ${token}` }, method: 'DELETE' });
    expect(revoked.status).toBe(204);
  });

  it('RED: a disabled account is never reactivated at issue', async () => {
    const sub = await inviter(`owner-disabled-${RUN}@example.com`);
    const email = `disabled-${RUN}@example.com`;
    const pending = await createTestUser({ email, role: 'editor', withWorkspace: false });
    owned.push(pending.id);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'disabled' WHERE user_id = $1`,
      [pending.id]);
    const { invitationId, status } = await issue(sub, email);
    expect(status).toBe(202);
    expect((await cmQuery<{ account_status: string; global_role: string }>(
      `SELECT account_status, global_role FROM "cm_identity"."identity_user_accounts" WHERE user_id = $1`,
      [pending.id]))[0]).toMatchObject({ account_status: 'disabled', global_role: 'editor' });
    expect((await cmQuery<{ state: string; consumed_by: string | null }>(
      `SELECT state, consumed_by FROM public.invite_offers WHERE id = $1`, [invitationId]))[0])
      .toMatchObject({ state: 'queued', consumed_by: pending.id });
    expect(await kindsFor(pending.id)).toEqual([]);
  });

  it('RED: an active editor is never demoted at issue', async () => {
    const sub = await inviter(`owner-active-${RUN}@example.com`);
    const email = `active-${RUN}@example.com`;
    const active = await createTestUser({ email, role: 'editor', withWorkspace: false });
    owned.push(active.id);
    await cmQuery(`UPDATE "cm_identity"."identity_user_accounts" SET account_status = 'active' WHERE user_id = $1`,
      [active.id]);
    const { invitationId, status } = await issue(sub, email);
    expect(status).toBe(202);
    expect(await findCmUserByEmail(email)).toMatchObject({ accountStatus: 'active', role: 'editor' });
    expect((await cmQuery<{ state: string; consumed_by: string | null }>(
      `SELECT state, consumed_by FROM public.invite_offers WHERE id = $1`, [invitationId]))[0])
      .toMatchObject({ state: 'queued', consumed_by: active.id });
    expect(await kindsFor(active.id)).toEqual([]);
  });
});
