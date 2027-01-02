import { randomUUID } from 'node:crypto';

// One counter per page: how many writes of its comments have settled. The
// follow compares the counter with the one it noted before its last reading,
// so one increment means "read again" and no increment means "keep the last
// values". Counts live in memory only; a restart re-reads every page once.
// A write may also name its thread (a reopening, a deleted AI answer): the
// follow takes those names after a reading to renumber what waits again.
export interface PageWrites {
  note(pageId: string, threadId?: string, reader?: string): void;
  count(pageId: string): number;
  takeThreads(pageId: string): string[];
  /** The mark changes with writes from other readers and each process restart. */
  mark(pageId: string, reader?: string): string;
}

export function createPageWrites(): PageWrites {
  const boot = randomUUID();
  const latest = new Map<string, { count: number; reader?: string; previous: number }>();
  const named = new Map<string, Set<string>>();
  return {
    note(pageId, threadId, reader) {
      const last = latest.get(pageId);
      // Only the latest write and the last write from a different source are needed.
      latest.set(pageId, { count: (last?.count ?? 0) + 1, reader,
        previous: last?.reader === reader ? last?.previous ?? 0 : last?.count ?? 0 });
      if (threadId) {
        const threads = named.get(pageId);
        if (threads) threads.add(threadId); else named.set(pageId, new Set([threadId]));
      }
    },
    count(pageId) { return latest.get(pageId)?.count ?? 0; },
    takeThreads(pageId) {
      const threads = named.get(pageId);
      named.delete(pageId);
      return threads ? [...threads] : [];
    },
    mark(pageId, reader) {
      const last = latest.get(pageId);
      return `${boot}:${(reader && last?.reader === reader ? last.previous : last?.count) ?? 0}`;
    },
  };
}

/** A clock that never repeats a millisecond nor goes back. */
export function monotonicClock(now: () => number): () => number {
  let last = 0;
  return () => { last = Math.max(last + 1, now()); return last; };
}
