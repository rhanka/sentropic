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
import { pool } from '../../src/db/client';
import { CmConcurrentWriteRetry, runCmIdentityWrite } from '../../src/services/identity/cm-transaction';
import { reserveInviteQuota } from '../../src/services/identity/cm-invite-quotas';
import { cleanupTestUser, createTestUser } from '../utils/auth-helper';
import { cmQuery, cmTable } from '../utils/cm-identity-test-store';

const ISSUER = 'http://localhost:9197';
const RESOURCE = ISSUER;
const TOKEN_URL = `${ISSUER}/api/v1/oauth/token`;
const INVITE_URL = `${ISSUER}/api/v1/invitations`;
const CLIENT = 'test-invite-quotas';
const SECRET = 'test-invite-quotas-secret-dev-only';
const TENANT = 'test-invite-quotas-tenant';

const seedClient = async (): Promise<void> => {
  await db.insert(serviceClients).values({ allowedScopes: ['invitations:issue'], clientId: CLIENT,
    clientSecretHash: createHash('sha256').update(SECRET).digest('hex'), createdAt: new Date(),
    displayName: 'Invite Quotas', dpopBoundAccessTokens: false, id: 'test-invite-quotas-client',
    resourceIndicators: [RESOURCE], revokedAt: null }).onConflictDoNothing();
};

