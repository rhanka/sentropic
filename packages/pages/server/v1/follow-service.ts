import { waitingSummary } from '../comments/comment-follow.ts';
import type { ArtifactCommentsRead } from '../comments/comments.ts';
import type { PageWrites } from '../comments/page-writes.ts';
import type { FollowRows } from './follow-rows.ts';
import { checkFollowQuestion } from './follow-question.ts';
import type { SiteActor } from '../ports.ts';
import { principalOf } from './sharing.ts';

// The follow in memory, per page: who asked last, its `stored`, the last
// reading's numbers and the write counter noted before that reading. One
// reading at a time per page, shared by the questions; it starts when the
// counter moved since the last good reading, or after ten minutes. A busy,
// failed or unfinished reading keeps the last values.
const READ_AGAIN_MS = 10 * 60_000;
// A reading opens the page before the 45 s read budget starts, on a pool with
// no query timeout: past this limit the page is freed and the late reading is
// discarded, so a silent connection loss cannot hold the old values forever.
const READ_LIMIT_MS = 60_000;
const MAX_FOREIGN_FINDS = 2;

export interface FollowServiceDeps {
  rows: FollowRows;
  pageWrites: PageWrites;
  readWaiting: (principal: string, pageId: string, signal?: AbortSignal) => Promise<ArtifactCommentsRead | null>;
  clock?: { now(): number };
  /** How long a question waits for a reading before answering with the last values. */
  readWaitMs?: number;
  /** How long a reading may run before it is given up and the page freed. */
  readLimitMs?: number;
  /** The page of this account exists and belongs to it; null otherwise. */
  openAsPrincipal: (principal: string, artifactId: string) => Promise<object | null>;
}

export interface FollowState { state: 'on' | 'stopped'; waiting: number; latest: number; stored: number }
export type FollowAnswer = { ok: true; body: FollowState } |
  { ok: false; code: 'follow_unknown' | 'follow_busy' };
export interface FollowDisplay {
  state: 'on' | 'stopped'; instance: string | null; askedAt: number | null;
  waiting: number | null; receivedAt: number | null; answeredAt: number | null;
}

interface Entry { key: string; instance: string; askedAt: number; principal: string; stored: number;
  waiting: number; latest: number; hasRead: boolean; seenWrites: number; lastGoodAt: number; lastRightCheck: number;
  answeredAt: number | null; reading: Promise<void> | null; denied: boolean;
  receivedAt: number | null; receivedFor: number }

