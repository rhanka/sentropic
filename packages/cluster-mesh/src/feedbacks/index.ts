import '../modules/topology-guard.js';

export {
  FEEDBACKS_CONTRACT_DIGEST,
  FEEDBACKS_PAGE_DEFAULT_LIMIT,
  FEEDBACKS_PAGE_MAX_LIMIT,
  FEEDBACKS_TEXT_MAX_LENGTH,
  FEEDBACKS_WRITE_LIMIT_PER_MINUTE,
  FeedbackError,
  isFeedbackSegment,
  normalizeFeedbackText,
  requireFeedbackDecision,
  requireFeedbackStars,
  requireFeedbackTarget,
  requireFeedbackTextState,
  type FeedbackAggregate,
  type FeedbackErrorCode,
  type FeedbackModerationText,
  type FeedbackPage,
  type FeedbackPublicText,
  type FeedbackRating,
  type FeedbackTarget,
  type FeedbackTextState,
} from './contract.js';
export {
  buildFeedbackAggregate,
  decodeFeedbackCursor,
  encodeFeedbackCursor,
  feedbackAverage,
  feedbackRowKey,
  feedbackTextKey,
  requireFeedbackLimit,
} from './paging.js';
export type {
  FeedbackPut,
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
