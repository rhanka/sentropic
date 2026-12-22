import {
  FeedbackError,
  FEEDBACK_REASON_CODES,
  requireFeedbackActor,
  type FeedbackAggregate,
  type FeedbackDecisionRecord,
  type FeedbackModerationText,
  type FeedbackPage,
  type FeedbackPublicText,
  type FeedbackRating,
  type FeedbackTarget,
  type FeedbackTextState,
  type FeedbackVerdict,
  type FeedbackWaitingText,
} from './contract.js';
import {
  decodeFeedbackCursor,
  decodeFeedbackReference,
  encodeFeedbackCursor,
  encodeFeedbackReference,
  feedbackAverage,
  feedbackTextKey,
  feedbackWaitingKey,
} from './paging.js';
import {
  cursorAccount,
  cursorWaitingParts,
  decisionFromRow as toDecision,
  ratingFromRow as toRating,
  DECISION_COLUMNS,
  RATING_COLUMNS,
} from './postgres-rows.js';
import type {
  FeedbackBulkEntry,
  FeedbackBulkOptions,
  FeedbackBulkResult,
  FeedbackDecideOptions,
  FeedbackPut,
  FeedbacksStorage,
} from './storage.js';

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

const isReasonCode = (value: unknown): boolean =>
  value === null || value === undefined ||
  (typeof value === 'string' && (FEEDBACK_REASON_CODES as readonly string[]).includes(value));

/**
 * PostgreSQL adapter. One upsert enforces one rating per account and target;
 * the app is part of every key and every query except account erasure, which is account-wide by design.
 * Requires 002-batch-moderation.sql: text revision, waiting index and the decision log.
 */
