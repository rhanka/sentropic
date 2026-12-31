// A published file goes from S3 to the reader in chunks of at most 64 KiB, at
// the speed of the reader. Nothing in this module holds a whole file.
import { createHash } from 'node:crypto';
import { pipeline, Readable } from 'node:stream';
import { createGzip } from 'node:zlib';
import type { ServerResponse } from 'node:http';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { ContentResponse } from '@sentropic/artifacts/content/handler';
import type { OpenedBlobBody } from '@sentropic/artifacts/content/versioned-ref';
import { MAX_PREFIX } from './head-prefix.ts';

export type Body = NonNullable<ContentResponse['stream']>;
/** Bytes to add at one position of a file. */
export type Insertion = { offset: number; bytes: Uint8Array };

const RIGHTS_CHECK_MS = 30_000;
// Node sees a slow reader progress only when the system takes more bytes, and the
// system buffers about 4.7 MiB for a reader who takes none (measured in CI). A reader
// that empties them in 300 s, 4,736 KiB / 300 s = about 16 KiB/s, is never cut.
const IDLE_MS = 300_000;
/** S3 without a byte for this long is a failure, before the answer as during it. */
const SOURCE_MS = 60_000;
const SMALL_READ_MS = 10_000;
/** A file up to this size leaves S3 whole before it is sent: a slow reader of it holds no S3 connection. */
export const SMALL_FILE_BYTES = 256 * 1024;

/** The answer whose body `pipeBody` sends chunk by chunk. */
export class StreamedResponse extends Response {}

/** A download that cannot finish. The message is a fixed text, without address or user: it can be logged. */
export class DownloadError extends Error {
  /** True when S3 failed, false when the file or the right to read it is at fault. */
  readonly storage: boolean;
  constructor(message: string, storage: boolean, cause?: unknown) {
    super(message, { cause });
    this.storage = storage;
  }
}
const silent = () => new DownloadError('Pages download cut: S3 sent nothing for too long', true);

// A generator that never started skips its own cleanup, so every stage cancels
// the S3 body first and never relies on `return()` alone.
const through = (source: Body, chunks: AsyncGenerator<Uint8Array>): Body =>
  Object.assign(chunks, { cancel: async () => {
    await source.cancel?.();
    void chunks.return(undefined).catch(() => undefined);
  } });

/**
 * One chunk per event-loop turn. With a digest, the last chunk is held back
 * until the whole file matches: a complete answer is always a verified one.
 * A range has no digest to match and keeps the length checks of the package.
 */
export function pacedBody(opened: OpenedBlobBody, digest?: string): OpenedBlobBody {
  let cancelled = false;
  async function* chunks() {
    const hash = digest === undefined ? undefined : createHash('sha256');
    let held: Uint8Array | undefined;
    try {
      for await (const chunk of opened.stream) {
        if (!chunk.byteLength) continue;
        await nextTurn();
        hash?.update(chunk);
        if (held) yield held;
        held = undefined;
        if (hash) held = chunk;
        else yield chunk;
      }
    } catch (error) {
      throw new DownloadError('Pages download cut: S3 did not send the whole file', true, error);
    }
    if (cancelled || !hash) return;
    if (hash.digest('hex') !== digest) {
      throw new DownloadError('Pages download cut: a stored file does not match its digest', false);
    }
    if (held) yield held;
  }
  return { byteLength: opened.byteLength, stream: chunks(),
    cancel: () => { cancelled = true; return opened.cancel(); } };
}

/** Checks the live right to read again during a long download, before the next chunk leaves. */
export function permittedBody(source: Body, permitted: () => Promise<boolean>): Body {
  async function* chunks() {
    let checked = Date.now();
    for await (const chunk of source) {
      if (Date.now() - checked >= RIGHTS_CHECK_MS) {
        if (!await permitted()) throw new DownloadError('Pages download cut: the right to read was withdrawn', false);
        checked = Date.now();
      }
      yield chunk;
    }
  }
  return through(source, chunks());
}

export type DownloadLimits = { max?: number; perAccount?: number; queue?: number; waitMs?: number; heldBytes?: number };
/** `waited` tells the caller that time has passed since its last check of the rights. */
export type DownloadPlace = { release(): void; waited: boolean };

/**
 * One place for each S3 body open in this process. The reader client has 70 connections for these
 * 40 places and the 20 of visitors, so a request waits here and never in the pool of the client. An account takes 10 places
 * at most: a place goes to the first request, in the order of arrival, whose account may take it.
 * A full page asks for 120 files: 1,000 requests can wait. The answer is empty when the queue is full,
 * after `waitMs`, or as soon as `signal` tells that the client has left.
 */
