import { createHash, randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';

import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { serviceClients } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { resolveOAuthServiceIssuer } from '../../src/routes/auth/oauth';
import { bindCmServiceClientTenant } from '../../src/services/identity/cm-service-clients';
import { createCmTenant } from '../../src/services/identity/cm-tenancy';
import { runCmIdentityRead, runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { cleanupTestUser, createTestUser } from '../utils/auth-helper';
import { cmQuery } from '../utils/cm-identity-test-store';

vi.mock('../../src/services/identity/cm-transaction', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/identity/cm-transaction')>();
  return { ...actual, runCmIdentityRead: vi.fn(actual.runCmIdentityRead),
    runCmIdentityWrite: vi.fn(actual.runCmIdentityWrite) };
});

const ISSUER = 'http://localhost:9197';
const RESOURCE = ISSUER;
const TOKEN_URL = `${ISSUER}/api/v1/oauth/token`;
const INVITE_URL = `${ISSUER}/api/v1/invitations`;
const CLIENT = 'test-invite-status';
const OTHER = 'test-invite-status-other';
const TENANT = 'test-invite-status-tenant';
const seedClient = async (client: string, secret: string, id: string): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: client,
    clientSecretHash: createHash('sha256').update(secret).digest('hex'), createdAt: new Date(), displayName: client,
    dpopBoundAccessTokens: false, id, resourceIndicators: [RESOURCE], revokedAt: null }).onConflictDoNothing();
};
const mint = async (client: string, secret: string): Promise<string> => {
  const response = await app.request(TOKEN_URL, { body: new URLSearchParams({ grant_type: 'client_credentials',
    resource: RESOURCE, scope: 'invitations:issue' }).toString(), headers: { authorization:
    `Basic ${Buffer.from(`${client}:${secret}`, 'utf8').toString('base64')}`,
    'content-type': 'application/x-www-form-urlencoded' }, method: 'POST' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};
const ISS = resolveOAuthServiceIssuer(new Request(INVITE_URL));
const RUN = randomUUID().slice(0, 8);
describe('N16 platform invitation status', () => {
  let token: string;
  let otherToken: string;
  let ownerId: string;
  const issue = async (email = `status-${RUN}@example.com`): Promise<string> => {
    const response = await app.request(INVITE_URL, { body: JSON.stringify(
      { email, inviter: { iss: ISS, sub: ownerId } }),
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': randomUUID(),
      'content-type': 'application/json' }, method: 'POST' });
    expect(response.status).toBe(202);
    return ((await response.json()) as { invitationId: string }).invitationId;
  };
  const get = (id: string, bearer: string) => app.request(`${INVITE_URL}/${id}`,
      { headers: { authorization: `Bearer ${bearer}` }, method: 'GET' });
  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-status' }); } catch {} }
    await seedClient(CLIENT, 'test-invite-status-secret-dev-only', 'test-invite-status-client');
    await seedClient(OTHER, 'test-invite-status-other-secret-dev-only', 'test-invite-status-other-client');
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, OTHER, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' },
      { clientId: OTHER, entryUrl: 'https://pages.example.com/invitations/{id}' }]);
    token = await mint(CLIENT, 'test-invite-status-secret-dev-only');
    otherToken = await mint(OTHER, 'test-invite-status-other-secret-dev-only');
    ownerId = (await createTestUser({ email: `owner-status-${RUN}@example.com`, role: 'editor',
      withWorkspace: false })).id;
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key IN ($1, $2)`,
      [`client-hour:${CLIENT}:${Math.floor(Date.now() / 3_600_000) * 3_600_000}`,
        `client-read:${CLIENT}:${Math.floor(Date.now() / 60_000) * 60_000}`]);
  });
  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    await cleanupTestUser(ownerId).catch(() => {});
    for (const client of [CLIENT, OTHER]) await db.delete(serviceClients).where(eq(serviceClients.clientId, client));
  });
  it('RED: an issued invitation reads back queued with its delivery', async () => {
    const invitationId = await issue();
    const response = await get(invitationId, token);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ invitationId, status: 'queued', delivery: 'queued',
      expiresAt: expect.any(String) });
  });
  it('RED: another client, an unknown id and a malformed id read 404', async () => {
    const invitationId = await issue();
    const foreign = await get(invitationId, otherToken);
    expect(foreign.status).toBe(404);
    expect(((await foreign.json()) as { error: { code: string } }).error.code).toBe('not_found');
    expect((await get(randomUUID(), token)).status).toBe(404);
    expect((await get('not-an-id', token)).status).toBe(404);
  });

  it('RED: foreign and unknown ids still consume the read quota', async () => {
    const invitationId = await issue();
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key LIKE $1`, ['client-read:%']);
    expect((await get(invitationId, otherToken)).status).toBe(404);
    expect((await get(randomUUID(), token)).status).toBe(404);
    // Each attempt counts under its own client's bucket: the foreign probe
    // under the probing client, the unknown id under the issuing client.
    const sumFor = async (client: string): Promise<number> => (await cmQuery<{ count: number }>(
      `SELECT count FROM public.invite_limits WHERE scope_key LIKE $1`, [`client-read:${client}:%`]))
      .reduce((sum, row) => sum + Number(row.count), 0);
    expect(await sumFor(OTHER)).toBe(1);
    expect(await sumFor(CLIENT)).toBe(1);
  });
  it('RED: the status read leg runs as a read transaction', async () => {
    // Own address: the recipient-day quota (5/day) is shared by every other
    // test in this file through the default address.
    const invitationId = await issue(`status-read-${RUN}@example.com`);
    vi.mocked(runCmIdentityWrite).mockClear();
    vi.mocked(runCmIdentityRead).mockClear();
    const response = await get(invitationId, token);
    expect(response.status).toBe(200);
    // The quota leg is the only serializable write; the pure status read
    // must not take the writer gate or serialization pressure.
    expect(runCmIdentityRead).toHaveBeenCalledTimes(1);
    expect(runCmIdentityWrite).toHaveBeenCalledTimes(1);
  });
  it('RED: a queued invitation past its expiry reads expired', async () => {
    const invitationId = await issue();
    await cmQuery(`UPDATE public.invite_offers SET enqueued_at = now() - make_interval(hours => 73),
      expires_at = now() - make_interval(hours => 1) WHERE id = $1`, [invitationId]);
    const response = await get(invitationId, token);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { status: string }).status).toBe('expired');
  });
  it('RED: the 301st read in a minute is refused', async () => {
    const invitationId = await issue();
    const bucket = Math.floor(Date.now() / 60_000) * 60_000;
    await cmQuery(`INSERT INTO public.invite_limits (scope_key, window_start, count) VALUES ($1, $2, 299)
      ON CONFLICT (scope_key) DO UPDATE SET count = 299`,
      [`client-read:${CLIENT}:${bucket}`, new Date(bucket).toISOString()]);
    expect((await get(invitationId, token)).status).toBe(200);
    const refused = await get(invitationId, token);
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
  });
});
