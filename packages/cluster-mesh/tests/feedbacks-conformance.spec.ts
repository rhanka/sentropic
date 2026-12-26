import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createMemoryFeedbacksStorage } from '../src/feedbacks/memory.js';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../src/feedbacks/postgres.js';
import { encodeFeedbackCursor } from '../src/feedbacks/paging.js';
import type { FeedbacksStorage } from '../src/feedbacks/storage.js';
import type { FeedbackTarget } from '../src/feedbacks/contract.js';

const chess: FeedbackTarget = { app: 'stp-games', kind: 'game', id: 'chess' };
const otherApp: FeedbackTarget = { app: 'keynote', kind: 'game', id: 'chess' };
const one = '2026-12-22T22:00:00.000Z';
const two = '2026-12-22T22:01:00.000Z';
const three = '2026-12-22T22:02:00.000Z';
const MODERATOR = { app: chess.app, expectedRevision: 1, actor: { kind: 'human', ref: 'mod-user', isModerator: true } } as const;

/**
 * Both adapters run the same suite. PostgreSQL gets a fresh schema per test.
 */
export const runFeedbacksStorageConformance = (label: string, make: () => FeedbacksStorage): void => {
  describe(`feedbacks storage conformance (${label})`, () => {
    it.each(['since', 'until'])('rejects noncanonical %s at the storage boundary', async (bound) => {
      const storage = make();
      for (const value of ['0000-01-01T00:00:00.000Z', '2026-12-22T22:00:00Z', '2026-12-22T23:00:00.000+01:00']) {
        await expect(storage.listRatings({ app: chess.app, [bound]: value }, { limit: 1, cursor: null }))
          .rejects.toMatchObject({ code: 'invalid_target', status: 400 });
      }
    });

    it('keeps one rating per account and target and aggregates ratings only', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 3 }, one);
      await storage.put({ target: chess, accountId: 'a1', stars: 4 }, two);
      expect(await storage.aggregate(chess)).toEqual({ target: chess, count: 2, average: 3.5 });
      expect((await storage.getOwn(chess, 'a1'))?.stars).toBe(4);
    });

    it('isolates two apps and two accounts', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      await storage.put({ target: otherApp, accountId: 'a1', stars: 1 }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 2 }, one);
      expect(await storage.aggregate(chess)).toEqual({ target: chess, count: 2, average: 3.5 });
      expect(await storage.aggregate(otherApp)).toEqual({ target: otherApp, count: 1, average: 1 });
      expect(await storage.getOwn(otherApp, 'a2')).toBeNull();
    });

    it('holds one row under concurrent double rating', async () => {
      const storage = make();
      await Promise.all([
        storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one),
        storage.put({ target: chess, accountId: 'a1', stars: 2 }, one),
      ]);
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1 });
      const own = await storage.getOwn(chess, 'a1');
      expect(own?.text).toBe('Great');
      expect(own?.textState).toBe('received');
    });

    it('sends a changed text back to received and keeps an unchanged one approved', async () => {
      const storage = make();
      const first = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      await storage.decideByReference(first.reference, 'approved', one, MODERATOR);
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, two);
      expect((await storage.getOwn(chess, 'a1'))?.textState).toBe('approved');
      await storage.put({ target: chess, accountId: 'a1', stars: 4, text: 'Changed' }, three);
      const own = await storage.getOwn(chess, 'a1');
      expect(own?.text).toBe('Changed');
      expect(own?.textState).toBe('received');
      expect((await storage.listApproved(chess, { limit: 20, cursor: null })).items).toEqual([]);
    });

    it('shows no author in approved texts and paginates with a cursor', async () => {
      const storage = make();
      for (const [accountId, stars, at] of [
        ['a1', 5, one],
        ['a2', 4, two],
        ['a3', 3, three],
      ] as const) {
        const rating = await storage.put({ target: chess, accountId, stars, text: `text-${accountId}` }, at);
        await storage.decideByReference(rating.reference, 'approved', at, MODERATOR);
      }
      const first = await storage.listApproved(chess, { limit: 2, cursor: null });
      expect(first.items.map((item) => item.text)).toEqual(['text-a3', 'text-a2']);
      expect(first.nextCursor).not.toBeNull();
      for (const item of first.items) {
        expect(item).not.toHaveProperty('accountId');
        expect(item).not.toHaveProperty('accountRef');
        expect(item).not.toHaveProperty('reference');
      }
      const second = await storage.listApproved(chess, { limit: 2, cursor: first.nextCursor });
      expect(second.items.map((item) => item.text)).toEqual(['text-a1']);
      expect(second.nextCursor).toBeNull();
    });

    it('lists received texts for moderation only, with the random rating reference', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 4 }, one);
      const page = await storage.listForModeration(chess, 'received', { limit: 20, cursor: null });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({ text: 'Great', textState: 'received', revision: 1 });
      expect(page.items[0]).not.toHaveProperty('accountId');
      expect(page.items[0]).not.toHaveProperty('accountRef');
      expect(page.items[0]?.reference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(page.items[0]?.reference).toBe((await storage.getOwn(chess, 'a1'))?.reference);
      expect(await storage.targetOfReference(page.items[0]?.reference as string)).toEqual(chess);
    });

    it('keeps one random reference across changes and renews it after a withdrawal', async () => {
      const storage = make();
      const first = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      const other = await storage.put({ target: chess, accountId: 'a2', stars: 4, text: 'Good' }, one);
      expect(first.reference).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(other.reference).not.toBe(first.reference);
      expect(first).not.toHaveProperty('accountId');
      const changed = await storage.put({ target: chess, accountId: 'a1', stars: 3, text: 'Changed' }, two);
      expect(changed.reference).toBe(first.reference);
      expect(await storage.withdraw(chess, 'a1')).toBe(true);
      const renewed = await storage.put({ target: chess, accountId: 'a1', stars: 2 }, three);
      expect(renewed.reference).not.toBe(first.reference);
    });

    it('refuses a decision on a rating without a text', async () => {
      const storage = make();
      await storage.put({ target: chess, accountId: 'a1', stars: 5 }, one);
      expect(await storage.decide(chess, 'a1', 'approved', two, MODERATOR)).toBeNull();
      expect(await storage.decide(chess, 'nobody', 'approved', two, MODERATOR)).toBeNull();
    });

    it('withdraws only the own rating and its decisions', async () => {
      const storage = make();
      const mine = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
      const other = await storage.put({ target: chess, accountId: 'a2', stars: 3, text: 'theirs' }, one);
      await storage.decideByReference(mine.reference, 'approved', two, MODERATOR);
      await storage.decideByReference(other.reference, 'approved', two, MODERATOR);
      expect(await storage.withdraw(chess, 'a1')).toBe(true);
      expect(await storage.withdraw(chess, 'a1')).toBe(false);
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1, average: 3 });
      const log = await storage.listDecisions({ app: chess.app }, { limit: 20, cursor: null });
      expect(log.items.map((item) => item.reference)).toEqual([other.reference]);
    });

    it('leaves no decision when moderation races a withdrawal', async () => {
      const storage = make();
      const rating = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
      const [decision, withdrawal] = await Promise.allSettled([
        storage.decideByReference(rating.reference, 'approved', two, MODERATOR),
        storage.withdraw(chess, 'a1'),
      ]);
      expect(withdrawal).toEqual({ status: 'fulfilled', value: true });
      if (decision.status === 'rejected') expect(decision.reason).toMatchObject({ code: 'stale_revision' });
      expect(await storage.getOwn(chess, 'a1')).toBeNull();
      const log = await storage.listDecisions({ app: chess.app }, { limit: 20, cursor: null });
      expect(log.items).toEqual([]);
    });

    it('exports and erases ratings and author decisions in just the requested app', async () => {
      const storage = make();
      const mine = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
      const outside = await storage.put({ target: otherApp, accountId: 'a1', stars: 4, text: 'outside' }, one);
      await storage.put({ target: chess, accountId: 'a2', stars: 3, text: 'theirs' }, one);
      await storage.decideByReference(mine.reference, 'approved', two, MODERATOR);
      await storage.decideByReference(outside.reference, 'approved', two, { ...MODERATOR, app: otherApp.app });
      const exported = await storage.listOwn(chess.app, 'a1');
      expect(exported).toMatchObject([{ reference: mine.reference, textState: 'approved' }]);
      expect(exported[0]).not.toHaveProperty('accountId');
      expect(await storage.eraseAccount('a1', chess.app)).toBe(1);
      expect(await storage.eraseAccount('a1', chess.app)).toBe(0);
      expect(await storage.getOwn(chess, 'a1')).toBeNull();
      const page = { limit: 20, cursor: null };
      expect((await storage.listDecisions({ app: chess.app }, page)).items).toEqual([]);
      expect((await storage.listDecisions({ app: otherApp.app }, page)).items).toMatchObject([{ reference: outside.reference }]);
      expect(await storage.aggregate(otherApp)).toMatchObject({ count: 1, average: 4 });
      expect(await storage.aggregate(chess)).toMatchObject({ count: 1, average: 3 });
      expect((await storage.getOwn(chess, 'a2'))?.text).toBe('theirs');
    });

    it('pages all ratings by update time, with app, id, version and half-open date filters', async () => {
      const storage = make();
      const version = '0.2.138';
      const first = await storage.put({ target: chess, accountId: 'a1', stars: 5, version, text: 'reviewed' }, one);
      const second = await storage.put({ target: chess, accountId: 'a2', stars: 4, version }, two);
      await storage.put({ target: chess, accountId: 'a3', stars: 4, version }, one);
      await storage.put({ target: otherApp, accountId: 'a1', stars: 3, version }, two);
      await storage.put({ target: { ...chess, id: 'elsewhere' }, accountId: 'a1', stars: 3, version }, two);
      await storage.decideByReference(first.reference, 'approved', three, MODERATOR);
      await storage.put({ target: { ...chess, kind: 'video' }, accountId: 'a2', stars: 3, version }, two);
      const filter = { app: chess.app, id: chess.id, kind: chess.kind, version, since: two };
      const page = await storage.listRatings(filter, { limit: 1, cursor: null });
      expect(page.items).toMatchObject([{ reference: first.reference, version, updatedAt: three }]);
      expect(page.nextCursor).not.toBeNull();
      await expect(storage.listRatings(filter, { limit: 1, cursor: page.nextCursor })).resolves
        .toMatchObject({ items: [{ reference: second.reference }], nextCursor: null });
      await expect(storage.listRatings({ ...filter, app: otherApp.app }, { limit: 1, cursor: page.nextCursor }))
        .rejects.toMatchObject({ code: 'invalid_cursor' });
      const window = await storage.listRatings({ ...filter, until: three }, { limit: 10, cursor: null });
      expect(window.items).toMatchObject([{ reference: second.reference, text: null, textState: null }]);
      const updated = await storage.put({ target: chess, accountId: 'a1', stars: 5 }, three);
      expect(updated).toMatchObject({ version: null, textState: 'approved' });
      expect((await storage.listOwn(chess.app, 'a1')).map((item) => item.updatedAt)).toEqual([three, two]);
    });

    it('groups one app by target and excludes groups under the minimum', async () => {
      const storage = make();
      const first = { ...chess, id: '.first' };
      const small = { ...chess, id: 'small' };
      for (const target of [chess, first, small, otherApp]) {
        await storage.put({ target, accountId: 'a1', stars: 4 }, one);
        if (target !== small) await storage.put({ target, accountId: 'a2', stars: 5 }, two);
      }
      expect(await storage.listAggregates(chess.app, 2)).toEqual([
        { target: first, count: 2, average: 4.5 }, { target: chess, count: 2, average: 4.5 },
      ]);
    });

    it('clears a text with null and drops its state', async () => {
      const storage = make();
      await expect(storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'bad\0text' }, one))
        .rejects.toMatchObject({ code: 'invalid_text', status: 400 });
      await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'Great' }, one);
      const cleared = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: null }, two);
      expect(cleared.text).toBeNull();
      expect(cleared.textState).toBeNull();
    });

    it('rejects noncanonical rating cursors and uppercase references consistently', async () => {
      const storage = make();
      const row = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'first' }, one);
      const reference = row.reference.toUpperCase() === row.reference
        ? 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' : row.reference.toUpperCase();
      expect(await storage.targetOfReference(reference)).toBeNull();
      expect(await storage.decideByReference(reference, 'approved', two, MODERATOR)).toBeNull();
      for (const cursor of ['2026', '0', one.replace('.000', '')].map((at) => encodeFeedbackCursor(at, row.reference))
        .concat(encodeFeedbackCursor(one, reference))) {
        await expect(storage.listRatings({ app: chess.app }, { limit: 1, cursor }))
          .rejects.toMatchObject({ code: 'invalid_cursor' });
      }
    });

    it('pages decisions by timestamp then sequence and validates filters and bigint cursors', async () => {
      const storage = make();
      const put = (accountId: string) => storage.put({ target: chess, accountId, stars: 5, text: 'text' }, one);
      const first = await put('a1');
      const second = await put('a2');
      await storage.decideByReference(first.reference, 'approved', three, MODERATOR);
      await storage.decideByReference(second.reference, 'approved', two, MODERATOR);
      const filter = { app: chess.app };
      const page = { limit: 1, cursor: null };
      const result = await storage.listDecisions(filter, page);
      expect(result.items[0]?.reference).toBe(first.reference);
      expect((await storage.listDecisions(filter, { ...page, cursor: result.nextCursor })).items[0]?.reference)
        .toBe(second.reference);
      await expect(storage.listDecisions({ ...filter, reference: 'bad' }, page))
        .rejects.toMatchObject({ code: 'invalid_cursor' });
      await expect(storage.listDecisions(filter, { ...page, cursor: encodeFeedbackCursor(three, '9'.repeat(20)) }))
        .rejects.toMatchObject({ code: 'invalid_cursor' });
    });

    it('rejects a revisioned decision read before withdrawal and replacement', async () => {
      const storage = make();
      const put = () => storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'text' }, one);
      const before = await put();
      await storage.withdraw(chess, 'a1');
      await put();
      await expect(storage.decide(chess, 'a1', 'approved', two, { ...MODERATOR, expectedReference: before.reference }))
        .rejects.toMatchObject({ code: 'stale_revision' });
      expect(await storage.getOwn(chess, 'a1')).toMatchObject({ textState: 'received', revision: 1 });
    });

    it('serializes simultaneous erasures after moderators review each other', async () => {
      const storage = make();
      for (const [owner, reviewer] of [['a1', 'a2'], ['a2', 'a1']] as const) {
        const row = await storage.put({ target: chess, accountId: owner, stars: 5, text: 'text' }, one);
        await storage.decideByReference(row.reference, 'approved', two, {
          ...MODERATOR, actor: { ...MODERATOR.actor, ref: reviewer },
        });
      }
      expect(await Promise.all(['a1', 'a2'].map((account) => storage.eraseAccount(account, chess.app)))).toEqual([1, 1]);
      expect((await storage.listDecisions({ app: chess.app }, { limit: 10, cursor: null })).items).toEqual([]);
    });
  });
};

