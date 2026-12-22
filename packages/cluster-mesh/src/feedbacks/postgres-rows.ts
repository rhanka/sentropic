import { decodeFeedbackCursor } from './paging.js';
import type { FeedbackRating, FeedbackTextState } from './contract.js';

export const RATING_COLUMNS =
  'app, target_kind, target_id, account_id, stars, text, text_state, created_at, updated_at';

const toIso = (value: unknown): string => {
  if (value instanceof Date) return value.toISOString();
  return String(value);
};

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
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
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