export function createFollowService(deps: FollowServiceDeps) {
  const clock = deps.clock ?? { now: () => Date.now() };
  const entries = new Map<string, Entry>();
  let foreignFinds = 0;

  async function refresh(entry: Entry, artifactId: string): Promise<void> {
    const fresh = entry.hasRead && deps.pageWrites.count(artifactId) === entry.seenWrites &&
      clock.now() - entry.lastGoodAt < READ_AGAIN_MS;
    if (fresh) return;
    if (!entry.reading) {
      const noted = deps.pageWrites.count(artifactId);
      entry.reading = (async () => {
        try {
          const read = await withLimit(deps.readWaiting(entry.principal, artifactId),
            deps.readLimitMs ?? READ_LIMIT_MS);
          if (read === null) { entry.denied = true; return; }
          const summary = waitingSummary(read.rows, clock.now());
          entry.waiting = summary.waiting; entry.latest = summary.latest; entry.answeredAt = summary.answeredAt;
          entry.hasRead = true; entry.seenWrites = noted; entry.lastGoodAt = clock.now(); entry.denied = false;
        } catch { /* busy or failed: keep the last values, the counter is not kept */ }
        finally { entry.reading = null; }
      })();
    }
    await within(entry.reading, deps.readWaitMs ?? 5_000);
  }

  async function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('follow reading timed out')), ms);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  // A question waits at most this long for its reading; the reading goes on.
  async function within(reading: Promise<void>, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([reading, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  async function answer(input: { artifactId: string; instance: string; key: string; stored: number }): Promise<FollowAnswer> {
    // A key that is not the page's current one costs one read by primary key
    // and creates nothing: at most two at a time, so invented keys cannot
    // flood the sign-in pool the readers share. Above, the question is
    // turned away with 503, which the command takes for a passing failure.
    const known = entries.get(input.artifactId);
    const foreign = !known || known.key !== input.key;
    if (foreign && foreignFinds >= MAX_FOREIGN_FINDS) return { ok: false, code: 'follow_busy' };
    if (foreign) foreignFinds += 1;
    let row: Awaited<ReturnType<FollowRows['find']>>;
    try { row = await deps.rows.find(input.artifactId, input.key); }
    finally { if (foreign) foreignFinds -= 1; }
    if (!row) return { ok: false, code: 'follow_unknown' };
    const now = clock.now();
    let entry = entries.get(input.artifactId);
    if (!entry || entry.key !== input.key) {
      entry = { key: input.key, instance: input.instance, askedAt: now, principal: row.principal, stored: 0,
        waiting: entry?.waiting ?? 0, latest: entry?.latest ?? 0, hasRead: entry?.hasRead ?? false,
        seenWrites: entry?.seenWrites ?? deps.pageWrites.count(input.artifactId),
        lastGoodAt: entry?.lastGoodAt ?? 0, lastRightCheck: 0, answeredAt: entry?.answeredAt ?? null,
        reading: null, denied: false, receivedAt: null, receivedFor: 0 };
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
      // The receipt: the stored value came back at the newest waiting change.
      if (entry.latest > 0 && entry.stored >= entry.latest && entry.latest > entry.receivedFor) {
        entry.receivedFor = entry.latest;
        entry.receivedAt = now;
      }
    }
    if (stopped) {
      // Stopped reads no comment, but a lost right must still end the follow:
      // check it at most every ten minutes, as a fresh reading would.
      if (now - entry.lastRightCheck >= READ_AGAIN_MS) {
        const open = await deps.openAsPrincipal(entry.principal, input.artifactId);
        entry.lastRightCheck = now;
        if (!open) {
          entries.delete(input.artifactId);
          return { ok: false, code: 'follow_unknown' };
        }
      }
      return { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: entry.stored } };
    }
    return { ok: true, body: { state: 'on', waiting: entry.hasRead ? entry.waiting : 0,
      latest: entry.hasRead ? entry.latest : 0, stored: entry.stored } };
  }

  async function stateForDisplay(artifactId: string): Promise<FollowDisplay | null> {
    const stopped = await deps.rows.isStopped(artifactId);
    const entry = entries.get(artifactId);
    if (!entry) return stopped ? { state: 'stopped', instance: null, askedAt: null, waiting: null,
      receivedAt: null, answeredAt: null } : null;
    return { state: stopped ? 'stopped' : 'on', instance: entry.instance, askedAt: entry.askedAt,
      waiting: entry.hasRead && deps.pageWrites.count(artifactId) === entry.seenWrites ? entry.waiting : null,
      receivedAt: entry.latest > 0 && entry.stored >= entry.latest ? entry.receivedAt : null,
      answeredAt: entry.answeredAt };
  }

  // The follow tool: only the page owner accepts a key, checked through the
  // authority (the stored account of the page), never by a write right alone.
  async function accept(input: { artifactId: string; key: string; actor: SiteActor }):
    Promise<{ ok: true; until: string; stopped: boolean } | { ok: false; code: 'not_found' | 'follow_limit' }> {
    const principal = principalOf(input.actor);
    if (!await deps.openAsPrincipal(principal, input.artifactId)) return { ok: false, code: 'not_found' } as const;
    const accepted = await deps.rows.accept({ artifactId: input.artifactId, key: input.key, principal });
    if (!accepted.ok) return accepted;
    return { ok: true, until: accepted.until.toISOString(),
      stopped: await deps.rows.isStopped(input.artifactId) };
  }

  return { answer, accept, stateForDisplay,
    setStopped: (artifactId: string, principal: string, stopped: boolean) =>
      deps.rows.setStopped(artifactId, principal, stopped) };
}

export type FollowService = ReturnType<typeof createFollowService>;

export interface FollowAddressInput {
  headersDistinct: (name: string) => readonly string[] | undefined;
  origin: string;
  artifactId: string;
  hasQuery: boolean;
  now: number;
}

/** The follow address itself: no cookie, no sign-in. The router refuses it
 * outright when comments are off or the host is read-only. */
export function createFollowAddress(service: FollowService) {
  return async (input: FollowAddressInput): Promise<Response> => {
    const json = (status: number, body: object) => Response.json(body,
      { status, headers: { 'Cache-Control': 'no-store' } });
    if (input.hasQuery) return json(400, { code: 'invalid_request' });
    const checked = checkFollowQuestion({ headers: input.headersDistinct, origin: input.origin,
      artifactId: input.artifactId, now: input.now });
    if (!checked.ok) return json(checked.status, { code: checked.code });
    const answer = await service.answer({ artifactId: input.artifactId, instance: checked.instance,
      key: checked.key, stored: checked.stored });
    if (answer.ok) return json(200, answer.body);
    return answer.code === 'follow_busy' ? json(503, { code: 'follow_busy' })
      : json(404, { code: 'follow_unknown' });
  };
}