export function createDownloadPlaces({ max = 40, perAccount = 10, queue = 1000, waitMs = 10_000 }: DownloadLimits = {}) {
  let used = 0;
  const heldBy = new Map<string, number>();
  const mayTake = (account: string) => used < max && (heldBy.get(account) ?? 0) < perAccount;
  // A set keeps the order of arrival, and a request in the middle leaves it at no cost.
  const waiting = new Set<{ account: string; take: () => void }>();
  const place = (account: string, waited: boolean): DownloadPlace => {
    used += 1;
    heldBy.set(account, (heldBy.get(account) ?? 0) + 1);
    let held = true;
    return { waited, release() {
      if (!held) return;
      held = false;
      used -= 1;
      const left = heldBy.get(account)! - 1;
      if (left) heldBy.set(account, left);
      else heldBy.delete(account);
      // One place came back, so at most one request can take one.
      for (const next of waiting) if (mayTake(next.account)) return next.take();
    } };
  };
  return (account: string, signal?: AbortSignal) => new Promise<DownloadPlace | undefined>((resolve) => {
    if (signal?.aborted) return resolve(undefined);
    // No request that could take this place waits for it: it would have taken it on the last release.
    if (mayTake(account)) return resolve(place(account, false));
    if (waiting.size >= queue) return resolve(undefined);
    const settle = (result?: DownloadPlace) => {
      waiting.delete(next);
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
      resolve(result);
    };
    const next = { account, take: () => settle(place(account, true)) };
    const leave = () => settle();
    const timer = setTimeout(leave, waitMs);
    signal?.addEventListener('abort', leave);
    waiting.add(next);
  });
}

/**
 * The files read whole and not yet handed to the system, all readers together: 64 MiB, which is 256
 * files of the largest size. With 40 longer downloads of 256 KiB each, the process holds 74 MiB of
 * published bytes at most. The answer is empty when `bytes` do not fit, else it gives them back.
 */
export function createByteBudget(max = 64 * 1024 * 1024) {
  let used = 0;
  return (bytes: number) => {
    if (used + bytes > max) return;
    used += bytes;
    let held = true;
    return () => {
      if (held) used -= bytes;
      held = false;
    };
  };
}

/** A file already read, as a body. */
export async function* wholeBody(bytes: Uint8Array): AsyncGenerator<Uint8Array> {
  if (bytes.byteLength) yield bytes;
}

/** Calls `release` once the source has ended, failed or been cancelled. */
export function releasingBody(source: Body, release: () => void): Body {
  async function* chunks() {
    try { yield* source; } finally { release(); }
  }
  const body = through(source, chunks());
  const cancel = body.cancel;
  return Object.assign(body, { cancel: async () => { try { await cancel?.(); } finally { release(); } } });
}

/** Adds the reader agent to a page: the first 64 KiB are held once to `locate` its place. */
export function insertedBody(source: Body, locate: (start: Buffer) => Insertion): Body {
  async function* chunks() {
    let insertion: Insertion | undefined;
    let waiting: Uint8Array[] = [];
    let waitingBytes = 0;
    let seen = 0;
    let inserted = false;
    function* place(chunk: Uint8Array, { offset, bytes }: Insertion) {
      const at = offset - seen;
      seen += chunk.byteLength;
      if (inserted || at > chunk.byteLength) { yield chunk; return; }
      inserted = true;
      if (at) yield chunk.subarray(0, at);
      yield bytes;
      if (at < chunk.byteLength) yield chunk.subarray(at);
    }
    for await (const chunk of source) {
      if (insertion) { yield* place(chunk, insertion); continue; }
      waiting.push(chunk);
      waitingBytes += chunk.byteLength;
      if (waitingBytes < MAX_PREFIX) continue;
      insertion = locate(Buffer.concat(waiting));
      for (const part of waiting) yield* place(part, insertion);
      waiting = [];
    }
    insertion ??= locate(Buffer.concat(waiting));
    for (const part of waiting) yield* place(part, insertion);
    if (!inserted) yield insertion.bytes;
  }
  return through(source, chunks());
}

/**
 * Obtains the first chunk before the answer has a status, so that a failure there still has one.
 * The answer is empty, and the source closed, as soon as `signal` tells that the client has left.
 */
