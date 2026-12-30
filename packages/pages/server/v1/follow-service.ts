import { activityOf, waitingComments } from '../comments/comment-follow.ts';
import type { ArtifactCommentsRead } from '../comments/comments.ts';
import type { PageWrites } from '../comments/page-writes.ts';
import type { FollowPageState, FollowRows } from './follow-rows.ts';
import { checkFollowQuestion } from './follow-question.ts';
import type { SiteActor } from '../ports.ts';
import { principalOf } from './sharing.ts';

// The follow in memory, per page: who asked last, its `stored`, the last
// reading's numbers and the write counter noted before that reading. One
// reading at a time per page, shared by the questions; it starts when the
// counter moved since the last good reading, or after ten minutes. A busy,
// failed or unfinished reading keeps the last values.
export const FOLLOW_DEFAULTS = Object.freeze({
  quietAfterMs: 45_000, readAgainMs: 10 * 60_000, readWaitMs: 5_000, readLimitMs: 60_000,
});
export interface FollowSettings {
  quietAfterMs?: number; readAgainMs?: number; readWaitMs?: number; readLimitMs?: number;
  /** The operator switch of the whole sending: off, no question announces anything. */
  sending?: boolean;
}
const MAX_FOREIGN_FINDS = 2;

export interface FollowServiceDeps {
  rows: FollowRows;
  pageWrites: PageWrites;
  readWaiting: (principal: string, pageId: string, signal?: AbortSignal) => Promise<ArtifactCommentsRead | null>;
  clock?: { now(): number };
  settings?: FollowSettings;
  /** The page of this account exists and belongs to it; null otherwise. */
  openAsPrincipal: (principal: string, artifactId: string) => Promise<object | null>;
}

export interface FollowState { state: 'on' | 'stopped'; waiting: number; latest: number; stored: number }
export type FollowAnswer = { ok: true; body: FollowState } |
  { ok: false; code: 'follow_unknown' | 'follow_busy' };
export interface FollowDisplay {
  state: 'on' | 'quiet' | 'stopped' | 'nobody'; session: string | null; lastSeen: number | null;
  waiting: number | 'partial' | 'unknown'; receivedAt: number | null; refreshedAt: number;
}

interface WaitingEntry { commentId: string; threadId: string; number: number }
interface Entry { key: string; session: string; lastSeen: number; principal: string; stored: number;
  hasRead: boolean; seenWrites: number; lastGoodAt: number; lastRightCheck: number;
  reading: Promise<void> | null; denied: boolean;
  waitingList: WaitingEntry[]; partial: boolean; receipts: Map<string, { number: number; at: number }> }
interface PageNumbers { byComment: Map<string, { number: number; fingerprint: string }>; last: number; issued: Set<number> }

