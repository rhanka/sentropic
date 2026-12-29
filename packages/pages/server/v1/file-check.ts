/**
 * Private files through nginx (DESIGN section 7) — the in-memory file check.
 *
 * A file may be signed only when this process has read it in full, with the
 * right length and SHA-256, less than 24 hours ago. Otherwise it is read
 * once here through `pacedBody` (which verifies the digest), sending
 * nothing: concurrent callers share the one read, a caller who leaves does
 * not stop it while another waits, and it stops when none is left. Wrong
 * content is remembered for a minute so a damaged file is not re-read at
 * every request; a storage failure is not remembered. The same read keeps
 * the first 64 KiB and gives the insertion mark of a page, so a page is not
 * read again for them. Successes and wrong-content results share one cache
 * of at most 20 000 files, in memory only.
 */
import type { OpenedBlobBody } from '@sentropic/artifacts/content/versioned-ref';
import { insertionMark, type InsertionMark } from '../insertion-mark.ts';
import { createDownloadPlaces, DownloadError, pacedBody, type DownloadPlace } from '../stream.ts';

export type FileCheckResult =
  | { ok: true; mark?: InsertionMark }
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
  now?: () => number;
  takePlace?: (account: string, signal?: AbortSignal) => Promise<DownloadPlace | undefined>;
  freshMs?: number;
  retryMs?: number;
  maxFiles?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const PREFIX_BYTES = 64 * 1024 + 64;

export function createFileCheck(deps: FileCheckDeps) {
  const now = deps.now ?? Date.now;
  const freshMs = deps.freshMs ?? DAY_MS;
  const retryMs = deps.retryMs ?? 60_000;
  const maxFiles = deps.maxFiles ?? 20_000;
  const takePlace = deps.takePlace ?? createDownloadPlaces();
  const cache = new Map<string, { at: number; result: FileCheckResult }>();
  const flights = new Map<string, { controller: AbortController; waiters: number; promise: Promise<FileCheckResult> }>();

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
    try {
      place = await takePlace(input.account, signal);
      if (!place) return { ok: false, reason: signal.aborted ? 'left' : 'busy' };
      if (signal.aborted) return { ok: false, reason: 'left' };
      try {
        opened = await deps.open(input.key);
      } catch {
        return { ok: false, reason: signal.aborted ? 'left' : 'storage' };
      }
      if (signal.aborted) return { ok: false, reason: 'left' };
      const body = pacedBody(opened, input.digest);
      let total = 0;
      const prefix: Buffer[] = [];
      let prefixBytes = 0;
      try {
        for await (const chunk of body.stream) {
          if (signal.aborted) return { ok: false, reason: 'left' };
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
        return { ok: false, reason: error instanceof DownloadError && !error.storage ? 'digest' : 'storage' };
      }
      finished = true;
      if (signal.aborted) return { ok: false, reason: 'left' };
      if (opened.byteLength !== input.size || total !== input.size) return { ok: false, reason: 'digest' };
      const mark = input.html ? insertionMark(Buffer.concat(prefix)) : undefined;
      return mark ? { ok: true, mark } : { ok: true };
    } finally {
      if (opened && !finished) await opened.cancel().catch(() => undefined);
      place?.release();
    }
  }

  async function check(input: FileCheckInput): Promise<FileCheckResult> {
    if (input.signal?.aborted) return { ok: false, reason: 'left' };
    const hit = remembered(input.key);
    if (hit) return hit;
    let flight = flights.get(input.key);
    if (!flight) {
      const controller = new AbortController();
      const current = { controller, waiters: 0, promise: undefined as unknown as Promise<FileCheckResult> };
      current.promise = read(input, controller.signal)
        .then((result) => {
          if (result.ok || result.reason === 'digest') remember(input.key, result);
          return result;
        }, (): FileCheckResult => ({ ok: false, reason: 'storage' }))
        .finally(() => {
          if (flights.get(input.key) === current) flights.delete(input.key);
        });
      flight = current;
      flights.set(input.key, flight);
    }
    flight.waiters += 1;
    try {
      return await flight.promise;
    } finally {
      flight.waiters -= 1;
      if (flight.waiters <= 0) flight.controller.abort();
    }
  }

  return { check };
}
