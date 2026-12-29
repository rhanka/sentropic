// A read of the comments store that fails for a passing reason is made again here: the store gives up at once, and its
// router answers 503 `incomplete` without the cause. Reads only: a write may have been committed.
import { AsyncLocalStorage } from 'node:async_hooks';

const ATTEMPTS = 3;
/** From the arrival of the request to its answer, retries included. The reader page itself speaks within five seconds. */
const READ_MS = 4200;
/** No retry starts later after the arrival. The store gives up after two seconds, and a read needs far less than one. */
const LAST_START_MS = 3000;
// Serialization failure, deadlock, lock not available, query cancelled (deadline), idle transaction ended.
const passing = new Set(['40001', '40P01', '55P03', '57014', '25P03']);
// The store's own words, without a SQLSTATE when its time ran out between two queries.
const passingConditions = new Set(['timeout', 'contention']);
interface FailureSlot { error?: unknown; last?: unknown; waits?: string }
const failures = new AsyncLocalStorage<FailureSlot>();

/** What the log may say of a failure: never its message, which can hold texts and identifiers. */
function causeOf(error: unknown) {
  const { code, sqlState, condition } = (error ?? {}) as { code?: unknown; sqlState?: unknown; condition?: unknown };
  return { errorClass: error instanceof Error ? error.constructor.name : typeof error,
    sqlState: [code, sqlState].find((value): value is string => typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value)) ?? null,
    condition: typeof condition === 'string' && /^[a-z_-]{1,40}$/.test(condition) ? condition : null };
}

/** Remembers why a store transaction failed, for the read that runs it. */
export async function noteFailure<T>(run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    const read = failures.getStore();
    if (read) read.error = read.last = error;
    throw error;
  }
}

/** What this read is waiting for (`gate` or `shared`), logged when its time stops it; cleared once its attempt begins. */
export function noteWait(waits?: string): void {
  const read = failures.getStore();
  if (read) read.waits = waits;
}

const incomplete = () => Response.json({ code: 'incomplete' }, { status: 503 });

/**
 * Answers a read at most `ms` after `arrived` (performance.now()), whatever `answer` does: session and rights included.
 * The signal given to `answer` aborts then: no other read starts.
 */
export async function withinReadTime(arrived: number, answer: (signal: AbortSignal) => Promise<Response>, ms = READ_MS): Promise<Response> {
  const stop = new AbortController();
  // Shared with the retries inside `answer`, so a read stopped by this time still logs the cause it noted.
  const failure: FailureSlot = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Response>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      const cause = causeOf(failure.last);
      console.error(JSON.stringify({ event: 'comments_read_failed', attempts: null,
        errorClass: failure.last ? cause.errorClass : 'ReadTimeout', sqlState: cause.sqlState,
        condition: cause.condition ?? failure.waits ?? null }));
      resolve(incomplete());
    }, Math.max(0, arrived + ms - performance.now()));
  });
  try { return await Promise.race([failures.run(failure, () => answer(stop.signal)), late]); } finally { clearTimeout(timer); }
}

/**
 * Makes a read again after a short random wait when it failed for a passing reason, until `signal` aborts.
 * When `canRetry` is given, a failure is made again only while it returns true (the read gate is idle):
 * under load a timeout is answered at once instead of adding another read. A contention failure is made
 * again under load too: it needs another transaction at the same moment. Logs a last failure's cause.
 */
export async function retryRead(read: () => Promise<Response>, signal?: AbortSignal, arrived = performance.now(),
  canRetry?: () => boolean, sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<Response> {
  const stopped = () => signal?.aborted === true;
  if (stopped()) return incomplete();
  // Inside `withinReadTime` the slot is already there: reuse it instead of shadowing it, cleared per attempt.
  const outer = failures.getStore();
  for (let attempt = 1; ; attempt += 1) {
    const failure: FailureSlot = outer ?? {};
    if (outer) outer.error = undefined;
    const response = await (outer ? read() : failures.run(failure, read));
    if (response.status !== 503) return response;
    const cause = causeOf(failure.error);
    const passes = cause.sqlState ? passing.has(cause.sqlState) : passingConditions.has(cause.condition ?? '');
    const conflict = cause.condition === 'contention' || cause.sqlState === '40001' || cause.sqlState === '40P01';
    if (attempt === ATTEMPTS || !passes || stopped() || performance.now() - arrived > LAST_START_MS ||
      (!conflict && canRetry !== undefined && !canRetry())) {
      if (!stopped()) console.error(JSON.stringify({ event: 'comments_read_failed', attempts: attempt, ...cause, condition: cause.condition ?? failure.waits ?? null }));
      return response;
    }
    await sleep(20 + Math.random() * 80 * attempt);
    if (stopped()) return response;
  }
}
