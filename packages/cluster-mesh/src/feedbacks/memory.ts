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
  buildFeedbackAggregate,
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  feedbackRowKey,
  feedbackTextKey,
} from './paging.js';
import type { FeedbackPut, FeedbacksStorage } from './storage.js';

const sameTarget = (a: FeedbackTarget, b: FeedbackTarget): boolean =>
  a.app === b.app && a.kind === b.kind && a.id === b.id;

const byNewestFirst = (a: FeedbackRating, b: FeedbackRating): number => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  const ka = feedbackTextKey(a);
  const kb = feedbackTextKey(b);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
};

const pageOf = <T>(
  rows: readonly FeedbackRating[],
  limit: number,
  cursor: string | null,
  toItem: (row: FeedbackRating) => T,
): FeedbackPage<T> => {
  const position = cursor === null ? null : decodeFeedbackCursor(cursor);
  const ordered = [...rows].sort(byNewestFirst);
  const rest =
    position === null
      ? ordered
      : ordered.filter((row) => {
          const key = feedbackTextKey(row);
          return row.updatedAt < position.updatedAt || (row.updatedAt === position.updatedAt && key > position.key);
        });
  const page = rest.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map(toItem),
    nextCursor: rest.length > limit && last !== undefined ? encodeFeedbackCursor(last.updatedAt, feedbackTextKey(last)) : null,
  };
};

/** In-memory adapter. The check-and-set of `put` never awaits, so concurrent writes stay one row. */
export const createMemoryFeedbacksStorage = (): FeedbacksStorage => {
  const rows = new Map<string, FeedbackRating>();

  const forTarget = (target: FeedbackTarget): FeedbackRating[] =>
    [...rows.values()].filter((row) => sameTarget(row.target, target));

  return Object.freeze<FeedbacksStorage>({
    async put(input: FeedbackPut, now: string): Promise<FeedbackRating> {
      const key = feedbackRowKey(input.target, input.accountId);
      const existing = rows.get(key);
      let text = existing?.text ?? null;
      let textState: FeedbackTextState | null = existing?.textState ?? null;
      if (input.text !== undefined) {
        text = input.text;
        if (input.text === null) {
          textState = null;
        } else if (input.text !== existing?.text) {
          textState = 'received';
        } else if (textState === null) {
          textState = 'received';
        }
      }
      const row: FeedbackRating = Object.freeze({
        target: input.target,
        accountId: input.accountId,
        stars: input.stars,
        text,
        textState: text === null ? null : textState,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      rows.set(key, row);
      return row;
    },

    async withdraw(target: FeedbackTarget, accountId: string): Promise<boolean> {
      return rows.delete(feedbackRowKey(target, accountId));
    },

    async getOwn(target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null> {
      return rows.get(feedbackRowKey(target, accountId)) ?? null;
    },

    async aggregate(target: FeedbackTarget): Promise<FeedbackAggregate> {
      return buildFeedbackAggregate(target, forTarget(target));
    },

    async listApproved(
      target: FeedbackTarget,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackPublicText>> {
      const approved = forTarget(target).filter((row) => row.text !== null && row.textState === 'approved');
      return pageOf(approved, page.limit, page.cursor, (row) =>
        Object.freeze({ stars: row.stars, text: row.text as string, updatedAt: row.updatedAt }),
      );
    },

    async listForModeration(
      target: FeedbackTarget,
      state: FeedbackTextState,
      page: { readonly limit: number; readonly cursor: string | null },
    ): Promise<FeedbackPage<FeedbackModerationText>> {
      const selected = forTarget(target).filter((row) => row.text !== null && row.textState === state);
      return pageOf(selected, page.limit, page.cursor, (row) =>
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
      const key = feedbackRowKey(target, accountId);
      const existing = rows.get(key);
      if (!existing || existing.text === null) return null;
      const row: FeedbackRating = Object.freeze({ ...existing, textState: decision, updatedAt: now });
      rows.set(key, row);
      return row;
    },

    async eraseAccount(accountId: string): Promise<number> {
      let deleted = 0;
      for (const [key, row] of rows) {
        if (row.accountId === accountId) {
          rows.delete(key);
          deleted += 1;
        }
      }
      return deleted;
    },
  });
};
