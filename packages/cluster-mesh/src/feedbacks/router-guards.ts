import { FeedbackError, type FeedbackRating } from './contract.js';

export const FEEDBACKS_GENERIC_MESSAGE = 'Feedbacks operation could not be completed';
export const FEEDBACKS_MAX_BODY_CHARS = 8192;

interface HeaderReader {
  header(name: string): string | undefined;
}

export const ownRatingDto = (row: FeedbackRating) => ({
  reference: row.reference,
  target: row.target,
  stars: row.stars,
  text: row.text,
  textState: row.textState,
  textRevision: row.textRevision,
  textChangedAt: row.textChangedAt,
  updatedAt: row.updatedAt,
});

export const assertAllowedKeys = (record: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new FeedbackError('invalid_target', 400);
  }
};

/** Same-origin check for writes: the Origin host must be the request Host. */
export const assertSameOrigin = (request: HeaderReader): void => {
  const origin = request.header('origin');
  const host = request.header('host');
  if (!origin || !host) throw new FeedbackError('origin_mismatch', 403);
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new FeedbackError('origin_mismatch', 403);
  }
  if (originHost !== host) throw new FeedbackError('origin_mismatch', 403);
};

/** Same-origin, JSON content type, size cap, then a JSON object body. */
export const readJsonBody = async (
  request: HeaderReader & { text(): Promise<string> },
): Promise<Record<string, unknown>> => {
  assertSameOrigin(request);
  const contentType = request.header('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new FeedbackError('invalid_content_type', 415);
  }
  const raw = await request.text();
  if (raw.length > FEEDBACKS_MAX_BODY_CHARS) throw new FeedbackError('invalid_text', 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new FeedbackError('invalid_target', 400);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new FeedbackError('invalid_target', 400);
  }
  return parsed as Record<string, unknown>;
};
