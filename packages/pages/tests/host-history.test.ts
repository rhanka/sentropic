import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { readReceipts, appendReceipt, type HostReceipt } from '../server/v1/migrations/host-history.ts';

const receipt = (id: string, order: number): HostReceipt => ({
  id, order, checksum: 'a'.repeat(64), appliedChecksum: 'a'.repeat(64),
  hostMigrationId: 'pages_app/0002_receipts.sql', hostChecksum: 'b'.repeat(64),
  schemaFingerprint: 'c'.repeat(64), status: 'complete', conversionState: 'not-required',
  dialect: 'postgresql', mode: 'transactional', fromVersion: order - 1, toVersion: order, requires: [],
});
const fakeSession = () => {
  const kept = new Map<string, HostReceipt>();
  return { execute: async ({ text, values }: { text: string; values: readonly unknown[] }) => {
    if (text.startsWith('SELECT')) return { rows: [...kept.values()].sort((a, b) => a.order - b.order).map((r) => ({ receipt: JSON.stringify(r) })) };
    const v = values as [string, number, string, string, string, string, string, string | null, number, number, string];
    if (kept.has(v[0])) throw new Error('duplicate key value violates unique constraint "migration_receipts_pkey"');
    kept.set(v[0], { id: v[0], order: v[1], checksum: v[2], appliedChecksum: v[3], hostMigrationId: v[4], hostChecksum: v[5], schemaFingerprint: v[6], status: 'complete', conversionState: 'not-required', dialect: 'postgresql', mode: 'transactional', fromVersion: v[8], toVersion: v[9], requires: JSON.parse(v[10]), schemaRole: v[7] } as HostReceipt);
    return { rows: [] };
  } };
};

test('receipts journal is keyed by asset id', () => {
  const ddl = readFileSync(new URL('../server/v1/migrations/0002_receipts.sql', import.meta.url), 'utf8');
  assert.match(ddl, /id TEXT PRIMARY KEY/);
  assert.match(ddl, /migration_receipts/);
});

test('reads an empty history', async () => {
  assert.deepEqual(await readReceipts(fakeSession()), []);
});

test('appends in order', async () => {
  const db = fakeSession();
  await appendReceipt(db, receipt('b', 2));
  await appendReceipt(db, receipt('a', 1));
  assert.deepEqual((await readReceipts(db)).map((r) => r.id), ['a', 'b']);
});

test('refuses a second receipt for one asset', async () => {
  const db = fakeSession();
  await appendReceipt(db, receipt('a', 1));
  await assert.rejects(appendReceipt(db, receipt('a', 1)), /duplicate key/);
});
