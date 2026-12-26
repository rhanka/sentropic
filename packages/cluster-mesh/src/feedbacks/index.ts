import '../modules/topology-guard.js';

export {
  FEEDBACKS_CONTRACT_DIGEST,
  FEEDBACKS_ERASED_ACTOR_REF,
  FEEDBACKS_PAGE_DEFAULT_LIMIT,
  FEEDBACKS_PAGE_MAX_LIMIT,
  FEEDBACK_REASON_CODES,
  FEEDBACKS_TEXT_MAX_LENGTH,
  FEEDBACKS_WRITE_LIMIT_PER_MINUTE,
  FeedbackError,
  isFeedbackSegment,
  normalizeFeedbackText,
  requireFeedbackActor,
  requireFeedbackDecision,
  requireFeedbackReasonCode,
  requireFeedbackRevision,
  requireFeedbackStars,
  requireFeedbackTarget,
  requireFeedbackTextState,
  requireFeedbackVersion,
  type FeedbackActorKind,
  type FeedbackAggregate,
  type FeedbackDecisionActor,
  type FeedbackDecisionRecord,
  type FeedbackErrorCode,
  type FeedbackModerationText,
  type FeedbackPage,
  type FeedbackPublicText,
  type FeedbackRating,
  type FeedbackReasonCode,
  type FeedbackTarget,
  type FeedbackTextState,
  type FeedbackVerdict,
  type FeedbackWaitingText,
} from './contract.js';
export {
  buildFeedbackAggregate,
  decodeFeedbackCursor,
  decodeFeedbackReference,
  encodeFeedbackCursor,
  feedbackAverage,
  feedbackRowKey,
  feedbackTextKey,
  feedbackWaitingKey,
  isFeedbackReference,
  requireFeedbackLimit,
  type FeedbackCursorPayload,
} from './paging.js';
export type {
  FeedbackBulkEntry,
  FeedbackBulkOptions,
  FeedbackBulkResult,
  FeedbackBulkStatus,
  FeedbackDecideOptions,
  FeedbackPut,
  FeedbackRatingsFilter,
  FeedbacksAuthority,
  FeedbacksStorage,
  FeedbacksWriteLimiter,
} from './storage.js';
export { createFeedbacksWriteLimiter } from './limiter.js';
export { createMemoryFeedbacksStorage } from './memory.js';
export {
  createPostgresFeedbacksStorage,
  type FeedbacksPgExecutor,
  type FeedbacksPostgresOptions,
} from './postgres.js';
export { createFeedbacksRouter, type FeedbacksRouterOptions } from './router.js';
