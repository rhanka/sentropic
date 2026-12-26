import { randomUUID } from 'node:crypto';
import {
  FeedbackError,
  FEEDBACKS_ERASED_ACTOR_REF,
  FEEDBACK_REASON_CODES,
  requireFeedbackActor,
  requireFeedbackVersion,
  normalizeFeedbackText,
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
  decodeRatingCursor,
  requireDecisionCursorId,
  encodeFeedbackCursor,
  feedbackAverage,
  feedbackTextKey,
  isFeedbackReference,
} from './paging.js';
import {
  decisionFromRow as toDecision,
  exposedRating,
  ratingFromRow as toRating,
  type StoredFeedbackRating,
  DECISION_COLUMNS,
  RATING_COLUMNS,
} from './postgres-rows.js';
import type {
  FeedbackBulkEntry,
  FeedbackBulkOptions,
  FeedbackBulkResult,
  FeedbackDecideOptions,
  FeedbackListingPage,
  FeedbackPut,
  FeedbackRatingsFilter,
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
  /** Schema initialized with the SQL assets in assets/storage/postgres/feedbacks. */
  readonly schema: string;
}

const isReasonCode = (value: unknown): boolean =>
  value === null || value === undefined ||
  (typeof value === 'string' && (FEEDBACK_REASON_CODES as readonly string[]).includes(value));

/**
 * PostgreSQL adapter. One upsert enforces one rating per account and target.
 * Install 001-ratings.sql and 002-version-and-withdrawal.sql in order before use.
 */
