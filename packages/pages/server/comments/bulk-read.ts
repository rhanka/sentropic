import type { ListingPage } from './assemble.ts';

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
  comments: ListingPage | null;
  lifecycle: LifecyclePage | null;
}

export interface BulkCommentsPage extends ListingPage {
  threads: BulkThreadPage[];
}

/** Each resource page and the first two child pages have fixed record limits. */
export async function bulkCommentsPage(page: ListingPage, readThread: (threadId: string) => Promise<BulkThreadPage>,
  signal?: AbortSignal): Promise<BulkCommentsPage> {
  const ids = page.records.flatMap(record => record.kind === 'thread-structure-revision' ? [record.threadId] : []);
  const threads: BulkThreadPage[] = [];
  for (let at = 0; at < ids.length; at += 3) {
    signal?.throwIfAborted();
    const batch = await Promise.allSettled(ids.slice(at, at + 3).map(readThread));
    batch.forEach((result, index) => threads.push(result.status === 'fulfilled' ? result.value :
      { threadId: ids[at + index], comments: null, lifecycle: null }));
  }
  return { ...page, threads };
}
