import type { ListingPage } from './assemble.ts';

export const THREADS_BULK_TAIL = '/threads/bulk';
export const BULK_RESOURCE_LIMIT = 24;

export interface BulkThreadPage {
  threadId: string;
  comments: ListingPage | null;
  lifecycle: ListingPage | null;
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
