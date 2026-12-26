import type {
  FeedbackActorKind,
  FeedbackDecisionRecord,
  FeedbackRating,
  FeedbackReasonCode,
  FeedbackTextState,
  FeedbackVerdict,
} from './contract.js';

export const RATING_COLUMNS =
  'app, target_kind, target_id, account_id, rating_id, stars, text, text_state, text_revision, text_changed_at, created_at, updated_at, version';

export const DECISION_COLUMNS =
  'app, target_kind, target_id, account_id, rating_id, revision, verdict, actor_kind, actor_ref, reason_code, decided_at';

/** Stored rating row: the account id stays in storage only and never reaches an answer. */
export type StoredFeedbackRating = FeedbackRating & { readonly accountId: string };

const toIso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  return String(value);
};

const toIsoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : toIso(value);

export const ratingFromRow = (row: Readonly<Record<string, unknown>>): StoredFeedbackRating =>
  Object.freeze({
    reference: String(row.rating_id),
    target: Object.freeze({
      app: String(row.app),
      kind: String(row.target_kind),
      id: String(row.target_id),
    }),
    accountId: String(row.account_id),
    stars: Number(row.stars),
    version: row.version == null ? null : String(row.version),
    text: row.text === null || row.text === undefined ? null : String(row.text),
    textState:
      row.text_state === null || row.text_state === undefined
        ? null
        : (String(row.text_state) as FeedbackTextState),
    textRevision: row.text_revision === null || row.text_revision === undefined ? 0 : Number(row.text_revision),
    textChangedAt: row.text === null || row.text === undefined ? null : toIsoOrNull(row.text_changed_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  });

/** The answered form of a stored row: the reference, never the account id. */
export const exposedRating = (row: StoredFeedbackRating): FeedbackRating => Object.freeze({
  reference: row.reference,
  target: row.target,
  stars: row.stars,
  version: row.version,
  text: row.text,
  textState: row.textState,
  textRevision: row.textRevision,
  textChangedAt: row.textChangedAt,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** The answered decision record: author and actor ids stay in their storage columns. */
export const decisionFromRow = (row: Readonly<Record<string, unknown>>): FeedbackDecisionRecord =>
  Object.freeze({
    reference: String(row.rating_id),
    target: Object.freeze({
      app: String(row.app),
      kind: String(row.target_kind),
      id: String(row.target_id),
    }),
    revision: Number(row.revision),
    verdict: String(row.verdict) as FeedbackVerdict,
    actorKind: String(row.actor_kind) as FeedbackActorKind,
    reasonCode:
      row.reason_code === null || row.reason_code === undefined
        ? null
        : (String(row.reason_code) as FeedbackReasonCode),
    decidedAt: toIso(row.decided_at),
  });
