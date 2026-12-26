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

/** Total-order tiebreak of one rating list: its random reference, unique per row. */
export const feedbackTextKey = (row: FeedbackRating): string => row.reference;

/** Total-order tiebreak of the waiting list: its random reference, unique per row. */
export const feedbackWaitingKey = (row: FeedbackRating): string => row.reference;

const FEEDBACK_REFERENCE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A rating reference is the random identifier of one row; nothing else is a reference. */
export const isFeedbackReference = (value: unknown): value is string =>
  typeof value === 'string' && FEEDBACK_REFERENCE_PATTERN.test(value);

export const decodeFeedbackReference = (value: unknown): string | null =>
  isFeedbackReference(value) ? value : null;

/** A cursor carries one date and one identifier: a rating reference, or a decision sequence number. */
export interface FeedbackCursorPayload {
  readonly updatedAt: string;
  readonly id: string;
}

export const encodeFeedbackCursor = (updatedAt: string, id: string): string =>
  Buffer.from(JSON.stringify({ updatedAt, id }), 'utf8').toString('base64url');

export const isFeedbackDate = (value: string): boolean => {
  const date = new Date(value);
  return /^(?!0000)\d{4}-/.test(value) && Number.isFinite(date.getTime()) && date.toISOString() === value;
};

export const requireFeedbackDate = (value: string | undefined): string | undefined => {
  if (value === undefined || (typeof value === 'string' && isFeedbackDate(value))) return value;
  throw new FeedbackError('invalid_target', 400);
};

export const decodeFeedbackCursor = (value: string | undefined): FeedbackCursorPayload | null => {
  if (value === undefined) return null;
  try {
    if (typeof value !== 'string' || value.length === 0 || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) {
      throw new FeedbackError('invalid_cursor', 400);
    }
    const parsed: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new FeedbackError('invalid_cursor', 400);
    const keys = Object.keys(parsed).sort();
    if (keys.length !== 2 || keys[0] !== 'id' || keys[1] !== 'updatedAt') {
      throw new FeedbackError('invalid_cursor', 400);
    }
    const { updatedAt, id } = parsed as Record<string, unknown>;
    if (typeof updatedAt !== 'string' || typeof id !== 'string' || id.length === 0 || id.length > 64 || /\s/.test(id)) {
      throw new FeedbackError('invalid_cursor', 400);
    }
    if (!isFeedbackDate(updatedAt) ||
        encodeFeedbackCursor(updatedAt, id) !== value) throw new FeedbackError('invalid_cursor', 400);
    return { updatedAt, id };
  } catch (error) {
    if (error instanceof FeedbackError) throw error;
    throw new FeedbackError('invalid_cursor', 400);
  }
};

export const decodeRatingCursor = (value: string | undefined): FeedbackCursorPayload | null => {
  const position = decodeFeedbackCursor(value);
  if (position && !isFeedbackReference(position.id)) throw new FeedbackError('invalid_cursor', 400);
  return position;
};

export const requireDecisionCursorId = (id: string): void => {
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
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
