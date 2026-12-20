import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCommentsPgDriver, createDriverWithPool } from '../server/comments/driver.ts';
import type { CommentsPgPool, CommentsPgClient } from '../server/comments/driver.ts';

const fakePool = (client: CommentsPgClient, onControl?: (q: string[]) => void): CommentsPgPool => ({
  connect: async () => client,
  query: async (text: string) => { onControl?.([text]); return { rows: [] }; },
  end: async () => {},
});

const fakeClient = (query: CommentsPgClient['query']): CommentsPgClient & { queries: string[]; released: unknown } => {
  const c = { processID: 7, queries: [] as string[], released: undefined as unknown,
    query: async (text: string, values?: readonly unknown[]) => { c.queries.push(text); return query(text, values); },
    release: (destroy?: boolean) => { c.released = destroy ?? false; } };
  return c;
};

test('an expired deadline rolls back and releases the session', async () => {
  const cancels: string[] = [];
  const client = fakeClient(async () => { await new Promise((r) => setTimeout(r, 60)); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client, (q) => cancels.push(...q)));
  await assert.rejects(driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 10 }, (s) => s.execute({ text: 'SELECT 1', values: [] })), /deadline expired/);
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, true);
  assert.ok(cancels.some((q) => q.includes('pg_cancel_backend')));
});

test('a failed commit reports an unknown outcome', async () => {
  const client = fakeClient(async (text: string) => { if (text === 'COMMIT') throw new Error('connection lost'); return { rows: [] }; });
  const driver = createDriverWithPool(fakePool(client), () => fakePool(client));
  const error = await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 }, async () => 'ok').catch((e: unknown) => e);
  assert.equal((error as { phase?: string }).phase, 'commit');
  assert.equal((error as { outcome?: string }).outcome, 'unknown');
  assert.ok(client.queries.includes('ROLLBACK'));
  assert.equal(client.released, false);
});

test('live PostgreSQL 17 round-trip over DATABASE_URL', { skip: process.env.DATABASE_URL ? false : 'needs DATABASE_URL' }, async () => {
  const { driver, close } = createCommentsPgDriver(process.env.DATABASE_URL);
  try {
    const out = await driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 5000 }, (s) => s.execute({ text: 'SELECT 1 AS one', values: [] }));
    assert.equal(out.rows[0]?.['one'], 1);
  } finally { await close(); }
});