export async function primedBody(source: Body, signal?: AbortSignal, sourceMs = SOURCE_MS): Promise<Body | undefined> {
  const iterator = source[Symbol.asyncIterator]();
  let cut!: () => void;
  const stalled = new Promise<never>((_, reject) => { cut = () => reject(silent()); });
  const timer = setTimeout(cut, sourceMs);
  signal?.addEventListener('abort', cut);
  if (signal?.aborted) cut();
  let first: IteratorResult<Uint8Array>;
  try {
    first = await Promise.race([iterator.next(), stalled]);
  } catch (error) {
    await source.cancel?.();
    if (signal?.aborted) return;
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cut);
  }
  async function* chunks() {
    if (first.done) return;
    yield first.value;
    yield* { [Symbol.asyncIterator]: () => iterator };
  }
  return through(source, chunks());
}

/** Pulls one chunk per read and none in advance; leaving calls the body's own `cancel`. */
export function webBody(source: Body): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await iterator.next();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        await source.cancel?.();
        throw error;
      }
    },
    cancel: () => source.cancel?.(),
  }, { highWaterMark: 0 });
}

/** Reads a small file, or its first bytes. Longer than `limit`, slower than 10 s or a client who left: an error. */
export async function readBody(source: Body, limit: number, signal?: AbortSignal) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  let stalled = false;
  const cut = () => {
    stalled = true;
    void source.cancel?.().catch(() => undefined);
  };
  const timer = setTimeout(cut, SMALL_READ_MS);
  signal?.addEventListener('abort', cut);
  if (signal?.aborted) cut();
  try {
    for await (const chunk of source) {
      length += chunk.byteLength;
      if (length > limit) throw new Error('Published file is too long to be held');
      chunks.push(chunk);
    }
    if (stalled) throw silent();
    return Buffer.concat(chunks, length);
  } catch (error) {
    throw stalled ? silent() : error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cut);
    await source.cancel?.();
  }
}

/**
 * Sends a body at the speed of the reader, one chunk at a time. A reader who leaves or takes nothing
 * for 300 s, or S3 silent for 60 s, closes the body. An error of the body is thrown: the caller cuts
 * the connection, so the reader never takes a part for the whole.
 */
export async function pipeBody(res: ServerResponse, body: ReadableStream<Uint8Array>, idleMs = IDLE_MS, sourceMs = SOURCE_MS) {
  const reader = body.getReader();
  const leave = () => { void reader.cancel().catch(() => undefined); };
  if (res.destroyed) return leave();
  let stalled = false;
  /** Waits for one side. After `ms` the body is closed and the connection cut, which ends either wait. */
  async function within<T>(ms: number, work: Promise<T>, late?: () => void) {
    const timer = setTimeout(() => { late?.(); leave(); res.destroy(); }, ms);
    try { return await work; } finally { clearTimeout(timer); }
  }
  res.once('close', leave);
  try {
    for (;;) {
      const { done, value } = await within(sourceMs, reader.read(), () => { stalled = true; });
      if (stalled) throw silent();
      if (res.destroyed) return;
      if (done) break;
      await within(idleMs, taken(res, (sent) => res.write(value, sent)));
      if (res.destroyed) return;
    }
    await within(idleMs, taken(res, (sent) => res.end(sent)));
  } finally {
    res.off('close', leave);
  }
}

/** Resolves once the system has taken all the bytes of `send`, or the connection is closed. */
const taken = (res: ServerResponse, send: (sent: () => void) => void) => new Promise<void>((resolve) => {
  const done = () => { res.off('close', done); resolve(); };
  res.once('close', done);
  send(done);
});

/** Compression admission counts uncompressed source bytes over the preceding second. */
export function createGzipBudget(now = () => performance.now()) {
  const maximum = 8 * 1024 * 1024;
  let active = 0;
  let bytes = 0;
  const history: { size: number; time: number }[] = [];
  let first = 0;

  function available(size: number) {
    const cutoff = now() - 1_000;
    while (first < history.length && history[first].time <= cutoff) bytes -= history[first++].size;
    if (first === history.length || first >= 8192) {
      history.splice(0, first);
      first = 0;
    }
    return active < 16 && size <= maximum - bytes;
  }

  return {
    take(size: number, head = false) {
      if (!available(size)) return;
      // HEAD uses the same admission decision without spending a body budget.
      if (head) return () => {};
      history.push({ size, time: now() });
      bytes += size;
      active++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active--;
      };
    },
  };
}

/** Only a clean source end finishes gzip. A source error destroys the pipeline before its trailer. */
export function gzipBody(source: Body): Body {
  const input = Readable.from(source, { objectMode: false });
  const gzip = createGzip({ level: 5 });
  pipeline(input, gzip, () => { /* the iterator observes pipeline errors */ });
  return Object.assign(gzip, { async cancel() {
    input.destroy();
    gzip.destroy();
    await source.cancel?.();
  } });
}
