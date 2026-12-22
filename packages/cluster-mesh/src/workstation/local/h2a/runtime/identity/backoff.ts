/**
 * The identity worker's retry schedule.
 *
 * A worker used to re-enter the resolution every 200 ms until the parent's 20 s
 * budget expired, for whatever contention it met (a live holder on `identity/.lock`
 * or on `registry/.lock`). Nineteen conductors doing that at once cost 88 % of a
 * machine's CPU while nothing progressed. Two properties are load-bearing here:
 *
 * - the delay grows EXPONENTIALLY, so a lock that stays held is polled a handful of
 *   times per budget instead of a hundred;
 * - every draw is JITTERED, so the workers queueing on the same generation do not
 *   wake in lockstep and re-collide on each round.
 *
 * The attempt count is bounded too: past `maxAttempts` the request fails with the
 * typed busy/timeout error instead of looping to the deadline. Waiting longer is
 * the caller's decision (a later tool call re-attempts), never a hot loop.
 */

/** Retry schedule of one identity request. */
export const IDENTITY_WORKER_BACKOFF = {
  /** First retry delay (ms). */
  baseMs: 200,
  /** Hard cap on any single retry delay (ms). */
  capMs: 5_000,
  /** Hard bound on resolution attempts for ONE request. */
  maxAttempts: 12
} as const;

/**
 * Delay before attempt `attempt + 1`, in ms.
 *
 * `attempt` is the zero-based index of the attempt that just failed: 0 gives
 * `baseMs`, 1 gives `2 × baseMs`, … clamped to `capMs`. `jitterRatio` in `[0, 1]`
 * spreads the draw over the upper half of the exponential step, so the result
 * stays within `[half, full]` of the step (never longer than the uncapped step,
 * never zero) while still de-synchronizing concurrent workers. `jitterRatio = 0`
 * is the bare schedule, which keeps the shape testable.
 */
export function identityWorkerBackoffDelayMs(attempt: number, jitterRatio: number): number {
  const { baseMs, capMs } = IDENTITY_WORKER_BACKOFF;
  const step = Math.min(capMs, baseMs * 2 ** Math.min(attempt, 32));
  const half = Math.floor(step / 2);
  const clamped = Number.isFinite(jitterRatio) ? Math.min(Math.max(jitterRatio, 0), 1) : 0;
  return Math.min(capMs, Math.max(half, step - Math.floor(clamped * half)));
}
