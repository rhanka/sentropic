// One counter per page: how many writes of its comments have settled. The
// follow compares the counter with the one it noted before its last reading,
// so one increment means "read again" and no increment means "keep the last
// values". Counts live in memory only; a restart re-reads every page once.
export interface PageWrites {
  note(pageId: string): void;
  count(pageId: string): number;
}

export function createPageWrites(): PageWrites {
  const counts = new Map<string, number>();
  return {
    note(pageId) { counts.set(pageId, (counts.get(pageId) ?? 0) + 1); },
    count(pageId) { return counts.get(pageId) ?? 0; },
  };
}
