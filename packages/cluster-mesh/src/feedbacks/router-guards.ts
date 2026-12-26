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
  version: row.version,
  textRevision: row.textRevision,
  textChangedAt: row.textChangedAt,
  updatedAt: row.updatedAt,
});

export const assertAllowedKeys = (record: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new FeedbackError('invalid_target', 400);
  }
};

/** Compare with the public origin configured by the host, including behind a proxy. */
export const assertSameOrigin = (request: HeaderReader, publicOrigin: string): void => {
  if (request.header('origin') !== publicOrigin) throw new FeedbackError('origin_mismatch', 403);
};

export const assertEmptyBody = async (request: Request): Promise<void> => {
  if (!request.body) return;
  const reader = request.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value.byteLength > 0) throw new FeedbackError('invalid_target', 400);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
};

/** Require JSON content type, enforce the size cap, then read a JSON object body. */
export const readJsonBody = async (
  request: HeaderReader & { raw: Request },
): Promise<Record<string, unknown>> => {
  const contentType = request.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') {
    throw new FeedbackError('invalid_content_type', 415);
  }
  const reader = request.raw.body?.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  try {
    if (reader) {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        if (chunk.value.byteLength > FEEDBACKS_MAX_BODY_CHARS * 3) throw new FeedbackError('invalid_text', 413);
        raw += decoder.decode(chunk.value, { stream: true });
        if (raw.length > FEEDBACKS_MAX_BODY_CHARS) throw new FeedbackError('invalid_text', 413);
      }
    }
    raw += decoder.decode();
  } finally {
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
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
  // JSON.parse has already checked the syntax. Scan tokens to detect keys it overwrote.
  const objects: (Set<string> | null)[] = [];
  for (const [token, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?|[{}\[\]]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '[') objects.push(null);
    else if (token === '}' || token === ']') objects.pop();
    else if (colon) {
      const keys = objects.at(-1);
      const key = JSON.parse(token.slice(0, -1)) as string;
      if (keys?.has(key)) throw new FeedbackError('invalid_target', 400);
      keys?.add(key);
    }
  }
  return parsed as Record<string, unknown>;
};
