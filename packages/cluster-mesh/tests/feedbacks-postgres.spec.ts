import { describe, expect, it } from 'vitest';
import { createPostgresFeedbacksStorage, type FeedbacksPgExecutor } from '../src/feedbacks/postgres.js';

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
      accountId: 'a1',
      stars: 5,
      text: 'Great',
      textState: 'received',
      createdAt: now,
      updatedAt: now,
    });
    expect(statements[0]?.text).toContain('ON CONFLICT (app, target_kind, target_id, account_id)');
    expect(statements[0]?.text).toContain("IS DISTINCT FROM");
    expect(statements[0]?.text).toContain('text_revision');
    expect(statements[0]?.values).toEqual(['stp-games', 'game', 'chess', 'a1', 5, 'Great', 'received', now, true, 1, now]);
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
    expect(update?.text).toContain('text IS NOT NULL');
    expect(update?.text).toContain('text_revision =');
    expect(update?.values).toEqual(['stp-games', 'game', 'chess', 'a1', 'refused', now, 1, 'received']);
    const insert = statements.find((s) => s.text.startsWith('INSERT'));
    expect(insert?.text).toContain('feedbacks.feedbacks_decisions');
    expect(insert?.values).toEqual(['stp-games', 'game', 'chess', 'a1', 1, 'refused', 'automatic', 'reviewer-1', 'spam', now]);
  });

  it('lists waiting texts oldest first for one app', async () => {
    const { statements, executor } = recording([ratingRow]);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    const page = await storage.listWaiting('stp-games', { limit: 2, cursor: null });
    expect(statements[0]?.text).toContain("text_state = 'received'");
    expect(statements[0]?.text).toContain('ORDER BY text_changed_at ASC');
    expect(statements[0]?.values[0]).toBe('stp-games');
    expect(page.items[0]).toMatchObject({ target, text: 'Great', revision: 1, changedAt: now });
    expect(page.items[0]).not.toHaveProperty('accountId');
  });

  it('erases one account everywhere in one statement', async () => {
    const { statements, executor } = recording([], 3);
    const storage = createPostgresFeedbacksStorage({ executor, schema: 'feedbacks' });
    expect(await storage.eraseAccount('a1')).toBe(3);
    expect(statements[0]?.text).toBe('DELETE FROM feedbacks.feedbacks_ratings WHERE account_id = $1');
    expect(statements[1]?.text).toContain('DELETE FROM feedbacks.feedbacks_decisions');
  });

  it('reports withdrawal from the deleted row count', async () => {
    const gone = recording([], 0);
    const storage = createPostgresFeedbacksStorage({ executor: gone.executor, schema: 'feedbacks' });
    expect(await storage.withdraw(target, 'a1')).toBe(false);
    expect(gone.statements[0]?.values).toEqual(['stp-games', 'game', 'chess', 'a1']);
  });
});