runFeedbacksStorageConformance('memory', createMemoryFeedbacksStorage);

interface TestConnection {
  query(text: string, values?: readonly unknown[]): ReturnType<FeedbacksPgExecutor['execute']>;
}

interface TestPool extends TestConnection {
  connect(): Promise<TestConnection & { release(): void }>;
  end(): Promise<void>;
}

describe.skipIf(!process.env.CM_PG_URL)('feedbacks PostgreSQL integration', () => {
  let pool: TestPool;
  let schema: string;
  const storageFor = (connection: TestConnection) => createPostgresFeedbacksStorage({
    schema, executor: { execute: ({ text, values }) => connection.query(text, values) },
  });

  beforeEach(async () => {
    if (!pool) {
      const { Pool } = createRequire(import.meta.url)('pg') as { Pool: new (options: object) => TestPool };
      pool = new Pool({ connectionString: process.env.CM_PG_URL, connectionTimeoutMillis: 2000, statement_timeout: 3000 });
    }
    schema = `feedbacks_${randomUUID().replaceAll('-', '')}`;
    await pool.query(readFileSync(new URL('../assets/storage/postgres/feedbacks/001-ratings.sql', import.meta.url), 'utf8')
      .replaceAll('__FEEDBACKS_SCHEMA__', schema));
  });
  afterEach(async () => { if (schema) await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); });
  afterAll(async () => { await pool?.end(); });

  runFeedbacksStorageConformance('postgres', () => storageFor(pool));

  it('erases an opinion and anonymizes a decision that finish ahead of erasure', async () => {
    const storage = storageFor(pool);
    const row = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await storageFor(client).put({ target: chess, accountId: MODERATOR.actor.ref, stars: 5 }, one);
      await storageFor(client).decideByReference(row.reference, 'approved', two, MODERATOR);
      const erased = Promise.allSettled([storage.eraseAccount(MODERATOR.actor.ref, chess.app)]);
      await expect.poll(async () => (await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND cardinality(pg_blocking_pids(pid)) > 0',
        [`%SELECT ${schema}.feedbacks_erase_account%`])).rows.length).toBe(1);
      await client.query('COMMIT');
      expect(await erased).toEqual([{ status: 'fulfilled', value: 1 }]);
      expect(await storage.getOwn(chess, MODERATOR.actor.ref)).toBeNull();
      expect((await pool.query(`SELECT actor_ref FROM ${schema}.feedbacks_decisions`)).rows)
        .toEqual([{ actor_ref: 'erased' }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('fences writes queued behind an empty erasure while another app keeps writing', async () => {
    const storage = storageFor(pool);
    const { ref: accountId } = MODERATOR.actor;
    const { reference } = await storage.put({ target: chess, accountId: 'a1', stars: 5, text: 'mine' }, one);
    const put = (target: FeedbackTarget) => storage.put({ target, accountId, stars: 4 }, two);
    const decide = () => storage.decideByReference(reference, 'approved', two, MODERATOR);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      expect(await storageFor(client).eraseAccount(accountId, chess.app)).toBe(0);
      const pending = Promise.allSettled([put(chess), decide(), storage.withdraw(chess, 'a1'), storage.decideBulk(
        [{ reference, revision: 1, verdict: 'approved' }],
        { app: chess.app, actor: MODERATOR.actor, now: two, maxEntries: 1 },
      )]);
      await expect.poll(async () => (await pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE query LIKE $1 AND wait_event = 'advisory'",
        [`%${schema}.feedbacks_%`])).rows.length).toBe(4);
      const other = await put(otherApp);
      expect(other.target.app).toBe(otherApp.app);
      expect(await storage.eraseAccount(accountId, otherApp.app)).toBe(1);
      await client.query('COMMIT');
      const [opinion, decision, withdrawal, batch] = await pending;
      expect([opinion, decision, withdrawal]).toMatchObject(Array(3).fill({ status: 'rejected', reason: { code: 'forbidden' } }));
      expect(batch).toMatchObject({ status: 'fulfilled', value: [{ status: 'forbidden' }] });
      expect(await storage.getOwn(chess, accountId)).toBeNull();
      expect((await storage.listDecisions({ app: chess.app }, { limit: 1, cursor: null })).items).toEqual([]);
      await expect(put(chess)).resolves.toMatchObject({ target: chess });
      await expect(decide()).resolves.toMatchObject({ textState: 'approved' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
