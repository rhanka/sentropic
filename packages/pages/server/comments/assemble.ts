import { readPin, type ReviewAnchor } from '../../core/src/review/anchor.ts';
// CP3a: fail-closed assembly of LST1/LST2 head records into thread rows (D12 §4.5).
// No node builtins: the shell bundles this module for the browser (CP3b's list()).
import type { CanonicalChainRecord } from '@sentropic/comments';
import { pageResource, type D12Ctx } from './validate-d12.ts';

// Same semantics as node:util isDeepStrictEqual for the plain JSON-shaped
// resource/scope values compared here (primitives, arrays, plain objects).
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
      a.every((value, index) => deepEqual(value, b[index]));
  }
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  return aKeys.length === bKeys.length && aKeys.every((key, index) =>
    key === bKeys[index] && deepEqual((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

export type CommentsHead = CanonicalChainRecord;

type AnnotationHead = Extract<CanonicalChainRecord, { kind: 'annotation-revision' }>;
type ThreadHead = Extract<CanonicalChainRecord, { kind: 'thread-structure-revision' }>;
type CommentHead = Extract<CanonicalChainRecord, { kind: 'comment-revision' }>;

export interface AssembledRow {
  readonly commentId: string;
  readonly threadId: string;
  readonly parentCommentId: string | null;
  readonly text: string;
  readonly sectionKey: string;
  readonly annotationHash: string;
  readonly structureHash: string;
}

export interface AssembledThread {
  readonly reviewAnchor?: ReviewAnchor;
  readonly threadId: string;
  readonly sectionKey: string;
  readonly annotationId: string;
  /** Release the annotation anchor was rendered against, when the head carries one. */
  readonly releaseId: string | null;
  readonly annotationHash: string;
  readonly structureHash: string;
  readonly registeredAt?: number;
  readonly rows: readonly AssembledRow[];
}

interface VisibleThread {
  readonly thread: ThreadHead;
  readonly annotation: AnnotationHead;
  readonly sectionKey: string;
}

const LST2_BATCH_SIZE = 8;

// §4.5: a thread contributes rows only when its annotation head is exactly one
// `ui` binding on PAGE and carries no secondary binding. Anything else (including
// structurally broken heads) hides the whole thread without throwing; the
// annotation body is never consulted on read.
export function sectionOf(annotation: AnnotationHead | null, ownPage: ReturnType<typeof pageResource>): string | null {
  if (!annotation || !Array.isArray(annotation.secondary) || annotation.secondary.length !== 0) return null;
  if (!Array.isArray(annotation.visualAnchors) || annotation.visualAnchors.length !== 1) return null;
  const anchor = annotation.visualAnchors[0]?.anchor;
  if (!anchor || anchor.kind !== 'ui' || typeof anchor.surfaceKey !== 'string' || !deepEqual(anchor.resource, ownPage)) return null;
  return anchor.surfaceKey;
}

export function renderVersionOf(annotation: AnnotationHead): string | null {
  const version = (annotation.visualAnchors[0]?.anchor as { renderVersion?: unknown } | undefined)?.renderVersion;
  return typeof version === 'string' ? version : null;
}

export function reviewAnchorOf(annotation: AnnotationHead) {
  const release = renderVersionOf(annotation) ?? '';
  // Preview builds wrote metadata into the body. Read those records too.
  return readPin(annotation.visualAnchors[0].shapeId, release) ?? readPin(annotation.body?.text, release);
}

function visibleThreads(records: readonly CommentsHead[], ctx: D12Ctx): VisibleThread[] {
  const ownPage = pageResource(ctx);
  const annotations = new Map<string, { annotation: AnnotationHead; sectionKey: string }>();
  for (const record of records) {
    if (!record || record.kind !== 'annotation-revision') continue;
    const sectionKey = sectionOf(record, ownPage);
    if (sectionKey !== null) annotations.set(record.annotationId, { annotation: record, sectionKey });
    else annotations.delete(record.annotationId);
  }
  const visible: VisibleThread[] = [];
  for (const record of records) {
    if (!record || record.kind !== 'thread-structure-revision' || record.annotationId === null) continue;
    // Absence of a listed annotation head and non-D1 annotation shape both hide the thread (§4.5).
    const entry = annotations.get(record.annotationId);
    if (entry) visible.push({ thread: record, annotation: entry.annotation, sectionKey: entry.sectionKey });
  }
  return visible;
}

function assembleWithComments(visible: readonly VisibleThread[], comments: readonly CommentHead[]): AssembledThread[] {
  const byThread = new Map<string, CommentHead[]>();
  for (const comment of comments) {
    const list = byThread.get(comment.threadId);
    if (list) list.push(comment);
    else byThread.set(comment.threadId, [comment]);
  }
  const assembled: AssembledThread[] = [];
  for (const { thread, annotation, sectionKey } of visible) {
    const own = byThread.get(thread.threadId);
    if (!own?.length) continue;
    const rows = own.map((comment) => ({
      commentId: comment.commentId, threadId: thread.threadId, parentCommentId: comment.parentCommentId,
      text: comment.body.text, sectionKey, annotationHash: annotation.hash, structureHash: thread.hash,
    }));
    const reviewAnchor = reviewAnchorOf(annotation);
    assembled.push({ threadId: thread.threadId, sectionKey, annotationId: annotation.annotationId,
      releaseId: renderVersionOf(annotation),
      registeredAt: thread.provenance?.registration?.registeredAt,
      ...(reviewAnchor ? { reviewAnchor } : {}),
      annotationHash: annotation.hash, structureHash: thread.hash, rows });
  }
  return assembled;
}

/** Per-record listing state, aligned with `records` by index (cluster-mesh 0.30+). */
export interface ListingState { readonly archived?: boolean; readonly author?: string; readonly createdAt?: number; readonly editedAt?: number | null }
export interface ListingPage {
  records: readonly CommentsHead[];
  /** 0.30+ sends one state per record; older servers omit the field. */
  states?: readonly (ListingState | undefined)[];
  nextCursor: string | null;
}
// CP3a fetch half: LST1 paged to exhaustion, §4.5 applied once before LST2, then
// LST2 paged to exhaustion in bounded batches of at most 8 concurrent reads; no
// GET-by-id fallback exists (§6, REVIEW m10).
export type ListingReader = (list: { kind: 'by-resource' } | { kind: 'by-thread'; threadId: string },
  cursor: string | null) => Promise<ListingPage>;

// 0.30 refuses a pre-0.30 by-thread cursor with 400 invalid-request: pre-0.30 paged
// by the raw chain key (`comments-chain-v1:<sha256>`), 0.30 decodes only base64url
// {v:1, createdAt, commentId}. By-resource cursors are the same chain key in both
// versions. The server sends no cursor-specific error code, so a same-shaped 400
// from another cause still restarts: discrimination stays partial.
async function pages(read: ListingReader, list: Parameters<ListingReader>[0]): Promise<CommentsHead[]> {
  const out: CommentsHead[] = [];
  const seen = new Set<string>();
  let restarted = false;
  for (let cursor: string | null = null; ;) {
    let page: ListingPage;
    try {
      page = await read(list, cursor);
    } catch (error) {
      const e = error as { status?: unknown; code?: unknown } | null;
      // A refused pre-0.30 by-thread cursor restarts from page 1 exactly once (no loop).
      if (!restarted && list.kind === 'by-thread' && cursor !== null && cursor.startsWith('comments-chain-v1:') &&
          e?.status === 400 && e?.code === 'invalid-request') {
        restarted = true; out.length = 0; seen.clear(); cursor = null; continue;
      }
      throw error;
    }
    out.push(...page.records);
    if (page.nextCursor === null || seen.has(page.nextCursor)) return out;
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}

export async function fetchThreads(read: ListingReader, ctx: D12Ctx): Promise<AssembledThread[]> {
  const resource = await pages(read, { kind: 'by-resource' });
  const visible = visibleThreads(resource, ctx);
  const comments: CommentHead[] = [];
  for (let i = 0; i < visible.length; i += LST2_BATCH_SIZE) {
    const batch = await Promise.all(visible.slice(i, i + LST2_BATCH_SIZE)
      .map(({ thread }) => pages(read, { kind: 'by-thread', threadId: thread.threadId })));
    for (const records of batch) {
      for (const record of records) if (record.kind === 'comment-revision') comments.push(record);
    }
  }
  return assembleWithComments(visible, comments);
}

export function assembleThreads(records: readonly CommentsHead[], ctx: D12Ctx): AssembledThread[] {
  const comments = records.filter((record): record is CommentHead => Boolean(record) && record.kind === 'comment-revision');
  return assembleWithComments(visibleThreads(records, ctx), comments);
}
