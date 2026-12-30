/**
 * Private files through nginx (DESIGN section 7) — the in-memory file check.
 *
 * A file may be signed only when this process has read it in full, with the
 * right length and SHA-256, less than 24 hours ago. Otherwise it is read
 * once here through `pacedBody` (which verifies the digest), sending
 * nothing: concurrent callers share the one read, a caller who leaves does
 * not stop it while another waits, and it stops when none is left. Wrong
 * content is remembered for a minute so a damaged file is not re-read at
 * every request and reported once per file and day; a storage failure is not
 * remembered, and a silent store is cut and answered as one. The same read keeps
 * the first 64 KiB and gives the insertion mark of a page, so a page is not
 * read again for them. Successes and wrong-content results share one cache
 * of at most 20 000 files, in memory only.
 */
import type { OpenedBlobBody } from '@sentropic/artifacts/content/versioned-ref';
import type { FilesReport } from '../app.ts';
import { insertionMark, isUtf16, type InsertionMark } from '../insertion-mark.ts';
import { DownloadError, pacedBody, type DownloadPlace } from '../stream.ts';

export type FileCheckResult =
  | { ok: true; mark?: InsertionMark; /** Why a page has no mark. */ noPlace?: 'utf-16' | 'no-text' }
  | { ok: false; reason: 'digest' | 'storage' | 'busy' | 'left' };

export interface FileCheckInput {
  key: string;
  digest: string;
  size: number;
  account: string;
  html?: boolean;
  signal?: AbortSignal;
}

