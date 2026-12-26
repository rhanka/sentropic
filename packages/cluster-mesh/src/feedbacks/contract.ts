import { createHash } from 'node:crypto';

/** One rated thing: an application, a kind inside it, and an id inside the kind. */
export interface FeedbackTarget {
  readonly app: string;
  readonly kind: string;
  readonly id: string;
}

/** Review state of the optional text attached to a rating. */
export type FeedbackTextState = 'received' | 'approved' | 'refused';

/**
 * One rating as answered. `reference` is the random identifier of the row, created at its
 * first insert; the account id that wrote the rating never appears in an answer.
 */
export interface FeedbackRating {
  readonly reference: string;
  readonly target: FeedbackTarget;
  readonly stars: number;
  readonly text: string | null;
  readonly textState: FeedbackTextState | null;
  readonly version: string | null;
  /** Grows at each change of the text; 0 while the row carries no text. */
  readonly textRevision: number;
  /** Date of the last text change, or null while the row carries no text. */
  readonly textChangedAt: string | null;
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

/** Who may decide: a signed-in human, or an automatic reviewer running in the host. */
export type FeedbackActorKind = 'human' | 'automatic';

export interface FeedbackDecisionActor {
  readonly kind: FeedbackActorKind;
  /** Opaque actor reference: an account reference for a human, a service reference for an automatic reviewer. */
  readonly ref: string;
  /** Human only: the host already proved this account moderates the app. */
  readonly isModerator?: boolean;
}

export type FeedbackVerdict = 'approved' | 'refused';

/** Closed list of short decision reason codes; `ok` only tells an approval apart from a refusal. */
export const FEEDBACK_REASON_CODES = Object.freeze(['ok', 'spam', 'abuse', 'off_topic', 'legal', 'other'] as const);
export type FeedbackReasonCode = (typeof FEEDBACK_REASON_CODES)[number];

/** Neutral actor value kept in storage when the deciding account is erased; never an account id. */
export const FEEDBACKS_ERASED_ACTOR_REF = 'erased';

/**
 * One append-only decision record as answered: the rating reference only. The account id of
 * the author and the reference of the actor stay in internal storage columns, for erasure.
 */
export interface FeedbackDecisionRecord {
  readonly reference: string;
  readonly target: FeedbackTarget;
  readonly revision: number;
  readonly verdict: FeedbackVerdict;
  readonly actorKind: FeedbackActorKind;
  readonly reasonCode: FeedbackReasonCode | null;
  readonly decidedAt: string;
}

/** A text shown to its author or to a moderator of the app. Never carries the author account id. */
export interface FeedbackModerationText {
  readonly reference: string;
  readonly target: FeedbackTarget;
  readonly stars: number;
  readonly text: string | null;
  readonly textState: FeedbackTextState;
  readonly revision: number;
  readonly changedAt: string | null;
  readonly updatedAt: string;
}

/** One waiting text for the batch reviewer: oldest change first, never an account id. */
export interface FeedbackWaitingText {
  readonly reference: string;
  readonly target: FeedbackTarget;
  readonly text: string;
  readonly revision: number;
  readonly changedAt: string;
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
  | 'invalid_version'
  | 'invalid_cursor'
  | 'invalid_decision'
  | 'stale_revision'
  | 'batch_too_large'
  | 'unauthenticated'
  | 'adult_required'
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
const TARGET_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

export const isFeedbackSegment = (value: unknown): value is string =>
  typeof value === 'string' && SEGMENT_PATTERN.test(value);

export const isFeedbackTargetId = (value: unknown): value is string =>
  typeof value === 'string' && TARGET_ID_PATTERN.test(value);

export const requireFeedbackVersion = (value: unknown): string => {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) throw new FeedbackError('invalid_version', 400);
  return value;
};

export const requireFeedbackTarget = (value: unknown): FeedbackTarget => {
  if (typeof value !== 'object' || value === null) throw new FeedbackError('invalid_target', 400);
  const { app, kind, id } = value as Record<string, unknown>;
  if (!isFeedbackSegment(app) || !isFeedbackSegment(kind) || !isFeedbackTargetId(id)) {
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
  if (trimmed.length === 0 || trimmed.length > FEEDBACKS_TEXT_MAX_LENGTH || trimmed.includes('\0')) {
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

export const requireFeedbackRevision = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new FeedbackError('invalid_decision', 400);
  }
  return value;
};

export const requireFeedbackReasonCode = (value: unknown): FeedbackReasonCode | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && (FEEDBACK_REASON_CODES as readonly string[]).includes(value)) {
    return value as FeedbackReasonCode;
  }
  throw new FeedbackError('invalid_decision', 400);
};

export const requireFeedbackActor = (value: unknown): FeedbackDecisionActor => {
  if (typeof value !== 'object' || value === null) throw new FeedbackError('invalid_decision', 400);
  const { kind, ref, isModerator } = value as Record<string, unknown>;
  if ((kind !== 'human' && kind !== 'automatic') || typeof ref !== 'string' || ref.length === 0 || ref.length > 256 || /\s/.test(ref)) {
    throw new FeedbackError('invalid_decision', 400);
  }
  return Object.freeze({ kind, ref, ...(isModerator === true ? { isModerator: true } : {}) });
};

/** Digest of the contract surface, in the style of the comments module digest. */
export const FEEDBACKS_CONTRACT_DIGEST = createHash('sha256')
  .update(
    JSON.stringify([
      'feedbacks-contract-v4',
      FEEDBACKS_TEXT_MAX_LENGTH,
      FEEDBACKS_WRITE_LIMIT_PER_MINUTE,
      ['received', 'approved', 'refused'],
      FEEDBACK_REASON_CODES,
    ]),
  )
  .digest('hex');
