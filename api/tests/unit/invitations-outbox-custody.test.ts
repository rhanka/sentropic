import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { Client, Pool, type PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const sourceUrl = process.env.DATABASE_URL!;
let admin: Client;
let pool: Pool;
let db: PoolClient;
let databaseName: string;

const ENQUEUED = '2026-11-30T00:00:00.000Z';
const EXPIRES = '2026-12-03T00:00:00.000Z';

type Row = Record<string, unknown>;
const OFFER_COLUMNS = ['id', 'registry', 'email', 'issuer_iss', 'issuer_sub', 'client', 'locale',
  'tenant_id', 'workspace_id', 'role', 'state', 'consumed_by', 'enqueued_at', 'expires_at'];
const offer = (overrides: Row = {}): Row => ({ id: randomUUID(), registry: 'platform',
  email: 'cedric@example.com', issuer_iss: 'https://auth.sent-tech.ca', issuer_sub: 'owner-1',
  client: 'pages-server', locale: 'fr', tenant_id: null, workspace_id: null, role: null,
  state: 'queued', consumed_by: null, enqueued_at: ENQUEUED, expires_at: EXPIRES, ...overrides });
const insertFullOffer = (r: Row): Promise<unknown> => db.query(
  `INSERT INTO invite_offers (${OFFER_COLUMNS.join(', ')}) VALUES (${OFFER_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})`,
  OFFER_COLUMNS.map((c) => r[c]));
const job = (overrides: Row = {}): Row => ({ offer_id: '', state: 'pending', attempts: 0,
  next_attempt_at: ENQUEUED, claim_owner: null, claim_version: 0, lease_until: null, ...overrides });

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Isolated test environment required');
  databaseName = `n9_outbox_${randomUUID().replaceAll('-', '')}`;
  admin = new Client({ connectionString: sourceUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}" TEMPLATE template0`);
  const url = new URL(sourceUrl);
  url.pathname = `/${databaseName}`;
  pool = new Pool({ connectionString: url.toString() });
  db = await pool.connect();
  const sql = readFileSync(new URL('../../drizzle/0050_invite_route_a1.sql', import.meta.url).pathname, 'utf8');
  for (const stmt of sql.split('--> statement-breakpoint')) {
    const trimmed = stmt.trim();
    if (trimmed) await db.query(trimmed);
  }
});

afterAll(async () => {
  db?.release();
  await pool?.end();
  if (admin) {
    if (databaseName) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`);
    await admin.end();
  }
});

describe('N9 invite outbox single job plus limits', () => {
  it('RED: stores one pending job per invitation and a counted quota', async () => {
    const host = offer();
    await insertFullOffer(host);
    const j = job({ offer_id: host.id });
    await db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at,
      claim_owner, claim_version, lease_until) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [j.offer_id, j.state, j.attempts, j.next_attempt_at, j.claim_owner, j.claim_version, j.lease_until]);
    await db.query(`INSERT INTO invite_limits (scope_key, window_start, count)
      VALUES ('actor:owner-1:hour:2026-11-30T00', $1, 1)`, [ENQUEUED]);
  });

  const refused: Array<{ name: string; make: (id: string) => Promise<unknown> }> = [
    { name: 'second mail job for one invitation',
      make: (id) => db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at)
        VALUES ($1, 'pending', 0, $2)`, [id, ENQUEUED]) },
    { name: 'job with unknown state',
      make: (id) => db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at)
        VALUES ($1, 'sending', 0, $2)`, [id, ENQUEUED]) },
    { name: 'job with a sixth attempt',
      make: (id) => db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at)
        VALUES ($1, 'pending', 6, $2)`, [id, ENQUEUED]) },
    { name: 'job with an ownerless lease',
      make: (id) => db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at,
        claim_owner, lease_until) VALUES ($1, 'pending', 0, $2, 'worker-1', NULL)`, [id, ENQUEUED]) },
  ];
  refused.forEach(({ name, make }, index) => {
    it(`RED: refuses ${name}`, async () => {
      const host = offer({ email: `job-${index}@example.com`, issuer_sub: `owner-job-${index}` });
      await insertFullOffer(host);
      if (name.startsWith('second')) {
        await db.query(`INSERT INTO invite_outbox (offer_id, state, attempts, next_attempt_at)
          VALUES ($1, 'pending', 0, $2)`, [host.id, ENQUEUED]);
      }
      const err = await make(host.id as string).then(() => null, (e) => e);
      expect(err).not.toBeNull();
      expect(['23505', '23514']).toContain(err.code);
    });
  });

  it('RED: refuses a quota row with a zero count', async () => {
    const err = await db.query(`INSERT INTO invite_limits (scope_key, window_start, count)
      VALUES ('actor:owner-9:hour:2026-11-30T00', $1, 0)`, [ENQUEUED]).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe('23514');
  });
});
