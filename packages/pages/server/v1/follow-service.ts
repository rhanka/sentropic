import { waitingSummary } from '../comments/comment-follow.ts';
import type { ArtifactCommentsRead } from '../comments/comments.ts';
import type { PageWrites } from '../comments/page-writes.ts';
import type { FollowRows } from './follow-rows.ts';

// The follow in memory, per page: who asked last, its `stored`, the last
// reading's numbers and the write counter noted before that reading. One
// reading at a time per page, shared by the questions; it starts when the
// counter moved since the last good reading, or after ten minutes. A busy,
// failed or unfinished reading keeps the last values.
const READ_AGAIN_MS = 10 * 60_000;

export interface FollowServiceDeps {
  rows: FollowRows;
  pageWrites: PageWrites;
  readWaiting: (principal: string, pageId: string, signal?: AbortSignal) => Promise<ArtifactCommentsRead | null>;
  clock?: { now(): number };
}

export interface FollowState { state: 'on' | 'stopped'; waiting: number; latest: number; stored: number }
export type FollowAnswer = { ok: true; body: FollowState } | { ok: false; code: 'follow_unknown' };
export interface FollowDisplay {
  state: 'on' | 'stopped'; instance: string | null; askedAt: number | null;
  waiting: number | null; receivedAt: number | null; answeredAt: number | null;
}

interface Entry { key: string; instance: string; askedAt: number; principal: string; stored: number;
  waiting: number; latest: number; hasRead: boolean; seenWrites: number; lastGoodAt: number;
  answeredAt: number | null; reading: Promise<void> | null; denied: boolean }

export function createFollowService(deps: FollowServiceDeps) {
  const clock = deps.clock ?? { now: () => Date.now() };
  const entries = new Map<string, Entry>();

  async function refresh(entry: Entry, artifactId: string): Promise<void> {
    const fresh = entry.hasRead && deps.pageWrites.count(artifactId) === entry.seenWrites &&
      clock.now() - entry.lastGoodAt < READ_AGAIN_MS;
    if (fresh) return;
    if (!entry.reading) {
      const noted = deps.pageWrites.count(artifactId);
      entry.reading = (async () => {
        try {
          const read = await deps.readWaiting(entry.principal, artifactId);
          if (read === null) { entry.denied = true; return; }
          const summary = waitingSummary(read.rows, clock.now());
          entry.waiting = summary.waiting; entry.latest = summary.latest; entry.answeredAt = summary.answeredAt;
          entry.hasRead = true; entry.seenWrites = noted; entry.lastGoodAt = clock.now();
        } catch { /* busy or failed: keep the last values, the counter is not kept */ }
        finally { entry.reading = null; }
      })();
    }
    await entry.reading;
  }

  async function answer(input: { artifactId: string; instance: string; key: string; stored: number }): Promise<FollowAnswer> {
    const row = await deps.rows.find(input.artifactId, input.key);
    if (!row) return { ok: false, code: 'follow_unknown' };
    const now = clock.now();
    let entry = entries.get(input.artifactId);
    if (!entry || entry.key !== input.key) {
      entry = { key: input.key, instance: input.instance, askedAt: now, principal: row.principal, stored: 0,
        waiting: entry?.waiting ?? 0, latest: entry?.latest ?? 0, hasRead: entry?.hasRead ?? false,
        seenWrites: entry?.seenWrites ?? deps.pageWrites.count(input.artifactId),
        lastGoodAt: entry?.lastGoodAt ?? 0, answeredAt: entry?.answeredAt ?? null,
        reading: entry?.reading ?? null, denied: false };
      entries.set(input.artifactId, entry);
    }
    entry.instance = input.instance; entry.askedAt = now; entry.principal = row.principal;
    entry.stored = Math.max(entry.stored, input.stored);
    const stopped = await deps.rows.isStopped(input.artifactId);
    if (!stopped) {
      await refresh(entry, input.artifactId);
      if (entry.denied) {
        entries.delete(input.artifactId);
        return { ok: false, code: 'follow_unknown' };
      }
    }
    if (stopped) return { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: entry.stored } };
    return { ok: true, body: { state: 'on', waiting: entry.hasRead ? entry.waiting : 0,
      latest: entry.hasRead ? entry.latest : 0, stored: entry.stored } };
  }

  return { answer };
}

export type FollowService = ReturnType<typeof createFollowService>;
