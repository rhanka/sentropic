import { decodeFeedbackCursor } from './paging.js';
import type {
  FeedbackActorKind,
  FeedbackDecisionRecord,
  FeedbackRating,
  FeedbackReasonCode,
  FeedbackTextState,
  FeedbackVerdict,
} from './contract.js';

export const RATING_COLUMNS =
  'app, target_kind, target_id, account_id, stars, text, text_state, text_revision, text_changed_at, created_at, updated_at';

export const DECISION_COLUMNS =
  'app, target_kind, target_id, account_id, revision, verdict, actor_kind, actor_ref, reason_code, decided_at';

const toIso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  return String(value);
};

const toIsoOrNull = (value: unknown): string | null =>
  value === null || value === undefined ? null : toIso(value);

export const ratingFromRow = (row: Readonly<Record<string, unknown>>): FeedbackRating =>
  Object.freeze({
    target: Object.freeze({
      app: String(row.app),
      kind: String(row.target_kind),
      id: String(row.target_id),
    }),
    accountId: String(row.account_id),
    stars: Number(row.stars),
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

export const decisionFromRow = (row: Readonly<Record<string, unknown>>): FeedbackDecisionRecord =>
  Object.freeze({
    target: Object.freeze({
      app: String(row.app),
      kind: String(row.target_kind),
      id: String(row.target_id),
    }),
    accountId: String(row.account_id),
    revision: Number(row.revision),
    verdict: String(row.verdict) as FeedbackVerdict,
    actorKind: String(row.actor_kind) as FeedbackActorKind,
    actorRef: String(row.actor_ref),
    reasonCode:
      row.reason_code === null || row.reason_code === undefined
        ? null
        : (String(row.reason_code) as FeedbackReasonCode),
    decidedAt: toIso(row.decided_at),
  });

/** The account a list cursor continues after, read from the opaque text key. */
export const cursorAccount = (cursor: string | null): string | null => {
  if (cursor === null) return null;
  const decoded = decodeFeedbackCursor(cursor);
  if (decoded === null) return null;
  try {
    const parts: unknown = JSON.parse(decoded.key);
    if (Array.isArray(parts) && typeof parts[3] === 'string') return parts[3];
  } catch {
    return null;
  }
  return null;
};

/** The (kind, id, account) tail of a waiting cursor key; nulls when there is no cursor. */
export const cursorWaitingParts = (
  cursor: string | null,
): { readonly kind: string | null; readonly id: string | null; readonly account: string | null } => {
  const empty = { kind: null, id: null, account: null } as const;
  if (cursor === null) return empty;
  const decoded = decodeFeedbackCursor(cursor);
  if (decoded === null) return empty;
  try {
    const parts: unknown = JSON.parse(decoded.key);
    if (Array.isArray(parts) && typeof parts[0] === 'string' && typeof parts[1] === 'string' && typeof parts[2] === 'string') {
      return { kind: parts[0], id: parts[1], account: parts[2] };
    }
  } catch {
    return empty;
  }
  return empty;
};
