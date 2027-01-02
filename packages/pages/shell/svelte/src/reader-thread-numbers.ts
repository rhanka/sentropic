import { groupCommentsIntoThreads, type ReviewComment, type ReviewThread } from '@sentropic/design-system-review-core';

type NumberedComment = ReviewComment & { threadNumber?: number; threadRegisteredAt?: number };

function threadStart(thread: ReviewThread) {
  const first = thread.comments[0] as NumberedComment;
  return first.threadRegisteredAt ?? Date.parse(first.createdAt);
}

/** Storage order cannot give a thread's chronological rank until all pages arrive. */
export function numberReaderComments<T extends ReviewComment>(rows: T[], complete: boolean): (T & NumberedComment)[] {
  if (!complete) return rows;
  const numbers = new Map(groupReaderThreads(rows).map(({ threadId }, index) => [threadId, index + 1]));
  return rows.map(row => ({ ...row, threadNumber: numbers.get(row.threadId) }));
}

export const readerThreadNumber = (thread?: ReviewThread) =>
  (thread?.comments[0] as NumberedComment | undefined)?.threadNumber;

export function groupReaderThreads(comments: ReviewComment[]): ReviewThread[] {
  return groupCommentsIntoThreads(comments)
    .sort((a, b) => threadStart(a) - threadStart(b) || a.threadId.localeCompare(b.threadId));
}
