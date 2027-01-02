import { groupCommentsIntoThreads, type ReviewComment, type ReviewThread } from '@sentropic/design-system-review-core';

type NumberedComment = ReviewComment & { threadNumber?: number };

/** Assign numbers once per reader view, including across listing retries. */
export function createReaderThreadNumbers() {
  const numbers = new Map<string, number>();
  return {
    clear: () => numbers.clear(),
    assign<T extends ReviewComment>(rows: T[], progressive = false): (T & { threadNumber: number })[] {
      // Legacy listings arrive together and keep their chronological numbering.
      for (const { threadId } of progressive ? rows : groupCommentsIntoThreads(rows)) {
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
