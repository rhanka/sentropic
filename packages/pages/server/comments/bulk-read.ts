import type { CommentsHead, ListingPage } from './assemble.ts';

export const THREADS_BULK_TAIL = '/threads/bulk';
export const BULK_RESOURCE_LIMIT = 24;

export interface LifecyclePage {
  closed: boolean | null;
  head: string | null;
  nextCursor: string | null;
}

/** A page with no state-changing event leaves the state of the preceding page intact. */
export function projectLifecycle(page: ListingPage): LifecyclePage {
  let closed: boolean | null = null;
  let head: string | null = null;
  for (const record of page.records) {
    if (record?.kind !== 'lifecycle-event') continue;
    if (typeof record.hash === 'string' && record.hash.length > 0) head = record.hash;
    if (record.action === 'archive' || record.action === 'tombstone') closed = true;
    else if (record.action === 'restore') closed = false;
  }
  return { closed, head, nextCursor: page.nextCursor };
}

export interface BulkThreadPage {
  threadId: string;
  /** The authorized annotation head when it is outside this resource page. */
  annotation?: Extract<CommentsHead, { kind: 'annotation-revision' }>;
  comments: ListingPage | null;
  lifecycle: LifecyclePage | null;
}

export interface BulkCommentsPage extends ListingPage {
  threads: BulkThreadPage[];
}

/** Each resource page and the first two child pages have fixed record limits. */
export async function bulkCommentsPage(page: ListingPage, readThread: (threadId: string, annotationId: string | null) => Promise<BulkThreadPage>,
  signal?: AbortSignal): Promise<BulkCommentsPage> {
  const heads = page.records.filter(record => record.kind === 'thread-structure-revision');
  const threads: BulkThreadPage[] = [];
  for (let at = 0; at < heads.length; at += 3) {
    signal?.throwIfAborted();
    const batch = await Promise.allSettled(heads.slice(at, at + 3)
      .map(({ threadId, annotationId }) => readThread(threadId, annotationId)));
    batch.forEach((result, index) => threads.push(result.status === 'fulfilled' ? result.value :
      { threadId: heads[at + index].threadId, comments: null, lifecycle: null }));
  }
  return { ...page, threads };
}