export interface FileCheckDeps {
  open(key: string): Promise<OpenedBlobBody>;
  /** The reader's own places (C16): a second limiter would double the 40 places of 50 connections. */
  takePlace: (account: string, signal?: AbortSignal) => Promise<DownloadPlace | undefined>;
  now?: () => number;
  freshMs?: number;
  retryMs?: number;
  silenceMs?: number;
  maxFiles?: number;
  report?: (event: FilesReport) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PREFIX_BYTES = 64 * 1024 + 64;

export function createFileCheck(deps: FileCheckDeps) {
  const now = deps.now ?? Date.now;
  const freshMs = deps.freshMs ?? DAY_MS;
  const retryMs = deps.retryMs ?? 60_000;
  const maxFiles = deps.maxFiles ?? 20_000;
  const silenceMs = deps.silenceMs ?? 60_000;
  const takePlace = deps.takePlace;
  const cache = new Map<string, { at: number; result: FileCheckResult }>();
  const flights = new Map<string, { controller: AbortController; waiters: number; promise: Promise<FileCheckResult> }>();

  const digestReported = new Set<string>();
  let digestDay = -1;
  function noteDigest(id: string, digest: string) {
    const day = Math.floor(now() / DAY_MS);
    if (day !== digestDay) { digestDay = day; digestReported.clear(); }
    if (digestReported.has(id)) return;
    digestReported.add(id);
    while (digestReported.size > maxFiles) digestReported.delete(digestReported.keys().next().value!);
    deps.report?.({ kind: 'digest', digest: digest.slice(0, 12) });
  }

  function remembered(key: string): FileCheckResult | undefined {
    const entry = cache.get(key);
    if (!entry) return undefined;
    const limit = entry.result.ok ? freshMs : retryMs;
    if (now() - entry.at >= limit) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.result;
  }

  function remember(key: string, result: FileCheckResult) {
    cache.delete(key);
    cache.set(key, { at: now(), result });
    while (cache.size > maxFiles) cache.delete(cache.keys().next().value!);
  }

  async function read(input: FileCheckInput, signal: AbortSignal): Promise<FileCheckResult> {
    let place: DownloadPlace | undefined;
    let opened: OpenedBlobBody | undefined;
    let finished = false;
    let silent = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cut = (): void => undefined;
    try {
      place = await takePlace(input.account, signal);
      if (!place) return { ok: false, reason: signal.aborted ? 'left' : 'busy' };
      if (signal.aborted) return { ok: false, reason: 'left' };
      // Armed before the open too: a store that never answers there must not hold the place.
      // `stopped` settles the race below when the timer cuts or the last waiter leaves.
      let stop = (): void => undefined;
      const stopped = new Promise<void>((resolveStopped) => { stop = resolveStopped; });
      cut = () => {
        stop();
        if (!opened || finished) return;
        finished = true;
        void opened.cancel().catch(() => undefined);
      };
      timer = setTimeout(() => { silent = true; cut(); }, silenceMs);
      signal.addEventListener('abort', cut);
      try {
        const opening = deps.open(input.key);
        const winner = await Promise.race([opening, stopped.then(() => 'cut' as const)]);
        if (winner === 'cut') {
          // Answer every waiter now; a body opened too late is closed, a late failure is swallowed.
          void opening.then(async (late) => { try { await late.cancel(); } catch { /* already answered */ } },
            () => undefined);
          return { ok: false, reason: signal.aborted ? 'left' : 'storage' };
        }
        opened = winner;
      } catch {
        return { ok: false, reason: signal.aborted ? 'left' : 'storage' };
      }
      if (signal.aborted) return { ok: false, reason: 'left' };
      if (silent) return { ok: false, reason: 'storage' };
      const body = pacedBody(opened, input.digest);
      let total = 0;
      const prefix: Buffer[] = [];
      let prefixBytes = 0;
      try {
        for await (const chunk of body.stream) {
          if (signal.aborted) return { ok: false, reason: 'left' };
          timer?.refresh();
          total += chunk.byteLength;
          if (prefixBytes < PREFIX_BYTES) {
            const part = Buffer.from(chunk);
            prefix.push(part);
            prefixBytes += part.length;
          }
          if (total > input.size) {
            await body.cancel().catch(() => undefined);
            finished = true;
            return { ok: false, reason: 'digest' };
          }
        }
      } catch (error) {
        if (signal.aborted) return { ok: false, reason: 'left' };
        if (silent) return { ok: false, reason: 'storage' };
        return { ok: false, reason: error instanceof DownloadError && !error.storage ? 'digest' : 'storage' };
      }
      finished = true;
      if (signal.aborted) return { ok: false, reason: 'left' };
      if (silent) return { ok: false, reason: 'storage' };
      if (opened.byteLength !== input.size || total !== input.size) return { ok: false, reason: 'digest' };
      if (!input.html) return { ok: true };
      const start = Buffer.concat(prefix);
      const mark = insertionMark(start);
      return mark ? { ok: true, mark } : { ok: true, noPlace: isUtf16(start) ? 'utf-16' : 'no-text' };
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', cut);
      if (opened && !finished) await opened.cancel().catch(() => undefined);
      place?.release();
    }
  }

  async function check(input: FileCheckInput): Promise<FileCheckResult> {
    if (input.signal?.aborted) return { ok: false, reason: 'left' };
    const id = `${input.key} ${input.digest} ${input.size} ${input.html === true}`;
    const hit = remembered(id);
    if (hit) return hit;
    let flight = flights.get(id);
    if (!flight) {
      const controller = new AbortController();
      const current = { controller, waiters: 0, promise: undefined as unknown as Promise<FileCheckResult> };
      current.promise = read(input, controller.signal)
        .then((result) => {
          if (result.ok || result.reason === 'digest') {
            remember(id, result);
            if (!result.ok) noteDigest(id, input.digest);
          }
          return result;
        }, (): FileCheckResult => ({ ok: false, reason: 'storage' }))
        .finally(() => {
          if (flights.get(id) === current) flights.delete(id);
        });
      flight = current;
      flights.set(id, flight);
    }
    const joined = flight; let counted = true; joined.waiters += 1;
    const leave = () => {
      if (!counted) return;
      counted = false;
      if (--joined.waiters > 0) return;
      if (flights.get(id) === joined) flights.delete(id); // nobody joins a stopped read
      joined.controller.abort();
    };
    input.signal?.addEventListener('abort', leave);
    try { return await joined.promise; } finally { input.signal?.removeEventListener('abort', leave); leave(); }
  }

  return { check };
}