export function createFollowService(deps: FollowServiceDeps) {
  const clock = deps.clock ?? { now: () => Date.now() };
  const settings = { ...FOLLOW_DEFAULTS, ...deps.settings };
  const sendingOff = deps.settings?.sending === false;
  const entries = new Map<string, Entry>();
  const numbersByPage = new Map<string, PageNumbers>();
  // Reads in flight for a key that is not the current one: questions asked together under
  // one key wait for the same read.
  const foreignReads = new Map<string, ReturnType<FollowRows['find']>>();


  async function refresh(entry: Entry, artifactId: string): Promise<void> {
    const fresh = entry.hasRead && deps.pageWrites.count(artifactId) === entry.seenWrites &&
      clock.now() - entry.lastGoodAt < settings.readAgainMs;
    if (fresh) return;
    if (!entry.reading) {
      const noted = deps.pageWrites.count(artifactId);
      entry.reading = (async () => {
        try {
          const read = await withLimit(deps.readWaiting(entry.principal, artifactId), settings.readLimitMs);
          if (read === null) { entry.denied = true; return; }
          const now = clock.now();
          const waitingRows = waitingComments(read.rows, now, entry.principal)
            .sort((a, b) => activityOf(a) - activityOf(b) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
          const named = new Set(deps.pageWrites.takeThreads(artifactId));
          const pages = numbersByPage.get(artifactId) ?? { byComment: new Map(), last: 0, issued: new Set<number>() };
          const present = new Set<string>();
          entry.waitingList = waitingRows.map((row) => {
            present.add(row.commentId);
            const fingerprint = `${row.revision ?? ''}:${activityOf(row)}`;
            const existing = pages.byComment.get(row.commentId);
            let number: number;
            if (existing && existing.fingerprint === fingerprint && !named.has(row.threadId)) number = existing.number;
            else {
              number = Math.max(now, pages.last + 1);
              pages.last = number; pages.issued.add(number);
              pages.byComment.set(row.commentId, { number, fingerprint });
            }
            return { commentId: row.commentId, threadId: row.threadId, number };
          });
          for (const id of [...pages.byComment.keys()]) if (!present.has(id)) pages.byComment.delete(id);
          // Numbers below the lowest still waiting received nothing and are forgotten;
          // receipts of comments gone or renumbered are dropped with them.
          const lowest = entry.waitingList.length ? Math.min(...entry.waitingList.map((w) => w.number))
            : Number.POSITIVE_INFINITY;
          for (const given of [...pages.issued]) if (given < lowest) pages.issued.delete(given);
          const current = new Map(entry.waitingList.map((w) => [w.commentId, w.number]));
          for (const [id, receipt] of [...entry.receipts]) if (current.get(id) !== receipt.number) entry.receipts.delete(id);
          numbersByPage.set(artifactId, pages);
          entry.partial = read.partial === true;
          entry.hasRead = true; entry.seenWrites = noted; entry.lastGoodAt = clock.now(); entry.denied = false;
        } catch { /* busy or failed: keep the last values, the counter is not kept */ }
        finally { entry.reading = null; }
      })();
    }
    await within(entry.reading, settings.readWaitMs);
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
    // and creates nothing: at most two reads at a time, so invented keys cannot
    // flood the sign-in pool the readers share. Above, the question is
    // turned away with 503, which the command takes for a passing failure.
    // Questions asked together under one key share its read.
    const known = entries.get(input.artifactId);
    const foreign = !known || known.key !== input.key;
    let row: Awaited<ReturnType<FollowRows['find']>>;
    if (foreign) {
      const probe = input.artifactId + '\0' + input.key;
      let read = foreignReads.get(probe);
      if (!read) {
        if (foreignReads.size >= MAX_FOREIGN_FINDS) return { ok: false, code: 'follow_busy' };
        read = deps.rows.find(input.artifactId, input.key).finally(() => { foreignReads.delete(probe); });
        foreignReads.set(probe, read);
      }
      row = await read;
    } else row = await deps.rows.find(input.artifactId, input.key);
    if (!row) return { ok: false, code: 'follow_unknown' };
    const now = clock.now();
    let entry = entries.get(input.artifactId);
    if (!entry || entry.key !== input.key) {
      entry = { key: input.key, session: input.instance, lastSeen: now, principal: row.principal, stored: 0,
        hasRead: entry?.hasRead ?? false,
        seenWrites: entry?.seenWrites ?? deps.pageWrites.count(input.artifactId),
        lastGoodAt: entry?.lastGoodAt ?? 0, lastRightCheck: 0,
        reading: null, denied: false,
        waitingList: entry?.waitingList ?? [], partial: entry?.partial ?? false, receipts: new Map() };
      entries.set(input.artifactId, entry);
    }
    entry.session = input.instance; entry.lastSeen = now; entry.principal = row.principal;
    entry.stored = Math.max(entry.stored, input.stored);
    const { stopped }: FollowPageState = sendingOff ? { stopped: true, accepted: true }
      : await deps.rows.pageState(input.artifactId, entry.principal);
    if (!stopped) {
      await refresh(entry, input.artifactId);
      if (entry.denied) {
        entries.delete(input.artifactId);
        return { ok: false, code: 'follow_unknown' };
      }
      // The receipt, per comment: the value it gives back counts only when Pages gave it.
      const pages = numbersByPage.get(input.artifactId);
      const presented = pages?.issued.has(input.stored) ? input.stored : 0;
      const at = clock.now();
      for (const waiting of entry.waitingList) {
        if (waiting.number <= presented && entry.receipts.get(waiting.commentId)?.number !== waiting.number) {
          entry.receipts.set(waiting.commentId, { number: waiting.number, at });
        }
      }
    }
    if (stopped) {
      // Stopped reads no comment, but a lost right must still end the follow:
      // check it at most every ten minutes, as a fresh reading would.
      if (now - entry.lastRightCheck >= settings.readAgainMs) {
        const open = await deps.openAsPrincipal(entry.principal, input.artifactId);
        entry.lastRightCheck = now;
        if (!open) {
          entries.delete(input.artifactId);
          return { ok: false, code: 'follow_unknown' };
        }
      }
      return { ok: true, body: { state: 'stopped', waiting: 0, latest: 0, stored: entry.stored } };
    }
    return { ok: true, body: { state: 'on', waiting: entry.hasRead ? entry.waitingList.length : 0,
      latest: entry.hasRead ? entry.waitingList.reduce((max, w) => Math.max(max, w.number), 0) : 0, stored: entry.stored } };
  }

  function waitingForDisplay(entry: Entry | undefined, artifactId: string): FollowDisplay['waiting'] {
    if (!entry || !entry.hasRead || deps.pageWrites.count(artifactId) !== entry.seenWrites) return 'unknown';
    return entry.partial ? 'partial' : entry.waitingList.length;
  }

  async function stateForDisplay(artifactId: string, principal: string): Promise<FollowDisplay | null> {
    // With the sending off the page shows nothing: no icon, no line.
    if (sendingOff) return null;
    const pageState: FollowPageState = await deps.rows.pageState(artifactId, principal);
    const now = clock.now();
    const entry = entries.get(artifactId);
    const head = { session: entry?.session ?? null, lastSeen: entry?.lastSeen ?? null, refreshedAt: now };
    if (pageState.stopped) return { ...head, state: 'stopped', waiting: waitingForDisplay(entry, artifactId), receivedAt: null };
    if (!entry) return pageState.accepted
      ? { ...head, state: 'quiet', waiting: 'unknown', receivedAt: null }
      : { ...head, state: 'nobody', waiting: 'unknown', receivedAt: null };
    const waiting = waitingForDisplay(entry, artifactId);
    const receivedAt = typeof waiting === 'number' && entry.waitingList.length > 0 &&
      entry.waitingList.every((w) => entry.receipts.get(w.commentId)?.number === w.number)
      ? Math.max(...entry.waitingList.map((w) => entry.receipts.get(w.commentId)!.at)) : null;
    return { ...head, state: now - entry.lastSeen <= settings.quietAfterMs ? 'on' : 'quiet',
      waiting, receivedAt };
  }

  // The follow tool: only the page owner accepts a key, checked through the
  // authority (the stored account of the page), never by a write right alone.
  async function accept(input: { artifactId: string; key: string; actor: SiteActor }):
    Promise<{ ok: true; until: string; stopped: boolean } | { ok: false; code: 'not_found' | 'follow_limit' }> {
    const principal = principalOf(input.actor);
    if (!await deps.openAsPrincipal(principal, input.artifactId)) return { ok: false, code: 'not_found' } as const;
    const accepted = await deps.rows.accept({ artifactId: input.artifactId, key: input.key, principal });
    if (!accepted.ok) return accepted;
    const pageState: FollowPageState = sendingOff ? { stopped: true, accepted: true }
      : await deps.rows.pageState(input.artifactId, principal);
    return { ok: true, until: accepted.until.toISOString(), stopped: pageState.stopped };
  }

  // The listening state for the owner alone, for a publication answer: another account gets null.
  async function listeningFor(artifactId: string, actor: SiteActor): Promise<FollowDisplay | null> {
    const principal = principalOf(actor);
    if (!await deps.openAsPrincipal(principal, artifactId)) return null;
    return stateForDisplay(artifactId, principal);
  }

  return { answer, accept, stateForDisplay, listeningFor,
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
