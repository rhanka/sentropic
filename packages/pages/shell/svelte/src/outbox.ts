import type { KeptGuard, KeptStore } from '@sentropic/site-header/kept';
import type { PreparedComment, PreparedCreate } from './reader-comments.ts';

export const OUTBOX_PREFIX = 'pages-comment:';
export const OUTBOX_MAX_COMMENTS = 50;
export const OUTBOX_MAX_BODY_BYTES = 8192;
export const OUTBOX_AUTO_SEND_MS = 7 * 24 * 60 * 60 * 1000;
export const OUTBOX_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;
export const OUTBOX_RETRY_DELAY_MS = 30_000;
export const OUTBOX_REQUEST_TIMEOUT_MS = 20_000;

export type OutboxStatus = 'waiting' | 'refused' | 'stale';
export type OutboxRecord = PreparedComment & {
  id: string;
  person: string;
  pageTitle: string;
  createdAt: number;
  status: OutboxStatus;
  refusalCode?: string;
  commentBody?: string;
};

export type OutboxSnapshot = {
  items: OutboxRecord[];
  hidden: boolean;
  sessionEnded: boolean;
};

export type SendStepOutcome =
  | { kind: 'ok'; json?: Record<string, unknown> }
  | { kind: 'waiting' }
  | { kind: 'unauthorized' }
  | { kind: 'person_mismatch' }
  | { kind: 'refused'; stripAccess: boolean; code?: string };

export function buildCreateCommentBody(
  template: PreparedCreate['commentTemplate'], annotationId: string, annotationHash: string, threadHash: string,
): string {
  return JSON.stringify({
    scope: template.scope,
    content: {
      threadId: template.threadId,
      commentId: template.commentId,
      parentCommentId: null,
      structureRevision: { id: template.threadId, hash: threadHash },
      annotationPin: { annotationId, revisionHash: annotationHash },
      body: template.body,
      provenance: template.provenance,
    },
    decisionRef: template.decisionRef,
    expected: template.expected,
    idempotencyKey: template.idempotencyKey,
  });
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  const err = await response.json().catch(() => null) as { code?: string; error?: { code?: string } } | null;
  return err?.code ?? err?.error?.code;
}

export async function checkConflictLanded(
  record: OutboxRecord,
  verify: () => Promise<boolean>,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
): Promise<SendStepOutcome> {
  const mount = `/api/comments/${encodeURIComponent(record.pageId)}`;
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (;;) {
    if (!await verify()) return { kind: 'person_mismatch' };
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    let response: Response;
    try {
      response = await fetchFn(`${mount}/threads/${encodeURIComponent(record.threadId)}/comments?${params}`, {
        credentials: 'same-origin',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'x-pages-release': record.releaseId, 'x-pages-person': record.person },
      });
    } catch { return { kind: 'waiting' }; }
    if (!response.ok) {
      const code = await readErrorCode(response);
      if (response.status === 403 && code === 'person_mismatch') return { kind: 'person_mismatch' };
      if (response.status === 401) return { kind: 'unauthorized' };
      if (response.status === 408 || response.status === 429 || response.status >= 500) return { kind: 'waiting' };
      return { kind: 'refused', stripAccess: false, code: code ?? 'conflict' };
    }
    const page = await response.json().catch(() => null) as { records?: Array<{ kind?: string; commentId?: string }>; nextCursor?: unknown } | null;
    if (!page || !Array.isArray(page.records)) return { kind: 'waiting' };
    if (page.records.some((entry) => entry?.kind === 'comment-revision' && entry.commentId === record.commentId)) {
      return { kind: 'ok' };
    }
    if (typeof page.nextCursor !== 'string' || !page.nextCursor || seen.has(page.nextCursor)) {
      return { kind: 'refused', stripAccess: false, code: 'conflict' };
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function sendOutboxRecord(
  record: OutboxRecord,
  verify: () => Promise<boolean>,
  fetchFn: typeof globalThis.fetch,
  timeoutMs: number,
  saveCommentBody: (body: string) => Promise<void>,
): Promise<SendStepOutcome> {
  const mount = `/api/comments/${encodeURIComponent(record.pageId)}`;
  const postRaw = async (tail: string, body: string): Promise<SendStepOutcome> => {
    if (!await verify()) return { kind: 'person_mismatch' };
    let response: Response;
    try {
      response = await fetchFn(mount + tail, {
        method: 'POST',
        credentials: 'same-origin',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json', 'x-pages-release': record.releaseId, 'x-pages-person': record.person },
        body,
      });
    } catch { return { kind: 'waiting' }; }
    if (response.ok) return { kind: 'ok', json: (await response.json().catch(() => ({}))) as Record<string, unknown> };
    const code = await readErrorCode(response);
    if (response.status === 403 && code === 'person_mismatch') return { kind: 'person_mismatch' };
    if (response.status === 401) return { kind: 'unauthorized' };
    if (response.status === 408 || response.status === 429 || response.status >= 500) return { kind: 'waiting' };
    if (response.status === 409) return checkConflictLanded(record, verify, fetchFn, timeoutMs);
    return { kind: 'refused', stripAccess: response.status === 403 || response.status === 404, code };
  };
  if (record.kind === 'reply') return postRaw('/', record.commentBody);
  const annotation = await postRaw('/annotations', record.annotationBody);
  if (annotation.kind !== 'ok') return annotation;
  const thread = await postRaw('/threads', record.threadBody);
  if (thread.kind !== 'ok') return thread;
  const body = record.commentBody ?? buildCreateCommentBody(
    record.commentTemplate, record.annotationId, String(annotation.json?.hash ?? ''), String(thread.json?.hash ?? ''),
  );
  if (!record.commentBody) await saveCommentBody(body);
  return postRaw('/', body);
}

export type OutboxGuard = KeptGuard;
export type OutboxKeptStore = KeptStore;
