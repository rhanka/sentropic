import { groupCommentsIntoThreads, type ReviewComment, type ReviewThread } from '@sentropic/design-system-review-core';

type NumberedComment = ReviewComment & { threadNumber?: number; threadRegisteredAt?: number };

function threadStart(thread: ReviewThread) {
  const first = thread.comments[0] as NumberedComment;
  return first.threadRegisteredAt ?? Date.parse(first.createdAt);
}

/** Assign numbers once per reader view, including across listing retries. */
export function createReaderThreadNumbers() {
  const numbers = new Map<string, number>();
  return {
    clear: () => numbers.clear(),
    assign<T extends ReviewComment>(rows: T[]): (T & { threadNumber: number })[] {
      // A bulk page arrives in storage order. Give its new threads numbers in
      // creation order, using the thread date even when its first message is gone.
      const threads = groupCommentsIntoThreads(rows)
        .sort((a, b) => threadStart(a) - threadStart(b) || a.threadId.localeCompare(b.threadId));
      for (const { threadId } of threads) {
        if (!numbers.has(threadId)) numbers.set(threadId, numbers.size + 1);
      }
      return rows.map(row => ({ ...row, threadNumber: numbers.get(row.threadId)! }));
    },
  };
}

export const readerThreadNumber = (thread?: ReviewThread) =>
  (thread?.comments[0] as NumberedComment | undefined)?.threadNumber ?? 0;

export function groupReaderThreads(comments: ReviewComment[]): ReviewThread[] {
  return groupCommentsIntoThreads(comments).sort((a, b) => readerThreadNumber(a) - readerThreadNumber(b));
}
