import { createHash } from 'node:crypto';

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
const RESOURCE = ISSUER;
const TOKEN_URL = `${ISSUER}/api/v1/oauth/token`;
const INVITE_URL = `${ISSUER}/api/v1/invitations`;
const CLIENT = 'test-invite-issue';
const SECRET = 'test-invite-issue-secret-dev-only';
const TENANT = 'test-invite-issue-tenant';
const KEY = '0196a2f0-0000-7000-8000-0000000000a1';
const KEY2 = '0196a2f0-0000-7000-8000-0000000000a2';

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({
    allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Issue', dpopBoundAccessTokens: false, id: 'test-invite-issue-client',
    resourceIndicators: [RESOURCE], revokedAt: null,
  }).onConflictDoNothing();
};

const mint = async (): Promise<string> => {
  const response = await app.request(TOKEN_URL, {
    body: new URLSearchParams({ grant_type: 'client_credentials', resource: RESOURCE, scope: 'invitations:issue' }).toString(),
    headers: { authorization: `Basic ${Buffer.from(`${CLIENT}:${SECRET}`, 'utf8').toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded' },
    method: 'POST',
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};

const post = (token: string, body: unknown, key: string, contentType = 'application/json') =>
  app.request(INVITE_URL, { body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key, 'content-type': contentType },
    method: 'POST' });

const ISS = resolveOAuthServiceIssuer(new Request(INVITE_URL));
const bodyFor = (sub: string, email = 'cedric@example.com') =>
  ({ email, inviter: { iss: ISS, sub } });

/** Quotas persist across runs on the shared test database; every N14 issue
 * must start from an empty bucket, or N15 refusals leak into this file. */
const resetQuotas = async (): Promise<void> => {
  const day = new Date();
  const dayStart = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
  const bucket = Math.floor(Date.now() / 3_600_000) * 3_600_000;
  await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`, [`client-hour:${CLIENT}:${bucket}`]);
  for (const email of ['cedric@example.com', 'other@example.com']) {
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`,
      [`recipient-day:${createHash('sha256').update(email).digest('hex')}:${dayStart}`]);
  }
};

const auditFor = (invitationId: string) => cmQuery<{ kind: string; actor_id: string; subject_id: string; detail: string }>(
  `SELECT kind, actor_id, subject_id, detail FROM ${cmTable('cm_identity_audit_events')} WHERE subject_id = $1 ORDER BY at`,
  [invitationId]);

describe('N14 idempotent platform issue', () => {
  let token: string;
  let ownerId: string;

  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-issue' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
    token = await mint();
    ownerId = (await createTestUser({ email: 'owner-issue@example.com', role: 'editor', withWorkspace: false })).id;
    await resetQuotas();
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    await cleanupTestUser(ownerId).catch(() => {});
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id = $1`, [CLIENT]);
  });

  it('RED: a valid call is 202 with a queued invitation', async () => {
    const response = await post(token, bodyFor(ownerId), KEY);
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const created = (await response.json()) as { invitationId: string; status: string; expiresAt: string };
    expect(created.status).toBe('queued');
    expect(Date.parse(created.expiresAt) - Date.now()).toBeGreaterThan(71 * 3600 * 1000);
    const events = await auditFor(created.invitationId);
    expect(events.map((e) => e.kind)).toEqual(['invitation.issued']);
    expect(events[0].actor_id).toBe(ownerId);
    expect(events[0].detail).toContain(CLIENT);
    expect(events[0].detail).not.toContain('cedric@example.com');
  });

  it('RED: the same key and body replays the original 202', async () => {
    const first = (await (await post(token, bodyFor(ownerId), KEY)).json()) as { invitationId: string };
    const replay = await post(token, bodyFor(ownerId), KEY);
    expect(replay.status).toBe(202);
    expect(((await replay.json()) as { invitationId: string }).invitationId).toBe(first.invitationId);
  });

  it('RED: a changed body under one key conflicts', async () => {
    await post(token, bodyFor(ownerId), KEY);
    const conflict = await post(token, bodyFor(ownerId, 'other@example.com'), KEY);
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe('idempotency_conflict');
  });

  it('RED: a fresh key supersedes the queued invitation', async () => {
    const first = (await (await post(token, bodyFor(ownerId), KEY)).json()) as { invitationId: string };
    const second = await post(token, bodyFor(ownerId), KEY2);
    expect(second.status).toBe(202);
    const invitationId = ((await second.json()) as { invitationId: string }).invitationId;
    expect(invitationId).not.toBe(first.invitationId);
    const kinds = (await auditFor(first.invitationId)).map((e) => e.kind);
    expect(kinds).toContain('invitation.issued');
    expect(kinds).toContain('invitation.revoked');
  });

  it('RED: unknown and guest inviters are forbidden', async () => {
    const ghost = await post(token, bodyFor('ghost-1'), KEY);
    expect(ghost.status).toBe(403);
    const guestId = (await createTestUser({ email: 'guest-issue@example.com', role: 'guest', withWorkspace: false })).id;
    try {
      const guest = await post(token, bodyFor(guestId), KEY2);
      expect(guest.status).toBe(403);
    } finally { await cleanupTestUser(guestId).catch(() => {}); }
  });

  it('RED: missing key, extra field and non-JSON content are refused', async () => {
    const noKey = await app.request(INVITE_URL, { body: JSON.stringify(bodyFor(ownerId)),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, method: 'POST' });
    expect(noKey.status).toBe(400);
    const extra = await post(token, { ...bodyFor(ownerId), extra: 1 }, KEY2);
    expect(extra.status).toBe(400);
    const text = await post(token, 'email=cedric@example.com', KEY2, 'text/plain');
    expect(text.status).toBe(415);
  });
});
