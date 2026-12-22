import type {
  FeedbackAggregate,
  FeedbackDecisionActor,
  FeedbackDecisionRecord,
  FeedbackPage,
  FeedbackPublicText,
  FeedbackModerationText,
  FeedbackRating,
  FeedbackReasonCode,
  FeedbackTarget,
  FeedbackTextState,
  FeedbackVerdict,
  FeedbackWaitingText,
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

/**
 * One revisioned decision. `expectedRevision` names the revision that was read;
 * `expectedState` defaults to `received` and names the state that was read for a reversal.
 */
export interface FeedbackDecideOptions {
  readonly expectedRevision?: number;
  readonly expectedState?: FeedbackTextState;
  readonly actor?: FeedbackDecisionActor;
  readonly reasonCode?: FeedbackReasonCode | null;
}

export interface FeedbackBulkEntry {
  readonly reference: string;
  readonly revision: number;
  readonly verdict: FeedbackVerdict;
  readonly reasonCode?: FeedbackReasonCode | null;
}

export type FeedbackBulkStatus =
  | 'decided'
  | 'stale_revision'
  | 'not_found'
  | 'duplicate'
  | 'invalid_entry'
  | 'forbidden';

export interface FeedbackBulkResult {
  readonly reference: string;
  readonly revision: number;
  readonly status: FeedbackBulkStatus;
}

export interface FeedbackBulkOptions {
  readonly actor: FeedbackDecisionActor;
  readonly now: string;
  /** Caller-chosen batch size bound; there is no hidden default. */
  readonly maxEntries: number;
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
  /** Waiting texts of one app, oldest text change first. */
  listWaiting(
    app: string,
    page: { readonly limit: number; readonly cursor: string | null },
  ): Promise<FeedbackPage<FeedbackWaitingText>>;
  decide(
    target: FeedbackTarget,
    accountId: string,
    decision: FeedbackVerdict,
    now: string,
    options?: FeedbackDecideOptions,
  ): Promise<FeedbackRating | null>;
  /** Same decision, addressed by the random rating reference only. */
  decideByReference(
    reference: string,
    decision: FeedbackVerdict,
    now: string,
    options?: FeedbackDecideOptions,
  ): Promise<FeedbackRating | null>;
  /** The target of one rating reference, or null when no row carries it. */
  targetOfReference(reference: string): Promise<FeedbackTarget | null>;
  /** One result per entry, in entry order; unknown or repeated entries change nothing. */
  decideBulk(entries: readonly FeedbackBulkEntry[], options: FeedbackBulkOptions): Promise<readonly FeedbackBulkResult[]>;
  /** The append-only decision log of one app, newest first, answered by rating reference only. */
  listDecisions(
    filter: { readonly app: string; readonly target?: FeedbackTarget; readonly reference?: string },
    page: { readonly limit: number; readonly cursor: string | null },
  ): Promise<FeedbackPage<FeedbackDecisionRecord>>;
  /**
   * Erases one account across every app, in one call: its ratings and the decisions about its
   * own texts go; decisions it made about other people's texts stay, with a neutral actor.
   */
  eraseAccount(accountId: string): Promise<number>;
}
