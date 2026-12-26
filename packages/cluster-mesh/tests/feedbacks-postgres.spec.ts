import { describe, expect, it } from 'vitest';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../src/feedbacks/postgres.js';
import { encodeFeedbackCursor } from '../src/feedbacks/paging.js';

interface Statement {
  readonly text: string;
  readonly values: readonly (string | number | boolean | null)[];
}

/**
 * SQL-shape proof with a recording executor. The shared conformance suite
 * uses real PostgreSQL when CM_PG_URL is supplied.
 */
const recording = (rows: readonly Record<string, unknown>[] = [], rowCount = 1) => {
  const statements: Statement[] = [];
  const executor: FeedbacksPgExecutor = {
    async execute(statement) {
      statements.push(statement);
      return { rows, rowCount };
    },
  };
  return { statements, executor };
};

const target = { app: 'stp-games', kind: 'game', id: 'chess' };
const now = '2026-12-22T22:00:00.000Z';

const ratingRow = {
  app: 'stp-games',
  target_kind: 'game',
  target_id: 'chess',
  account_id: 'a1',
  rating_id: '11111111-2222-4333-8444-555555555555',
  stars: 5,
  text: 'Great',
  text_state: 'received',
  text_revision: 1,
  text_changed_at: new Date(now),
  created_at: new Date(now),
  updated_at: new Date(now),
};

describe('feedbacks PostgreSQL adapter', () => {
  it('upserts on the app-scoped key and only resets the state for a changed text', async () => {
    const { statements, executor } = recording([ratingRow]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    const row = await storage.put({ target, accountId: 'a1', stars: 5, text: 'Great' }, now);
    expect(row).toMatchObject({
      target,
      reference: '11111111-2222-4333-8444-555555555555',
      stars: 5,
      text: 'Great',
      textState: 'received',
      createdAt: now,
      updatedAt: now,
    });
    expect(row).not.toHaveProperty('accountId');
    expect(statements[0]?.text).toContain('ON CONFLICT (app, target_kind, target_id, account_id)');
    expect(statements[0]?.text).toContain('rating_id');
    expect(statements[0]?.text).not.toContain('rating_id = EXCLUDED');
    expect(statements[0]?.text).toContain("IS DISTINCT FROM");
    expect(statements[0]?.text).toContain('text_revision');
    expect(statements[0]?.values.slice(0, 11)).toEqual(['stp-games', 'game', 'chess', 'a1', 5, 'Great', 'received', now, true, 1, now]);
    expect(statements[0]?.values[11]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it('filters every target query by app, kind and id', async () => {
    const { statements, executor } = recording([{ count: 2, sum: 9 }]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    expect(await storage.aggregate(target)).toEqual({ target, count: 2, average: 4.5 });
    expect(statements[0]?.text).toContain('WHERE app = $1 AND target_kind = $2 AND target_id = $3');
    expect(statements[0]?.values).toEqual(['stp-games', 'game', 'chess']);
  });

  it('decides only rows that carry a text, at the read revision, and logs the decision', async () => {
    const { statements, executor } = recording([{ ...ratingRow, status: 'decided' }]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    await storage.decide(target, 'a1', 'refused', now, {
      expectedRevision: 1, expectedReference: ratingRow.rating_id, actor: { kind: 'automatic', ref: 'reviewer-1' }, reasonCode: 'spam',
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).toContain('feedbacks.feedbacks_decide(');
    expect(statements[0]?.values).toEqual([
      target.app, ratingRow.rating_id, target.kind, target.id, 'a1', 1, 'received',
      'refused', now, 'automatic', 'reviewer-1', false, 'spam', null,
    ]);
  });

  it('lists waiting texts oldest first for one app', async () => {
    const { statements, executor } = recording([ratingRow]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    const page = await storage.listWaiting('stp-games', { limit: 2, cursor: null });
    expect(statements[0]?.text).toContain("text_state = 'received'");
    expect(statements[0]?.text).toContain('ORDER BY text_changed_at ASC, rating_id ASC');
    expect(statements[0]?.text).not.toContain('account_id ASC');
    expect(statements[0]?.text).not.toContain('account_id >');
    expect(statements[0]?.values).toEqual(['stp-games', null, null, 3]);
    expect(page.items[0]).toMatchObject({ target, text: 'Great', revision: 1, changedAt: now, reference: '11111111-2222-4333-8444-555555555555' });
    expect(page.items[0]).not.toHaveProperty('accountId');
  });

  it('refuses a foreign or tampered cursor instead of answering another app data', async () => {
    const { statements, executor } = recording([{ valid: false, rating_id: null }]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    const cursor = encodeFeedbackCursor(now, '11111111-2222-4333-8444-555555555555');
    await expect(storage.listApproved(target, { limit: 2, cursor })).rejects.toMatchObject({ code: 'invalid_cursor' });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).toContain('rating_id = $6 AND app = $1 AND target_kind = $2 AND target_id = $3');
  });

  it('erases the author rows and neutralises the erased actor instead of deleting the decision', async () => {
    const { statements, executor } = recording([{ deleted: 3 }]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    expect(await storage.eraseAccount('a1', target.app)).toBe(3);
    expect(statements[0]?.text).toContain('feedbacks.feedbacks_erase_account($1, $2, $3)');
    expect(statements[0]?.values).toEqual(['a1', target.app, 'erased']);
    expect(statements).toHaveLength(1);
  });

  it('reports a missing rating when withdrawal deletes nothing', async () => {
    const gone = recording([{ withdrawn: false }]);
    const storage = createPostgresFeedbacksStorage({ executor: gone.executor, schema: 'feedbacks' });
    expect(await storage.withdraw(target, 'a1')).toBe(false);
    expect(gone.statements[0]?.values).toEqual(['stp-games', 'game', 'chess', 'a1']);
  });

  it('uses the app-scoped withdrawal function with the starting snapshot', async () => {
    const { executor, statements } = recording([{ withdrawn: true }]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    expect(await storage.withdraw(target, 'a1')).toBe(true);
    expect(statements.map(({ text }) => text)).toEqual([
      'SELECT feedbacks.feedbacks_withdraw($1, $2, $3, $4, pg_current_snapshot()) AS withdrawn',
    ]);
  });

  it.each(['since', 'until'])('rejects a noncanonical %s before sending SQL', async (bound) => {
    const { executor, statements } = recording();
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    await expect(storage.listRatings({ app: target.app, [bound]: '0000-01-01T00:00:00.000Z' }, { limit: 1, cursor: null }))
      .rejects.toMatchObject({ code: 'invalid_target', status: 400 });
    expect(statements).toHaveLength(0);
  });
});
