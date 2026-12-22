import type {
  FeedbackAggregate,
  FeedbackPage,
  FeedbackPublicText,
  FeedbackModerationText,
  FeedbackRating,
  FeedbackTarget,
  FeedbackTextState,
} from './contract.js';

/**
 * What the host application decides. The module never decides about age or accounts:
 * a text is written only when `canWriteText` explicitly resolves to true.
 */
export interface FeedbacksAuthority {
  /** The signed-in account of the caller, or null when anonymous. */
  identify(request: unknown): Promise<string | null>;
  /** May this account rate this target? */
  canRate(accountId: string, target: FeedbackTarget): Promise<boolean>;
  /** Is this account a moderator of this application? */
  isModerator(accountId: string, app: string): Promise<boolean>;
  /** May this account write a text in this application? Must be explicit: false or throw means no text. */
  canWriteText(accountId: string, app: string): Promise<boolean>;
}

/** Write budget per account. The router consumes one unit per write attempt. */
export interface FeedbacksWriteLimiter {
  consume(accountId: string): Promise<boolean>;
}

/**
 * One write of a rating. `text` follows the contract rules:
 * undefined keeps the current text, null clears it, a string replaces it (back to `received` when changed).
 */
export interface FeedbackPut {
  readonly target: FeedbackTarget;
  readonly accountId: string;
  readonly stars: number;
  readonly text?: string | null;
}

export interface FeedbacksStorage {
  put(input: FeedbackPut, now: string): Promise<FeedbackRating>;
  withdraw(target: FeedbackTarget, accountId: string): Promise<boolean>;
  getOwn(target: FeedbackTarget, accountId: string): Promise<FeedbackRating | null>;
  aggregate(target: FeedbackTarget): Promise<FeedbackAggregate>;
  listApproved(
    target: FeedbackTarget,
    page: { readonly limit: number; readonly cursor: string | null },
  ): Promise<FeedbackPage<FeedbackPublicText>>;
  listForModeration(
    target: FeedbackTarget,
    state: FeedbackTextState,
    page: { readonly limit: number; readonly cursor: string | null },
  ): Promise<FeedbackPage<FeedbackModerationText>>;
  decide(
    target: FeedbackTarget,
    accountId: string,
    decision: 'approved' | 'refused',
    now: string,
  ): Promise<FeedbackRating | null>;
  /** Deletes everything written by one account, across every app, in one call. */
  eraseAccount(accountId: string): Promise<number>;
}