export const createPostgresFeedbacksStorage = (options: FeedbacksPostgresOptions): FeedbacksStorage => {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(options.schema)) throw new Error('feedbacks: invalid schema');
  const table = `${options.schema}.feedbacks_ratings`;
  const decisionsTable = `${options.schema}.feedbacks_decisions`;
  const execute = options.executor.execute.bind(options.executor);

  const listPage = async <T>(
    target: FeedbackTarget,
    state: FeedbackTextState,
    page: { readonly limit: number; readonly cursor: string | null },
    toItem: (row: FeedbackRating) => T,
  ): Promise<FeedbackPage<T>> => {
    const position = decodeRatingCursor(page.cursor ?? undefined);
    if (position !== null) {
      const anchor = await execute({
        text: `SELECT 1 FROM ${table} WHERE rating_id = $1 AND app = $2 AND target_kind = $3 AND target_id = $4`,
        values: [position.id, target.app, target.kind, target.id],
      });
      if (anchor.rows.length === 0) throw new FeedbackError('invalid_cursor', 400);
    }
    const result = await execute({
      text:
        `SELECT ${RATING_COLUMNS} FROM ${table}` +
        ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND text_state = $4 AND text IS NOT NULL' +
        ' AND ($5::timestamptz IS NULL OR updated_at < $5 OR (updated_at = $5 AND rating_id > $6::uuid))' +
        ' ORDER BY updated_at DESC, rating_id ASC LIMIT $7',
      values: [
        target.app,
        target.kind,
        target.id,
        state,
        position?.updatedAt ?? null,
        position?.id ?? null,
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

  const selectOne = async (target: FeedbackTarget, accountId: string): Promise<StoredFeedbackRating | null> => {
    const result = await execute({
      text:
        `SELECT ${RATING_COLUMNS} FROM ${table}` +
        ' WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4',
      values: [target.app, target.kind, target.id, accountId],
    });
    return result.rows[0] ? toRating(result.rows[0]) : null;
  };

  const selectOneByReference = async (reference: string, app?: string): Promise<StoredFeedbackRating | null> => {
    if (!isFeedbackReference(reference)) return null;
    const result = await execute({
      text: `SELECT ${RATING_COLUMNS} FROM ${table} WHERE rating_id = $1::uuid AND ($2::text IS NULL OR app = $2)`,
      values: [reference, app ?? null],
    });
    return result.rows[0] ? toRating(result.rows[0]) : null;
  };

  const settle = (outcome: ApplyOutcome): FeedbackRating | null => {
    if (outcome.status === 'decided') return outcome.row;
    if (outcome.status === 'stale_revision') throw new FeedbackError('stale_revision', 409);
    if (outcome.status === 'forbidden') throw new FeedbackError('forbidden', 403);
    if (outcome.status === 'invalid_entry') throw new FeedbackError('invalid_decision', 400);
    return null;
  };

  type ApplyOutcome =
    | { readonly status: 'decided'; readonly row: FeedbackRating }
    | { readonly status: 'stale_revision' | 'not_found' | 'invalid_entry' | 'forbidden' };

  const applyToRow = async (existing: StoredFeedbackRating, input: {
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
        `WITH updated AS (UPDATE ${table} SET text_state = $2, updated_at = $3` +
        ' WHERE rating_id = $1 AND text IS NOT NULL' +
        ' AND text_revision = $4 AND text_state = $5' +
        ` RETURNING ${RATING_COLUMNS}), logged AS (` +
        `INSERT INTO ${decisionsTable} (app, target_kind, target_id, account_id, rating_id, revision, verdict, actor_kind, actor_ref, reason_code, decided_at)` +
        ' SELECT app, target_kind, target_id, account_id, rating_id, text_revision, text_state, $6, $7, $8, updated_at FROM updated' +
        ') SELECT * FROM updated',
      values: [existing.reference, input.verdict, input.now, revision, expectedState, actor.kind, actor.ref,
        (input.reasonCode as string | null | undefined) ?? null],
    });
    const updated = result.rows[0] ? toRating(result.rows[0]) : null;
    if (!updated) return { status: 'stale_revision' };
    return { status: 'decided', row: exposedRating(updated) };
  };

  const applyDecisionByReference = async (reference: string, app: string | undefined, input: {
    readonly verdict: FeedbackVerdict;
    readonly expectedRevision?: number;
    readonly expectedState?: FeedbackTextState;
    readonly actor: FeedbackDecideOptions['actor'];
    readonly reasonCode?: unknown;
    readonly now: string;
  }): Promise<ApplyOutcome> => {
    const existing = await selectOneByReference(reference, app);
    if (!existing || existing.text === null || existing.textState === null) return { status: 'not_found' };
    return applyToRow(existing, input);
  };

  return Object.freeze<FeedbacksStorage>({
    async put(input: FeedbackPut, now: string): Promise<FeedbackRating> {
      const text = normalizeFeedbackText(input.text);
      const textPresent = text !== undefined;
      const initialRevision = text ? 1 : 0;
      const result = await execute({
        text:
          `INSERT INTO ${table} (app, target_kind, target_id, account_id, stars, text, text_state, text_revision, text_changed_at, created_at, updated_at, rating_id, version)` +
          ' VALUES ($1, $2, $3, $4, $5, $6, $7, $10, $11, $8, $8, $12, $13)' +
          ' ON CONFLICT (app, target_kind, target_id, account_id) DO UPDATE SET' +
          ' stars = EXCLUDED.stars,' +
          ' version = EXCLUDED.version,' +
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
          text ?? null,
          text ? 'received' : null,
          now,
          textPresent,
          initialRevision,
          initialRevision === 1 ? now : null,
          randomUUID(),
          input.version === undefined ? null : requireFeedbackVersion(input.version),
        ],
      });
      const row = result.rows[0];
      if (!row) throw new Error('feedbacks put returned no row');
      return exposedRating(toRating(row));
    },

    async withdraw(target: FeedbackTarget, accountId: string): Promise<boolean> {
      const result = await execute({
        text: `DELETE FROM ${table} WHERE app = $1 AND target_kind = $2 AND target_id = $3 AND account_id = $4`,
        values: [target.app, target.kind, target.id, accountId],
      });
      return (result.rowCount ?? 0) > 0;
    },

    async getOwn(target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null> {
      const row = await selectOne(target, accountId);
      return row === null ? null : exposedRating(row);
    },

    async targetOfReference(reference: string): Promise<FeedbackTarget | null> {
      if (!isFeedbackReference(reference)) return null;
      const result = await execute({
        text: `SELECT app, target_kind, target_id FROM ${table} WHERE rating_id = $1::uuid`,
        values: [reference],
      });
      const row = result.rows[0];
      if (!row) return null;
      return Object.freeze({ app: String(row.app), kind: String(row.target_kind), id: String(row.target_id) });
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

    async listOwn(app: string, accountId: string): Promise<readonly FeedbackRating[]> {
      const result = await execute({
        text: `SELECT ${RATING_COLUMNS} FROM ${table} WHERE app = $1 AND account_id = $2 ORDER BY updated_at DESC, rating_id ASC`,
        values: [app, accountId],
      });
      return result.rows.map((row) => exposedRating(toRating(row)));
    },

    async listAggregates(app: string, minimumCount: number): Promise<readonly FeedbackAggregate[]> {
      const result = await execute({
        text: `SELECT target_kind, target_id, count(*) AS count, sum(stars) AS sum FROM ${table}` +
          ' WHERE app = $1 GROUP BY target_kind, target_id HAVING count(*) >= $2' +
          ' ORDER BY target_id COLLATE "C", target_kind COLLATE "C"',
        values: [app, minimumCount],
      });
      return result.rows.map((row) => ({
        target: { app, kind: String(row.target_kind), id: String(row.target_id) },
        count: Number(row.count),
        average: feedbackAverage(Number(row.sum), Number(row.count)),
      }));
    },

    async listRatings(filter: FeedbackRatingsFilter, page): Promise<FeedbackPage<FeedbackRating>> {
      const position = decodeRatingCursor(page.cursor ?? undefined);
      if (position && !page.continuation && !await selectOneByReference(position.id, filter.app)) {
        throw new FeedbackError('invalid_cursor', 400);
      }
      const result = await execute({
        text: `SELECT ${RATING_COLUMNS} FROM ${table} WHERE app = $1` +
          ' AND ($2::text IS NULL OR target_id = $2) AND ($3::text IS NULL OR version = $3)' +
          ' AND ($4::timestamptz IS NULL OR updated_at >= $4) AND ($5::timestamptz IS NULL OR updated_at < $5)' +
          ' AND ($6::timestamptz IS NULL OR updated_at < $6 OR (updated_at = $6 AND rating_id > $7::uuid))' +
          ' AND ($9::text IS NULL OR target_kind = $9)' +
          ' ORDER BY updated_at DESC, rating_id ASC LIMIT $8',
        values: [filter.app, filter.id ?? null, filter.version ?? null, filter.since ?? null, filter.until ?? null,
          position?.updatedAt ?? null, position?.id ?? null, page.limit + 1, filter.kind ?? null],
      });
      const items = result.rows.slice(0, page.limit).map((row) => exposedRating(toRating(row)));
      const last = items[items.length - 1];
      return {
        items,
        nextCursor: result.rows.length > page.limit && last ? encodeFeedbackCursor(last.updatedAt, last.reference) : null,
      };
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
          reference: row.reference,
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
      page: FeedbackListingPage,
    ): Promise<FeedbackPage<FeedbackWaitingText>> {
      const position = decodeRatingCursor(page.cursor ?? undefined);
      if (position && !page.continuation) {
        const anchor = await execute({
          text: `SELECT 1 FROM ${table} WHERE rating_id = $1 AND app = $2`,
          values: [position.id, app],
        });
        if (anchor.rows.length === 0) throw new FeedbackError('invalid_cursor', 400);
      }
      const result = await execute({
        text:
          `SELECT ${RATING_COLUMNS} FROM ${table}` +
          " WHERE app = $1 AND text_state = 'received' AND text IS NOT NULL AND text_changed_at IS NOT NULL" +
          ' AND ($2::timestamptz IS NULL OR ROW(text_changed_at, rating_id) > ROW($2, $3::uuid))' +
          ' ORDER BY text_changed_at ASC, rating_id ASC LIMIT $4',
        values: [app, position?.updatedAt ?? null, position?.id ?? null, page.limit + 1],
      });
      const rows = result.rows.map(toRating);
      const items = rows.slice(0, page.limit);
      const last = items[items.length - 1];
      return {
        items: items.map((row) => Object.freeze({
          reference: row.reference,
          target: row.target,
          text: row.text as string,
          revision: row.textRevision,
          changedAt: row.textChangedAt ?? row.updatedAt,
        })),
        nextCursor:
          rows.length > page.limit && last !== undefined
            ? encodeFeedbackCursor(last.textChangedAt ?? last.updatedAt, last.reference)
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
      if (options.expectedRevision !== undefined && options.expectedReference === undefined) {
        throw new FeedbackError('invalid_decision', 400);
      }
      if (options.expectedReference !== undefined && options.expectedReference !== existing.reference) {
        throw new FeedbackError('stale_revision', 409);
      }
      if (!options.actor) throw new FeedbackError('invalid_decision', 400);
      return settle(await applyToRow(existing, {
        verdict: decision,
        expectedRevision: options.expectedRevision,
        expectedState: options.expectedState,
        actor: options.actor,
        reasonCode: options.reasonCode ?? null,
        now,
      }));
    },

    async decideByReference(
      reference: string,
      decision: FeedbackVerdict,
      now: string,
      options: FeedbackDecideOptions = {},
    ): Promise<FeedbackRating | null> {
      const existing = await selectOneByReference(reference);
      if (!existing || existing.text === null) return null;
      if (!options.actor) throw new FeedbackError('invalid_decision', 400);
      return settle(await applyToRow(existing, {
        verdict: decision,
        expectedRevision: options.expectedRevision,
        expectedState: options.expectedState,
        actor: options.actor,
        reasonCode: options.reasonCode ?? null,
        now,
      }));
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
        const outcome = await applyDecisionByReference(decoded, options.app, {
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
      filter: { readonly app: string; readonly target?: FeedbackTarget; readonly reference?: string },
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackDecisionRecord>> {
      if (filter.reference !== undefined && !isFeedbackReference(filter.reference)) {
        throw new FeedbackError('invalid_cursor', 400);
      }
      const position = page.cursor === null ? null : decodeFeedbackCursor(page.cursor);
      if (position !== null) {
        requireDecisionCursorId(position.id);
        const anchor = await execute({
          text: `SELECT 1 FROM ${decisionsTable} WHERE id = $1 AND app = $2`,
          values: [position.id, filter.app],
        });
        if (anchor.rows.length === 0) throw new FeedbackError('invalid_cursor', 400);
      }
      if (filter.target && filter.target.app !== filter.app) return { items: [], nextCursor: null };
      const result = await execute({
        text:
          `SELECT id, ${DECISION_COLUMNS} FROM ${decisionsTable}` +
          ' WHERE app = $1' +
          ' AND ($2::text IS NULL OR target_kind = $2) AND ($3::text IS NULL OR target_id = $3)' +
          ' AND ($4::uuid IS NULL OR rating_id = $4)' +
          ' AND ($5::timestamptz IS NULL OR decided_at < $5 OR (decided_at = $5 AND id < $6))' +
          ' ORDER BY decided_at DESC, id DESC LIMIT $7',
        values: [
          filter.app,
          filter.target?.kind ?? null,
          filter.target?.id ?? null,
          filter.reference ?? null,
          position?.updatedAt ?? null,
          position?.id ?? null,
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
        text: `DELETE FROM ${decisionsTable} WHERE account_id = $1`,
        values: [accountId],
      });
      await execute({
        text: `UPDATE ${decisionsTable} SET actor_ref = $2 WHERE actor_ref = $1`,
        values: [accountId, FEEDBACKS_ERASED_ACTOR_REF],
      });
      return result.rowCount ?? 0;
    },
  });
};
