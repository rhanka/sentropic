import {
  FEEDBACKS_PAGE_DEFAULT_LIMIT,
  FEEDBACKS_PAGE_MAX_LIMIT,
  FeedbackError,
  type FeedbackAggregate,
  type FeedbackRating,
  type FeedbackTarget,
} from './contract.js';

export const requireFeedbackLimit = (value: string | undefined): number => {
  if (value === undefined) return FEEDBACKS_PAGE_DEFAULT_LIMIT;
  if (!/^\d+$/.test(value)) throw new FeedbackError('invalid_cursor', 400);
  const limit = Number(value);
  if (limit < 1 || limit > FEEDBACKS_PAGE_MAX_LIMIT) throw new FeedbackError('invalid_cursor', 400);
  return limit;
};

export const feedbackRowKey = (target: FeedbackTarget, accountId: string): string =>
  JSON.stringify([target.app, target.kind, target.id, accountId]);

export const feedbackTextKey = (row: FeedbackRating): string =>
  JSON.stringify([row.target.app, row.target.kind, row.target.id, row.accountId, row.updatedAt]);

interface FeedbackCursorPayload {
  readonly updatedAt: string;
  readonly key: string;
}

export const encodeFeedbackCursor = (updatedAt: string, key: string): string =>
  Buffer.from(JSON.stringify({ updatedAt, key }), 'utf8').toString('base64url');

export const decodeFeedbackCursor = (value: string | undefined): FeedbackCursorPayload | null => {
  if (value === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null) throw new FeedbackError('invalid_cursor', 400);
    const { updatedAt, key } = parsed as Record<string, unknown>;
    if (typeof updatedAt !== 'string' || typeof key !== 'string' || !updatedAt || !key) {
      throw new FeedbackError('invalid_cursor', 400);
    }
    return { updatedAt, key };
  } catch (error) {
    if (error instanceof FeedbackError) throw error;
    throw new FeedbackError('invalid_cursor', 400);
  }
};

export const feedbackAverage = (sum: number, count: number): number | null =>
  count === 0 ? null : Math.round((sum / count) * 100) / 100;

export const buildFeedbackAggregate = (
  target: FeedbackTarget,
  rows: readonly Pick<FeedbackRating, 'stars'>[],
): FeedbackAggregate => {
  const sum = rows.reduce((total, row) => total + row.stars, 0);
  return Object.freeze({ target, count: rows.length, average: feedbackAverage(sum, rows.length) });
};
