import { createHash } from 'node:crypto';

/** One rated thing: an application, a kind inside it, and an id inside the kind. */
export interface FeedbackTarget {
  readonly app: string;
  readonly kind: string;
  readonly id: string;
}

/** Review state of the optional text attached to a rating. */
export type FeedbackTextState = 'received' | 'approved' | 'refused';

/** One stored rating row. `accountId` is an opaque host reference, never a name or an address. */
export interface FeedbackRating {
  readonly target: FeedbackTarget;
  readonly accountId: string;
  readonly stars: number;
  readonly text: string | null;
  readonly textState: FeedbackTextState | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Public aggregate for one target, computed from ratings only. */
export interface FeedbackAggregate {
  readonly target: FeedbackTarget;
  readonly count: number;
  readonly average: number | null;
}

/** A text shown to everyone: approved only, and never with its author. */
export interface FeedbackPublicText {
  readonly stars: number;
  readonly text: string;
  readonly updatedAt: string;
}

/** A text shown to its author or to a moderator of the app. */
export interface FeedbackModerationText {
  readonly target: FeedbackTarget;
  readonly accountRef: string;
  readonly stars: number;
  readonly text: string | null;
  readonly textState: FeedbackTextState;
  readonly updatedAt: string;
}

export interface FeedbackPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
}

export const FEEDBACKS_TEXT_MAX_LENGTH = 500;
export const FEEDBACKS_PAGE_DEFAULT_LIMIT = 20;
export const FEEDBACKS_PAGE_MAX_LIMIT = 50;
export const FEEDBACKS_WRITE_LIMIT_PER_MINUTE = 30;

export type FeedbackErrorCode =
  | 'invalid_target'
  | 'invalid_rating'
  | 'invalid_text'
  | 'invalid_cursor'
  | 'invalid_decision'
  | 'unauthenticated'
  | 'denied'
  | 'text_not_allowed'
  | 'forbidden'
  | 'not_found'
  | 'origin_mismatch'
  | 'invalid_content_type'
  | 'rate_limited';

export class FeedbackError extends Error {
  readonly code: FeedbackErrorCode;
  readonly status: number;
  constructor(code: FeedbackErrorCode, status: number) {
    super(code);
    this.name = 'FeedbackError';
    this.code = code;
    this.status = status;
  }
}

const SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const isFeedbackSegment = (value: unknown): value is string =>
  typeof value === 'string' && SEGMENT_PATTERN.test(value);

export const requireFeedbackTarget = (value: unknown): FeedbackTarget => {
  if (typeof value !== 'object' || value === null) throw new FeedbackError('invalid_target', 400);
  const { app, kind, id } = value as Record<string, unknown>;
  if (!isFeedbackSegment(app) || !isFeedbackSegment(kind) || !isFeedbackSegment(id)) {
    throw new FeedbackError('invalid_target', 400);
  }
  return Object.freeze({ app, kind, id });
};

export const requireFeedbackStars = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
    throw new FeedbackError('invalid_rating', 400);
  }
  return value;
};

/**
 * Normalises the optional text of a rating write.
 * `undefined` means "unchanged", `null` means "clear", a string is trimmed and must hold 1 to 500 characters.
 */
export const normalizeFeedbackText = (value: unknown): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') throw new FeedbackError('invalid_text', 400);
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > FEEDBACKS_TEXT_MAX_LENGTH) {
    throw new FeedbackError('invalid_text', 400);
  }
  return trimmed;
};

export const requireFeedbackTextState = (value: unknown): FeedbackTextState => {
  if (value === 'approved' || value === 'refused' || value === 'received') return value;
  throw new FeedbackError('invalid_decision', 400);
};

export const requireFeedbackDecision = (value: unknown): 'approved' | 'refused' => {
  if (value === 'approved' || value === 'refused') return value;
  throw new FeedbackError('invalid_decision', 400);
};

/** Digest of the contract surface, in the style of the comments module digest. */
export const FEEDBACKS_CONTRACT_DIGEST = createHash('sha256')
  .update(
    JSON.stringify([
      'feedbacks-contract-v1',
      FEEDBACKS_TEXT_MAX_LENGTH,
      FEEDBACKS_WRITE_LIMIT_PER_MINUTE,
      ['received', 'approved', 'refused'],
    ]),
  )
  .digest('hex');
