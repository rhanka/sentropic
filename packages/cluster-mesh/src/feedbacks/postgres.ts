import type {
  FeedbackAggregate,
  FeedbackModerationText,
  FeedbackPage,
  FeedbackPublicText,
  FeedbackRating,
  FeedbackTarget,
  FeedbackTextState,
} from './contract.js';
import {
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  feedbackAverage,
  feedbackTextKey,
} from './paging.js';
import { cursorAccount, ratingFromRow as toRating, RATING_COLUMNS } from './postgres-rows.js';
import type { FeedbackPut, FeedbacksStorage } from './storage.js';

/** The slice of the host PostgreSQL session the adapter needs (see storage/postgres/protocol.ts). */
export interface FeedbacksPgExecutor {
  execute(statement: {
    readonly text: string;
    readonly values: readonly (string | number | boolean | null)[];
  }): Promise<{
    readonly rows: readonly Readonly<Record<string, unknown>>[];
    readonly rowCount?: number | null;
  }>;
}

export interface FeedbacksPostgresOptions {
  readonly executor: FeedbacksPgExecutor;
  /** Schema created by 001-ratings.sql, for example `feedbacks`. */
  readonly schema: string;
}

/**
 * PostgreSQL adapter. One upsert enforces one rating per account and target;
 * the app is part of every key and every query except account erasure, which is account-wide by design.
 */
export const createPostgresFeedbacksStorage = (options: FeedbacksPostgresOptions): FeedbacksStorage => {
  const table = `${options.schema}.feedbacks_ratings`;
  const execute = options.executor.execute.bind(options.executor);

  const listPage = async <T>(
    target: FeedbackTarget,
    state: FeedbackTextState,
    page: { readonly limit: number; readonly cursor: string | null },
    toItem: (row: FeedbackRating) => T,
  ): Promise<FeedbackPage<T>> => {
    const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
    const account = cursorAccount(page.cursor);
    const result = await execute({
      text:
        `SELECT ${RATING_COLUMNS} FROM ${table}` +
        ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND text_state = $4 AND text IS NOT NULL' +
        ' AND ($5::timestamptz IS NULL OR updated_at < $5 OR (updated_at = $5 AND account_id > $6))' +
        ' ORDER BY updated_at DESC, account_id ASC LIMIT $7',
      values: [
        target.app,
        target.kind,
        target.id,
        state,
        position?.updatedAt ?? null,
        account,
        page.limit + 1,
      ],
    });
    const rows = result.rows.map(toRating);
    const items = rows.slice(0, page.limit);
    const last = items[items.length - 1];
    return {
      items: items.map(toItem),
      nextCursor:
        rows.length > page.limit && last !== undefined
          ? encodeFeedbackCursor(last.updatedAt, feedbackTextKey(last))
          : null,
    };
  };

  return Object.freeze<FeedbacksStorage>({
    async put(input: FeedbackPut, now: string): Promise<FeedbackRating> {
      const textPresent = input.text !== undefined;
      const result = await execute({
        text:
          `INSERT INTO ${table} (app, target_kind, target_id, account_id, stars, text, text_state, created_at, updated_at)` +
          ' VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)' +
          ' ON CONFLICT (app, target_kind, target_id, account_id) DO UPDATE SET' +
          ' stars = EXCLUDED.stars,' +
          ' text = CASE WHEN $9 THEN EXCLUDED.text ELSE feedbacks_ratings.text END,' +
          ' text_state = CASE' +
          ' WHEN NOT $9 THEN feedbacks_ratings.text_state' +
          ' WHEN EXCLUDED.text IS NULL THEN NULL' +
          ' WHEN EXCLUDED.text IS DISTINCT FROM feedbacks_ratings.text THEN \'received\'' +
          ' ELSE feedbacks_ratings.text_state END,' +
          ' updated_at = EXCLUDED.updated_at' +
          ` RETURNING ${RATING_COLUMNS}`,
        values: [
          input.target.app,
          input.target.kind,
          input.target.id,
          input.accountId,
          input.stars,
          textPresent ? (input.text ?? null) : null,
          textPresent && input.text ? 'received' : null,
          now,
          textPresent,
        ],
      });
      const row = result.rows[0];
      if (!row) throw new Error('feedbacks put returned no row');
      return toRating(row);
    },

    async withdraw(target: FeedbackTarget, accountId: string): Promise<boolean> {
      const result = await execute({
        text: `DELETE FROM ${table} WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4`,
        values: [target.app, target.kind, target.id, accountId],
      });
      return (result.rowCount ?? 0) > 0;
    },

    async getOwn(target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null> {
      const result = await execute({
        text:
          `SELECT ${RATING_COLUMNS} FROM ${table}` +
          ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4',
        values: [target.app, target.kind, target.id, accountId],
      });
      return result.rows[0] ? toRating(result.rows[0]) : null;
    },

    async aggregate(target: FeedbackTarget): Promise<FeedbackAggregate> {
      const result = await execute({
        text:
          `SELECT count(*)::int AS count, coalesce(sum(stars), 0)::int AS sum FROM ${table}` +
          ' WHERE app = $1 AND target_kind = $2 AND target_id = $3',
        values: [target.app, target.kind, target.id],
      });
      const row = result.rows[0] ?? { count: 0, sum: 0 };
      const count = Number(row.count);
      const sum = Number(row.sum);
      return Object.freeze({ target, count, average: feedbackAverage(sum, count) });
    },

    async listApproved(
      target: FeedbackTarget,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackPublicText>> {
      return listPage(target, 'approved', page, (row) =>
        Object.freeze({ stars: row.stars, text: row.text as string, updatedAt: row.updatedAt }),
      );
    },

    async listForModeration(
      target: FeedbackTarget,
      state: FeedbackTextState,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackModerationText>> {
      return listPage(target, state, page, (row) =>
        Object.freeze({
          target: row.target,
          accountRef: row.accountId,
          stars: row.stars,
          text: row.text,
          textState: row.textState as FeedbackTextState,
          updatedAt: row.updatedAt,
        }),
      );
    },

    async decide(
      target: FeedbackTarget,
      accountId: string,
      decision: 'approved' | 'refused',
      now: string,
    ): Promise<FeedbackRating | null> {
      const result = await execute({
        text:
          `UPDATE ${table} SET text_state = $5, updated_at = $6` +
          ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4 AND text IS NOT NULL' +
          ` RETURNING ${RATING_COLUMNS}`,
        values: [target.app, target.kind, target.id, accountId, decision, now],
      });
      return result.rows[0] ? toRating(result.rows[0]) : null;
    },

    async eraseAccount(accountId: string): Promise<number> {
      const result = await execute({
        text: `DELETE FROM ${table} WHERE account_id = $1`,
        values: [accountId],
      });
      return result.rowCount ?? 0;
    },
  });
};