const mint = async (): Promise<string> => {
  const response = await app.request(TOKEN_URL, { body: new URLSearchParams(
    { grant_type: 'client_credentials', resource: RESOURCE, scope: 'invitations:issue' }).toString(),
    headers: { authorization: `Basic ${Buffer.from(`${CLIENT}:${SECRET}`, 'utf8').toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded' }, method: 'POST' });
  expect(response.status).toBe(200);
  return ((await response.json()) as { access_token: string }).access_token;
};

const post = (token: string, body: unknown, key: string) => app.request(INVITE_URL, { body: JSON.stringify(body),
  headers: { authorization: `Bearer ${token}`, 'idempotency-key': key, 'content-type': 'application/json' }, method: 'POST' });

const ISS = resolveOAuthServiceIssuer(new Request(INVITE_URL));
const bodyFor = (sub: string, email: string) => ({ email, inviter: { iss: ISS, sub } });
/** Per-run address nonce: recipient quotas persist on the shared test database,
 * so fixed addresses would exhaust their day bucket across runs. */
const RUN = randomUUID().slice(0, 8);
const addr = (name: string): string => `${name}-${RUN}@example.com`;

describe('N15 platform quotas', () => {
  let token: string;
  const owned: string[] = [];

  beforeEach(async () => {
    const jwks = createJwksAdapter();
    if (!(await jwks.getActiveKey())) { try { await jwks.generateAndStoreNewKey({ kid: 'invite-quotas' }); } catch {} }
    await seedClient();
    await createCmTenant({ tenantId: TENANT, slug: TENANT, status: 'active' }).catch(() => {});
    await runCmIdentityWrite((tx) => bindCmServiceClientTenant(tx, CLIENT, TENANT));
    process.env.INVITE_PRODUCT_BINDINGS_JSON = JSON.stringify([
      { clientId: CLIENT, entryUrl: 'https://pages.sent-tech.ca/invitations/{id}' }]);
    token = await mint();
    const bucket = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`,
      [`client-hour:${CLIENT}:${bucket}`]);
  });

  afterEach(async () => {
    delete process.env.INVITE_PRODUCT_BINDINGS_JSON;
    for (const id of owned.splice(0)) await cleanupTestUser(id).catch(() => {});
    await db.delete(serviceClients).where(eq(serviceClients.clientId, CLIENT));
    await cmQuery(`DELETE FROM ${cmTable('cm_service_clients')} WHERE client_id = $1`, [CLIENT]).catch(() => {});
  });

  const inviter = async (email: string): Promise<string> => {
    const id = (await createTestUser({ email, role: 'editor', withWorkspace: false })).id;
    owned.push(id);
    return id;
  };

  it('RED: the 11th issue per inviter and hour is refused', async () => {
    const sub = await inviter('inviter-hour@example.com');
    for (let i = 0; i < 10; i += 1) {
      const response = await post(token, bodyFor(sub, addr(`hour-${i}`)), randomUUID());
      expect(response.status).toBe(202);
    }
    const refused = await post(token, bodyFor(sub, addr('hour-10')), randomUUID());
    expect(refused.status).toBe(429);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('RED: the 4th issue per pair and day is refused', async () => {
    const sub = await inviter('pair-day@example.com');
    for (let i = 0; i < 3; i += 1) {
      const response = await post(token, bodyFor(sub, addr('pair-target')), randomUUID());
      expect(response.status).toBe(202);
    }
    const refused = await post(token, bodyFor(sub, addr('pair-target')), randomUUID());
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  it('RED: the 6th issue per recipient and day across inviters is refused', async () => {
    const first = await inviter('recipient-a@example.com');
    const second = await inviter('recipient-b@example.com');
    for (let i = 0; i < 3; i += 1) {
      expect((await post(token, bodyFor(first, addr('shared-target')), randomUUID())).status).toBe(202);
    }
    for (let i = 0; i < 2; i += 1) {
      expect((await post(token, bodyFor(second, addr('shared-target')), randomUUID())).status).toBe(202);
    }
    const refused = await post(token, bodyFor(second, addr('shared-target')), randomUUID());
    expect(refused.status).toBe(429);
  });

  it('RED: overlapping first touches of one quota scope converge on real Postgres', async () => {
    const nowMs = Date.now();
    const hour = Math.floor(nowMs / 3_600_000) * 3_600_000;
    const scope = `race-first-touch-${RUN}:${hour}`;
    await cmQuery(`DELETE FROM public.invite_limits WHERE scope_key = $1`, [scope]);
    // Two serializable transactions opened up front: both snapshots predate
    // both inserts, so the loser's first-touch INSERT always collides on real
    // Postgres, whatever the scheduling. The winner stays uncommitted while
    // the loser runs, which also proves the loser never sees a half row.
    // The loser then converges through the same retry the route runs: a fresh
    // transaction after a rollback, up to three attempts.
    const first = await pool.connect();
    const second = await pool.connect();
    const reserveOn = (client: typeof first) => reserveInviteQuota(
      (text: string, values: unknown[]) => client.query(text, values),
      scope, hour, hour + 3_600_000, 10, nowMs);
    const isRetryable = (error: unknown): boolean => error instanceof CmConcurrentWriteRetry
      || (typeof error === 'object' && error !== null && 'code' in error
        && ((error as { code: unknown }).code === '40001'
          || (error as { code: unknown }).code === '40P01'));
    const converge = async (client: typeof first): Promise<void> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        try {
          await reserveOn(client);
          await client.query('COMMIT');
          return;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          if (!isRetryable(error) || attempt === 2) throw error;
        }
      }
    };
    try {
      await first.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await second.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      await reserveOn(first);
      const loserPid = (await second.query('SELECT pg_backend_pid() AS pid')).rows[0].pid as number;
      let settled = false;
      const loser = reserveOn(second).then(
        () => { settled = true; return 'ok' as const; },
        (error) => { settled = true; return error; });
      // Let the loser reach its colliding INSERT before the winner commits:
      // only a blocked loser proves the snapshots really overlapped. An
      // instant serialization abort settles the loser with no wait instead.
      for (let waited = 0; waited < 50 && !settled; waited += 1) {
        const waiting = await cmQuery<{ waiting: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type IS NOT NULL) AS waiting`,
          [loserPid]);
        if (waiting[0]?.waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      await first.query('COMMIT');
      const outcome = await loser;
      // The colliding loser never succeeds on its stale snapshot: it reports
      // the serialization abort or the concurrent-write signal, never a row.
      expect(typeof outcome === 'string' ? outcome : 'error').toBe('error');
      await second.query('ROLLBACK').catch(() => {});
      await converge(second);
    } finally {
      // Never hand a mid-transaction connection back to the pool: the next
      // borrower would inherit its snapshot and locks.
      await first.query('ROLLBACK').catch(() => {});
      await second.query('ROLLBACK').catch(() => {});
      first.release();
      second.release();
    }
    expect((await cmQuery<{ count: number }>(
      `SELECT count FROM public.invite_limits WHERE scope_key = $1`, [scope]))[0]?.count).toBe(2);
  });

  it('RED: parallel issues do not overspend the inviter quota', async () => {
    const sub = await inviter('parallel-quota@example.com');
    const outcomes = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      post(token, bodyFor(sub, addr(`parallel-${i}`)), randomUUID())));
    expect(outcomes.map((r) => r.status)).toEqual(Array(10).fill(202));
    const refused = await post(token, bodyFor(sub, addr('parallel-10')), randomUUID());
    expect(refused.status).toBe(429);
  });

  it('should enforce each inviter cap during parallel issues for the same client', async () => {
    const inviters = [await inviter('burst-a@example.com'), await inviter('burst-b@example.com'),
      await inviter('burst-c@example.com')];
    const batches = await Promise.all(inviters.map((sub, index) =>
      Promise.all(Array.from({ length: 11 }, (_, i) =>
        post(token, bodyFor(sub, addr(`burst-${index}-${i}`)), randomUUID())))));
    for (const outcomes of batches) {
      expect(outcomes.map((r) => r.status).sort((a, b) => a - b)).toEqual([...Array(10).fill(202), 429]);
    }
    const offers = await cmQuery<{ count: number }>(
      'SELECT count(*)::int AS count FROM public.invite_offers WHERE issuer_sub = ANY($1) GROUP BY issuer_sub',
      [inviters]);
    expect(offers.map((row) => row.count)).toEqual([10, 10, 10]);
  });

  it('RED: the 101st issue per client and hour is refused and keys hold no address', async () => {
    const bucket = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    await cmQuery(`INSERT INTO public.invite_limits (scope_key, window_start, count)
      VALUES ($1, $2, 99) ON CONFLICT (scope_key) DO UPDATE SET count = 99`,
      [`client-hour:${CLIENT}:${bucket}`, new Date(bucket).toISOString()]);
    const sub = await inviter('client-quota@example.com');
    const last = await post(token, bodyFor(sub, addr('client-99')), randomUUID());
    expect(last.status).toBe(202);
    const refused = await post(token, bodyFor(sub, addr('client-100')), randomUUID());
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    const keys = await cmQuery<{ scope_key: string }>(`SELECT scope_key FROM public.invite_limits`);
    expect(keys.length).toBeGreaterThan(0);
    for (const { scope_key } of keys) expect(scope_key).not.toContain('@');
  });
});
