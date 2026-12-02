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
import { cleanupTestUser, createTestUser } from '../utils/auth-helper';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';

const ISSUER = 'http://localhost:9197';
const INVITE_URL = `${ISSUER}/api/v1/invitations`;
const CLIENT = 'test-invite-revoke';
const OTHER = 'test-invite-revoke-other';
const TENANT = 'test-invite-revoke-tenant';
const seedClient = async (client: string, secret: string, id: string): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: client,
    clientSecretHash: createHash('sha256').update(secret).digest('hex'), createdAt: new Date(), displayName: client,
    dpopBoundAccessTokens: false, id, resourceIndicators: [ISSUER], revokedAt: null }).onConflictDoNothing();
};
const mint = async (client: string, secret: string): Promise<string> => {
  const response = await app.request(`${ISSUER}/api/v1/oauth/token`, { body: new URLSearchParams(
    { grant_type: 'client_credentials', resource: ISSUER, scope: 'invitations:issue' }).toString(),
    headers: { authorization: `Basic ${Buffer.from(`${client}:${secret}`, 'utf8').toString('base64')}`,
    'content-type': 'application/x-www-form-urlencoded' }, method: 'POST' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};
const ISS = resolveOAuthServiceIssuer(new Request(INVITE_URL));
const RUN = randomUUID().slice(0, 8);
describe('N17 platform invitation revoke', () => {
  let token: string;
  let otherToken: string;
  let ownerId: string;
  const issue = async (tag: string): Promise<string> => {
    const response = await app.request(INVITE_URL, { body: JSON.stringify(
      { email: `revoke-${tag}-${RUN}@example.com`, inviter: { iss: ISS, sub: ownerId } }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(),
      'content-type': 'application/json' }, method: 'POST' });
    expect(response.status).toBe(202);
    return ((await response.json()) as { invitationId: string }).invitationId;
  };
  const revoke = (id: string, bearer: string) => app.request(`${INVITE_URL}/${id}`,
    { headers: { authorization: `Bearer ${bearer}` }, method: 'DELETE' });
  const kindsFor = async (id: string): Promise<string[]> => (await cmQuery<{ kind: string }>(
    `SELECT kind FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`, [id]))
    .map((e) => e.kind);
  const outboxOf = async (id: string): Promise<string | null> => (await cmQuery<{ state: string }>(
    `SELECT state FROM public.invite_outbox WHERE offer_id = $1`, [id]))[0]?.state ?? null;
  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-revoke' }); } catch {} }
    await seedClient(CLIENT, 'test-invite-revoke-secret-dev-only', 'test-invite-revoke-client');
    await seedClient(OTHER, 'test-invite-revoke-other-secret-dev-only', 'test-invite-revoke-other-client');
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, OTHER, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' },
      { clientId: OTHER, entryUrl: 'https://pages.example.com/invitations/{id}' }]);
    token = await mint(CLIENT, 'test-invite-revoke-secret-dev-only');
    otherToken = await mint(OTHER, 'test-invite-revoke-other-secret-dev-only');
    ownerId = (await createTestUser({ email: `owner-revoke-${RUN}@example.com`, role: 'editor',
      withWorkspace: false })).id;
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    for (const key of [`client-hour:${CLIENT}:${hour}`, `client-revoke:${CLIENT}:${hour}`]) {
      await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`, [key]);
    }
  });
  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    await cleanupTestUser(ownerId).catch(() => {});
    for (const client of [CLIENT, OTHER]) await db.delete(serviceClients).where(eq(serviceClients.clientId, client));
  });
  it('RED: revoking a queued invitation answers 204 and cancels its mail job', async () => {
    const invitationId = await issue('a');
    expect(await outboxOf(invitationId)).toBe('pending');
    const response = await revoke(invitationId, token);
    expect(response.status).toBe(204);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await outboxOf(invitationId)).toBe('cancelled');
    expect(await kindsFor(invitationId)).toEqual(['invitation.issued', 'invitation.revoked']);
    const read = await app.request(`${INVITE_URL}/${invitationId}`,
      { headers: { authorization: `Bearer ${token}` }, method: 'GET' });
    expect(((await read.json()) as { status: string }).status).toBe('revoked');
  });
  it('RED: another client, an unknown id and a malformed id revoke 404', async () => {
    const invitationId = await issue('b');
    expect((await revoke(invitationId, otherToken)).status).toBe(404);
    expect((await revoke(randomUUID(), token)).status).toBe(404);
    expect((await revoke('not-an-id', token)).status).toBe(404);
  });

  it('RED: foreign and unknown ids still consume the revoke quota', async () => {
    const invitationId = await issue('counted');
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key LIKE $1`, ['client-revoke:%']);
    expect((await revoke(invitationId, otherToken)).status).toBe(404);
    expect((await revoke(randomUUID(), token)).status).toBe(404);
    // Each attempt counts under its own client's bucket: the foreign probe
    // under the probing client, the unknown id under the issuing client.
    const sumFor = async (client: string): Promise<number> => (await cmQuery<{ count: number }>(
      `SELECT count FROM public.invite_limits WHERE scope_key LIKE $1`, [`client-revoke:${client}:%`]))
      .reduce((sum, row) => sum + Number(row.count), 0);
    expect(await sumFor(OTHER)).toBe(1);
    expect(await sumFor(CLIENT)).toBe(1);
  });
  it('RED: revoking a granted invitation answers 409 and keeps it granted', async () => {
    const invitationId = await issue('c');
    await cmQuery(`UPDATE public.invite_offers SET state = 'granted', consumed_by = $2 WHERE id = $1`,
      [invitationId, ownerId]);
    const response = await revoke(invitationId, token);
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe('grant_committed');
  });
  it('RED: revoking an ended invitation still answers 204', async () => {
    const revoked = await issue('d1');
    expect((await revoke(revoked, token)).status).toBe(204);
    expect((await revoke(revoked, token)).status).toBe(204);
    const declined = await issue('d2');
    await cmQuery(`UPDATE public.invite_offers SET state = 'declined' WHERE id = $1`, [declined]);
    expect((await revoke(declined, token)).status).toBe(204);
    expect(await kindsFor(declined)).toEqual(['invitation.issued']);
  });
  it('RED: the 101st revoke in an hour is refused', async () => {
    const invitationId = await issue('e');
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await cmQuery(`INSERT INTO public.invite_limits (scope_key, window_start, count)
      VALUES ($1, $2, 99) ON CONFLICT (scope_key) DO UPDATE SET count = 99`,
      [`client-revoke:${CLIENT}:${hour}`, new Date(hour).toISOString()]);
    expect((await revoke(invitationId, token)).status).toBe(204);
    const refused = await revoke(invitationId, token);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });
});
