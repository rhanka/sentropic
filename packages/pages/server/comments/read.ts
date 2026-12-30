// Server-side reading of all the comments of a page, one listing page at a time: only the rows a caller keeps stay
// in memory, never the whole history. Same visibility rule as the browser (assemble.ts, §4.5).
import { renderVersionOf, reviewAnchorOf, sectionOf, type ListingPage, type ListingReader } from './assemble.ts';
import { pageResource, type D12Ctx } from './validate-d12.ts';

export interface ListedThread {
  threadId: string; sectionKey: string; releaseId: string | null; closed: boolean;
  reviewAnchor?: ReturnType<typeof reviewAnchorOf>;
}

// One batch fills the three gate places and no more, so these long readings never queue behind themselves.
const BATCH = 3;

async function* follow(read: ListingReader, list: Parameters<ListingReader>[0], signal?: AbortSignal, first?: ListingPage): AsyncGenerator<ListingPage> {
  const seen = new Set<string>();
  let page = first ?? await read(list, null);
  for (;;) {
    yield page;
    if (page.nextCursor === null || seen.has(page.nextCursor)) return;
    seen.add(page.nextCursor);
    signal?.throwIfAborted();
    page = await read(list, page.nextCursor);
  }
}

/** Every listing page of every visible thread (one thread alone when `onlyThreadId` is given), thread after thread, until `signal` aborts. */
export async function* commentPages(read: ListingReader, ctx: D12Ctx, signal?: AbortSignal, onlyThreadId?: string): AsyncGenerator<{ thread: ListedThread; page: ListingPage }> {
  const own = pageResource(ctx);
  const anchors = new Map<string, Omit<ListedThread,'threadId'|'closed'>>();
  const threads: { threadId: string; annotationId: string; closed: boolean }[] = [];
  for await (const page of follow(read, { kind: 'by-resource' }, signal)) {
    for (const [index, record] of page.records.entries()) {
      if (record?.kind === 'annotation-revision') {
        const sectionKey = sectionOf(record, own);
        if (sectionKey === null) anchors.delete(record.annotationId);
        else anchors.set(record.annotationId, { sectionKey, releaseId: renderVersionOf(record), reviewAnchor: reviewAnchorOf(record) });
      } else if (record?.kind === 'thread-structure-revision' && record.annotationId !== null) {
        threads.push({ threadId: record.threadId, annotationId: record.annotationId, closed: page.states?.[index]?.archived === true });
      }
    }
  }
  const visible = threads.flatMap(({ threadId, annotationId, closed }) => {
    const anchor = anchors.get(annotationId);
    return anchor && (onlyThreadId === undefined || threadId === onlyThreadId) ? [{ threadId, closed, ...anchor }] : [];
  });
  for (let at = 0; at < visible.length; at += BATCH) {
    signal?.throwIfAborted();
    const batch = visible.slice(at, at + BATCH);
    // All of them end before a failure is told: nothing may go on after the end of the whole reading.
    const answers = await Promise.allSettled(batch.map(({ threadId }) => read({ kind: 'by-thread', threadId }, null)));
    const first = answers.map((answer) => { if (answer.status === 'rejected') throw answer.reason; return answer.value; });
    for (const [index, thread] of batch.entries()) {
      for await (const page of follow(read, { kind: 'by-thread', threadId: thread.threadId }, signal, first[index])) yield { thread, page };
    }
  }
}
