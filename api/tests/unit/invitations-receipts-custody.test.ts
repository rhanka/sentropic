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
const OFFER_COLUMNS = ['id', 'registry', 'email', 'issuer_iss', 'issuer_sub', 'client',
  'locale', 'tenant_id', 'workspace_id', 'role', 'state', 'consumed_by', 'enqueued_at', 'expires_at'];

type Row = Record<string, unknown>;
const offer = (overrides: Row = {}): Row => ({ id: randomUUID(), registry: 'platform',
  email: 'cedric@example.com', issuer_iss: 'https://auth.sent-tech.ca', issuer_sub: 'owner-1',
  client: 'pages-server', locale: 'fr', tenant_id: null, workspace_id: null, role: null,
  state: 'queued', consumed_by: null, enqueued_at: ENQUEUED, expires_at: EXPIRES, ...overrides });
const insertOffer = (r: Row): Promise<unknown> => db.query(
  `INSERT INTO invite_offers (${OFFER_COLUMNS.join(', ')}) VALUES (${OFFER_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})`,
  OFFER_COLUMNS.map((c) => r[c]));
const insertReceipt = (r: Row): Promise<unknown> => db.query(
  `INSERT INTO invite_receipts (offer_id, issuer_iss, issuer_sub, idem_key, body_hash)
   VALUES ($1, $2, $3, $4, $5)`, [r.offer_id, r.issuer_iss, r.issuer_sub, r.idem_key, r.body_hash]);
const receipt = (overrides: Row = {}): Row => ({ offer_id: '', issuer_iss: 'https://auth.sent-tech.ca',
  issuer_sub: 'owner-1', idem_key: randomUUID(), body_hash: 'a'.repeat(64), ...overrides });

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Isolated test environment required');
  databaseName = `n8_receipts_${randomUUID().replaceAll('-', '')}`;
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

describe('N8 invite receipts keyed to their invitation', () => {
  it('RED: stores one receipt per invitation', async () => {
    const first = offer({ email: 'cedric@example.com' });
    const second = offer({ email: 'dana@example.com', issuer_sub: 'owner-2' });
    await insertOffer(first);
    await insertOffer(second);
    await insertReceipt(receipt({ offer_id: first.id }));
    await insertReceipt(receipt({ offer_id: second.id, issuer_sub: 'owner-2' }));
  });

  it('RED: refuses a receipt without its invitation', async () => {
    const err = await insertReceipt(receipt({ offer_id: randomUUID() })).then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe('23503');
  });

  it('RED: refuses a second receipt for one invitation', async () => {
    const host = offer({ email: 'erin@example.com', issuer_sub: 'owner-3' });
    await insertOffer(host);
    await insertReceipt(receipt({ offer_id: host.id, issuer_sub: 'owner-3' }));
    const err = await insertReceipt(receipt({ offer_id: host.id, issuer_sub: 'owner-3' }))
      .then(() => null, (e) => e);
    expect(err).not.toBeNull();
    expect(err.code).toBe('23505');
  });

  it('RED: refuses one inviter key twice and a short fingerprint', async () => {
    const one = offer({ email: 'fred@example.com', issuer_sub: 'owner-4' });
    const two = offer({ email: 'gina@example.com', issuer_sub: 'owner-4' });
    await insertOffer(one);
    await insertOffer(two);
    const key = randomUUID();
    await insertReceipt(receipt({ offer_id: one.id, issuer_sub: 'owner-4', idem_key: key }));
    const dup = await insertReceipt(receipt({ offer_id: two.id, issuer_sub: 'owner-4', idem_key: key }))
      .then(() => null, (e) => e);
    expect(dup).not.toBeNull();
    expect(dup.code).toBe('23505');
    const short = await insertReceipt(receipt({ offer_id: two.id, issuer_sub: 'owner-4', body_hash: 'abc' }))
      .then(() => null, (e) => e);
    expect(short).not.toBeNull();
    expect(short.code).toBe('23514');
  });
});
