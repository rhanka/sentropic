import { randomUUID } from 'node:crypto';

// One counter per page: how many writes of its comments have settled. The
// follow compares the counter with the one it noted before its last reading,
// so one increment means "read again" and no increment means "keep the last
// values". Counts live in memory only; a restart re-reads every page once.
// A write may also name its thread (a reopening, a deleted AI answer): the
// follow takes those names after a reading to renumber what waits again.
export interface PageWrites {
  note(pageId: string, threadId?: string): void;
  count(pageId: string): number;
  takeThreads(pageId: string): string[];
  /** The mark of a page: it changes with each write and each restart of this process. */
  mark(pageId: string): string;
}

export function createPageWrites(): PageWrites {
  const boot = randomUUID();
  const counts = new Map<string, number>();
  const named = new Map<string, Set<string>>();
  return {
    note(pageId, threadId) {
      counts.set(pageId, (counts.get(pageId) ?? 0) + 1);
      if (threadId) {
        const threads = named.get(pageId);
        if (threads) threads.add(threadId); else named.set(pageId, new Set([threadId]));
      }
    },
    count(pageId) { return counts.get(pageId) ?? 0; },
    takeThreads(pageId) {
      const threads = named.get(pageId);
      named.delete(pageId);
      return threads ? [...threads] : [];
    },
    mark(pageId) { return `${boot}:${counts.get(pageId) ?? 0}`; },
  };
}

/** A clock that never repeats a millisecond nor goes back. */
export function monotonicClock(now: () => number): () => number {
  let last = 0;
  return () => { last = Math.max(last + 1, now()); return last; };
}
