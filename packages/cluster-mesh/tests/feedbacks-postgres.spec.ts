import { describe, expect, it } from 'vitest';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../src/feedbacks/postgres.js';
import { encodeFeedbackCursor } from '../src/feedbacks/paging.js';

interface Statement {
  readonly text: string;
  readonly values: readonly (string | number | boolean | null)[];
}

/**
 * SQL-shape proof with a recording executor. The full conformance suite
 * (feedbacks-conformance.spec.ts) runs against this adapter unchanged when a
 * host injects a real PostgreSQL executor; that run belongs to CI with a database.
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
    const { statements, executor } = recording([ratingRow]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    await storage.decide(target, 'a1', 'refused', now, {
      expectedRevision: 1, actor: { kind: 'automatic', ref: 'reviewer-1' }, reasonCode: 'spam',
    });
    const update = statements.find((s) => s.text.startsWith('UPDATE'));
    expect(update?.text).toContain('rating_id = $1');
    expect(update?.text).toContain('text IS NOT NULL');
    expect(update?.text).toContain('text_revision =');
    expect(update?.values).toEqual(['11111111-2222-4333-8444-555555555555', 'refused', now, 1, 'received']);
    const insert = statements.find((s) => s.text.startsWith('INSERT'));
    expect(insert?.text).toContain('feedbacks.feedbacks_decisions');
    expect(insert?.text).toContain('rating_id');
    expect(insert?.values).toEqual(['stp-games', 'game', 'chess', 'a1', '11111111-2222-4333-8444-555555555555', 1, 'refused', 'automatic', 'reviewer-1', 'spam', now]);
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
    const statements: Statement[] = [];
    const executor: FeedbacksPgExecutor = {
      async execute(statement) {
        statements.push(statement);
        return statement.text.startsWith('SELECT 1') ? { rows: [] } : { rows: [ratingRow] };
      },
    };
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    const cursor = encodeFeedbackCursor(now, '11111111-2222-4333-8444-555555555555');
    await expect(storage.listApproved(target, { limit: 2, cursor })).rejects.toMatchObject({ code: 'invalid_cursor' });
    expect(statements).toHaveLength(1);
    expect(statements[0]?.text).toContain('rating_id = $1');
    expect(statements[0]?.values).toEqual(['11111111-2222-4333-8444-555555555555', 'stp-games', 'game', 'chess']);
  });

  it('erases the author rows and neutralises the erased actor instead of deleting the decision', async () => {
    const { statements, executor } = recording([], 3);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    expect(await storage.eraseAccount('a1')).toBe(3);
    expect(statements[0]?.text).toBe('DELETE FROM feedbacks.feedbacks_ratings WHERE account_id = $1');
    expect(statements[1]?.text).toContain('DELETE FROM feedbacks.feedbacks_decisions WHERE account_id = $1');
    expect(statements[2]?.text).toContain('UPDATE feedbacks.feedbacks_decisions SET actor_ref = $2 WHERE actor_ref = $1');
    expect(statements[2]?.values).toEqual(['a1', 'erased']);
    expect(statements).toHaveLength(3);
  });

  it('reports withdrawal from the deleted row count', async () => {
    const gone = recording([], 0);
    const storage = createPostgresFeedbacksStorage({ executor: gone.executor, schema: 'feedbacks' });
    expect(await storage.withdraw(target, 'a1')).toBe(false);
    expect(gone.statements[0]?.values).toEqual(['stp-games', 'game', 'chess', 'a1']);
  });
});