export const createPostgresFeedbacksStorage = (options: FeedbacksPostgresOptions): FeedbacksStorage => {
  const table = `${options.schema}.feedbacks_ratings`;
  const decisionsTable = `${options.schema}.feedbacks_decisions`;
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

  const selectOne = async (target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null> => {
    const result = await execute({
      text:
        `SELECT ${RATING_COLUMNS} FROM ${table}` +
        ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4',
      values: [target.app, target.kind, target.id, accountId],
    });
    return result.rows[0] ? toRating(result.rows[0]) : null;
  };

  type ApplyOutcome =
    | { readonly status: 'decided'; readonly row: FeedbackRating }
    | { readonly status: 'stale_revision' | 'not_found' | 'invalid_entry' | 'forbidden' };

  const applyToRow = async (existing: FeedbackRating, input: {
    readonly verdict: FeedbackVerdict;
    readonly expectedRevision?: number;
    readonly expectedState?: FeedbackTextState;
    readonly actor: FeedbackDecideOptions['actor'];
    readonly reasonCode?: unknown;
    readonly now: string;
  }): Promise<ApplyOutcome> => {
    const actor = requireFeedbackActor(input.actor);
    if (!isReasonCode(input.reasonCode)) return { status: 'invalid_entry' };
    if (actor.ref === existing.accountId && !(actor.kind === 'human' && actor.isModerator === true)) {
      return { status: 'forbidden' };
    }
    const expectedState = input.expectedState ?? (input.expectedRevision !== undefined ? 'received' : existing.textState);
    if (input.expectedRevision !== undefined && input.expectedRevision !== existing.textRevision) {
      return { status: 'stale_revision' };
    }
    if (existing.textState !== expectedState) return { status: 'stale_revision' };
    const revision = input.expectedRevision ?? existing.textRevision;
    const result = await execute({
      text:
        `UPDATE ${table} SET text_state = $5, updated_at = $6` +
        ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4 AND text IS NOT NULL' +
        ' AND text_revision = $7 AND text_state = $8' +
        ` RETURNING ${RATING_COLUMNS}`,
      values: [existing.target.app, existing.target.kind, existing.target.id, existing.accountId, input.verdict, input.now, revision, expectedState as string],
    });
    const updated = result.rows[0] ? toRating(result.rows[0]) : null;
    if (!updated) return { status: 'stale_revision' };
    await execute({
      text:
        `INSERT INTO ${decisionsTable} (app, target_kind, target_id, account_id, revision, verdict, actor_kind, actor_ref, reason_code, decided_at)` +
        ' VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      values: [
        existing.target.app,
        existing.target.kind,
        existing.target.id,
        existing.accountId,
        existing.textRevision,
        input.verdict,
        actor.kind,
        actor.ref,
        (input.reasonCode as string | null | undefined) ?? null,
        input.now,
      ],
    });
    return { status: 'decided', row: updated };
  };

  const applyDecision = async (input: {
    readonly target: FeedbackTarget;
    readonly accountId: string;
    readonly verdict: FeedbackVerdict;
    readonly expectedRevision?: number;
    readonly expectedState?: FeedbackTextState;
    readonly actor: FeedbackDecideOptions['actor'];
    readonly reasonCode?: unknown;
    readonly now: string;
  }): Promise<ApplyOutcome> => {
    const existing = await selectOne(input.target, input.accountId);
    if (!existing || existing.text === null || existing.textState === null) return { status: 'not_found' };
    return applyToRow(existing, input);
  };

  return Object.freeze<FeedbacksStorage>({
    async put(input: FeedbackPut, now: string): Promise<FeedbackRating> {
      const textPresent = input.text !== undefined;
      const initialRevision = textPresent && input.text ? 1 : 0;
      const result = await execute({
        text:
          `INSERT INTO ${table} (app, target_kind, target_id, account_id, stars, text, text_state, text_revision, text_changed_at, created_at, updated_at)` +
          ' VALUES ($1, $2, $3, $4, $5, $6, $7, $10, $11, $8, $8)' +
          ' ON CONFLICT (app, target_kind, target_id, account_id) DO UPDATE SET' +
          ' stars = EXCLUDED.stars,' +
          ' text = CASE WHEN $9 THEN EXCLUDED.text ELSE feedbacks_ratings.text END,' +
          ' text_state = CASE' +
          ' WHEN NOT $9 THEN feedbacks_ratings.text_state' +
          ' WHEN EXCLUDED.text IS NULL THEN NULL' +
          ' WHEN EXCLUDED.text IS DISTINCT FROM feedbacks_ratings.text THEN \'received\'' +
          ' ELSE feedbacks_ratings.text_state END,' +
          ' text_revision = CASE' +
          ' WHEN NOT $9 THEN feedbacks_ratings.text_revision' +
          ' WHEN EXCLUDED.text IS DISTINCT FROM feedbacks_ratings.text THEN feedbacks_ratings.text_revision + 1' +
          ' ELSE feedbacks_ratings.text_revision END,' +
          ' text_changed_at = CASE' +
          ' WHEN NOT $9 THEN feedbacks_ratings.text_changed_at' +
          ' WHEN EXCLUDED.text IS DISTINCT FROM feedbacks_ratings.text THEN EXCLUDED.text_changed_at' +
          ' ELSE feedbacks_ratings.text_changed_at END,' +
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
          initialRevision,
          initialRevision === 1 ? now : null,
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
      return selectOne(target, accountId);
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
          reference: encodeFeedbackReference(row.target, row.accountId),
          target: row.target,
          stars: row.stars,
          text: row.text,
          textState: row.textState as FeedbackTextState,
          revision: row.textRevision,
          changedAt: row.textChangedAt,
          updatedAt: row.updatedAt,
        }),
      );
    },

    async listWaiting(
      app: string,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackWaitingText>> {
      const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
      const tail = cursorWaitingParts(page.cursor);
      const result = await execute({
        text:
          `SELECT ${RATING_COLUMNS} FROM ${table}` +
          " WHERE app = $1 AND text_state = 'received' AND text IS NOT NULL AND text_changed_at IS NOT NULL" +
          ' AND ($2::timestamptz IS NULL OR ROW(text_changed_at, target_kind, target_id, account_id) > ROW($2, $3, $4, $5))' +
          ' ORDER BY text_changed_at ASC, target_kind ASC, target_id ASC, account_id ASC LIMIT $6',
        values: [app, position?.updatedAt ?? null, tail.kind, tail.id, tail.account, page.limit + 1],
      });
      const rows = result.rows.map(toRating);
      const items = rows.slice(0, page.limit);
      const last = items[items.length - 1];
      return {
        items: items.map((row) => Object.freeze({
          reference: encodeFeedbackReference(row.target, row.accountId),
          target: row.target,
          text: row.text as string,
          revision: row.textRevision,
          changedAt: row.textChangedAt ?? row.updatedAt,
        })),
        nextCursor:
          rows.length > page.limit && last !== undefined
            ? encodeFeedbackCursor(last.textChangedAt ?? last.updatedAt, feedbackWaitingKey(last))
            : null,
      };
    },

    async decide(
      target: FeedbackTarget,
      accountId: string,
      decision: FeedbackVerdict,
      now: string,
      options: FeedbackDecideOptions = {},
    ): Promise<FeedbackRating | null> {
      const existing = await selectOne(target, accountId);
      if (!existing || existing.text === null) return null;
      if (!options.actor) throw new FeedbackError('invalid_decision', 400);
      const outcome = await applyToRow(existing, {
        verdict: decision,
        expectedRevision: options.expectedRevision,
        expectedState: options.expectedState,
        actor: options.actor,
        reasonCode: options.reasonCode ?? null,
        now,
      });
      if (outcome.status === 'decided') return outcome.row;
      if (outcome.status === 'stale_revision') throw new FeedbackError('stale_revision', 409);
      if (outcome.status === 'forbidden') throw new FeedbackError('forbidden', 403);
      if (outcome.status === 'invalid_entry') throw new FeedbackError('invalid_decision', 400);
      return null;
    },

    async decideBulk(
      entries: readonly FeedbackBulkEntry[],
      options: FeedbackBulkOptions,
    ): Promise<readonly FeedbackBulkResult[]> {
      if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) throw new FeedbackError('invalid_decision', 400);
      if (entries.length > options.maxEntries) throw new FeedbackError('batch_too_large', 400);
      requireFeedbackActor(options.actor);
      const seen = new Set<string>();
      const results: FeedbackBulkResult[] = [];
      for (const entry of entries) {
        const base = { reference: entry.reference, revision: entry.revision };
        if (seen.has(entry.reference)) {
          results.push(Object.freeze({ ...base, status: 'duplicate' as const }));
          continue;
        }
        seen.add(entry.reference);
        const decoded = decodeFeedbackReference(entry.reference);
        if (!decoded) {
          results.push(Object.freeze({ ...base, status: 'not_found' as const }));
          continue;
        }
        if (!Number.isInteger(entry.revision) || entry.revision < 1 || (entry.verdict !== 'approved' && entry.verdict !== 'refused')) {
          results.push(Object.freeze({ ...base, status: 'invalid_entry' as const }));
          continue;
        }
        const outcome = await applyDecision({
          target: decoded.target,
          accountId: decoded.accountId,
          verdict: entry.verdict,
          expectedRevision: entry.revision,
          actor: options.actor,
          reasonCode: entry.reasonCode ?? null,
          now: options.now,
        });
        results.push(Object.freeze({ ...base, status: outcome.status }));
      }
      return results;
    },

    async listDecisions(
      filter: { readonly app: string; readonly target?: FeedbackTarget; readonly accountId?: string },
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackDecisionRecord>> {
      const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
      const result = await execute({
        text:
          `SELECT id, ${DECISION_COLUMNS} FROM ${decisionsTable}` +
          ' WHERE app = $1' +
          ' AND ($2::text IS NULL OR target_kind = $2) AND ($3::text IS NULL OR target_id = $3)' +
          ' AND ($4::text IS NULL OR account_id = $4)' +
          ' AND ($5::timestamptz IS NULL OR decided_at < $5 OR (decided_at = $5 AND id < $6))' +
          ' ORDER BY decided_at DESC, id DESC LIMIT $7',
        values: [
          filter.app,
          filter.target?.kind ?? null,
          filter.target?.id ?? null,
          filter.accountId ?? null,
          position?.updatedAt ?? null,
          position === null ? null : Number(position.key),
          page.limit + 1,
        ],
      });
      const rows = result.rows;
      const items = rows.slice(0, page.limit).map(toDecision);
      const lastRow = rows[page.limit - 1];
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: rows.length > page.limit && last !== undefined && lastRow !== undefined
          ? encodeFeedbackCursor(last.decidedAt, String(lastRow.id))
          : null,
      };
    },

    async eraseAccount(accountId: string): Promise<number> {
      const result = await execute({
        text: `DELETE FROM ${table} WHERE account_id = $1`,
        values: [accountId],
      });
      await execute({
        text: `DELETE FROM ${decisionsTable} WHERE account_id = $1 OR actor_ref = $1`,
        values: [accountId],
      });
      return result.rowCount ?? 0;
    },
  });
};
