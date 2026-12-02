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
const COLUMNS = ['id', 'registry', 'email', 'issuer_iss', 'issuer_sub', 'client', 'locale',
  'tenant_id', 'workspace_id', 'role', 'state', 'consumed_by', 'enqueued_at', 'expires_at'];

type OfferRow = Record<string, unknown>;
const row = (overrides: OfferRow = {}): OfferRow => ({ id: randomUUID(), registry: 'platform',
  email: 'cedric@example.com', issuer_iss: 'https://auth.sent-tech.ca', issuer_sub: 'owner-1',
  client: 'pages-server', locale: 'fr', tenant_id: null, workspace_id: null, role: null,
  state: 'queued', consumed_by: null, enqueued_at: ENQUEUED, expires_at: EXPIRES, ...overrides });
const keyed = (i: number, overrides: OfferRow = {}): OfferRow =>
  row({ issuer_sub: `inviter-${i}`, email: `case-${i}@example.com`, ...overrides });
const insert = (r: OfferRow): Promise<unknown> => db.query(
  `INSERT INTO invite_offers (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})`,
  COLUMNS.map((c) => r[c]));

beforeAll(async () => {
  if (process.env.NODE_ENV !== 'test') throw new Error('Isolated test environment required');
  databaseName = `n7_offers_${randomUUID().replaceAll('-', '')}`;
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

describe('N7 invite_offers custody', () => {
  it('RED: accepts a platform row, a workspace row and a consumed grant', async () => {
    await insert(row());
    await insert(row({ registry: 'cm', tenant_id: 't1', workspace_id: 'w1', role: 'editor',
      issuer_sub: 'owner-2', email: 'dana@example.com' }));
    await insert(row({ state: 'granted', consumed_by: 'acct-1',
      issuer_sub: 'owner-3', email: 'erin@example.com' }));
  });

  it('RED: accepts a revoked and a second-inviter row for one address', async () => {
    await insert(row({ state: 'revoked', id: randomUUID() }));
    await insert(row({ issuer_sub: 'owner-4', id: randomUUID() }));
  });

  const refused: Array<{ name: string; overrides: OfferRow; seedBase?: boolean }> = [
    { name: 'duplicate queued invitation', overrides: {}, seedBase: true },
    { name: 'capitalised address', overrides: { email: 'Cedric@example.com' } },
    { name: 'platform row with a role', overrides: { role: 'viewer' } },
    { name: 'platform row with a workspace', overrides: { workspace_id: 'w1' } },
    { name: 'workspace row without workspace', overrides: { registry: 'cm', tenant_id: 't1', role: 'editor' } },
    { name: 'workspace row without role', overrides: { registry: 'cm', tenant_id: 't1', workspace_id: 'w1' } },
    { name: 'workspace row outside the role set', overrides: { registry: 'cm', tenant_id: 't1', workspace_id: 'w1', role: 'admin' } },
    { name: 'unknown state', overrides: { state: 'held' } },
    { name: 'unknown locale', overrides: { locale: 'de' } },
    { name: 'issuer with trailing slash', overrides: { issuer_iss: 'https://auth.sent-tech.ca/' } },
    { name: 'issuer outside http(s)', overrides: { issuer_iss: 'ftp://auth.sent-tech.ca' } },
    { name: 'expiry past enqueue plus 72 hours', overrides: { expires_at: '2026-12-04T00:00:00.000Z' } },
    { name: 'granted without consumer', overrides: { state: 'granted' } },
    { name: 'spaced address', overrides: { email: 'ced ric@example.com' } },
    { name: 'control character address', overrides: { email: 'ced\nric@example.com' } },
    { name: 'non-ascii address', overrides: { email: 'cédric@example.com' } },
    { name: 'unknown registry', overrides: { registry: 'partner' } },
  ];
  refused.forEach(({ name, overrides, seedBase }, index) => {
    it(`RED: refuses ${name}`, async () => {
      const i = 100 + index;
      if (seedBase) await insert(keyed(i));
      const err = await insert(keyed(i, overrides)).then(() => null, (e) => e);
      expect(err).not.toBeNull();
      expect(['23505', '23514']).toContain(err.code);
    });
  });
});
