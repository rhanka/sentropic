import { readFileSync } from 'node:fs';

/**
 * MONDAY.md r4 §4.3.2 — suspend-aware qualified clock contract (M5).
 *
 * `Date.now()`, `process.hrtime.bigint()` and `performance.now()` alone are
 * NOT acceptable substitutes for the native enforcement clock: they do not
 * advance through suspend the way Linux `CLOCK_BOOTTIME` does. Every absolute
 * deadline is therefore paired with a conservative boot-time deadline, and a
 * later sample never extends an already installed one.
 *
 * Failure to obtain a qualified sample is a control refusal, never a fallback
 * to an unqualified clock. The previous five-second divergence threshold is
 * deleted: discontinuity is judged against the combined uncertainty and rate
 * bounds below.
 */

export interface QualifiedClockSample {
  /** Linux `CLOCK_BOOTTIME`, milliseconds — advances through suspend. */
  readonly bootTimeMs: number;
  /** Wall-clock milliseconds (UTC). */
  readonly utcMs: number;
  /** Uncertainty bound on `utcMs`, from a qualified source, never a bare constant. */
  readonly utcErrorBoundMs: number;
}

/** r4 v1 conservative qualification limits (§4.3.2). */
export const maxUtcErrorMs = 250;
export const clockRateGuard = 0.002;
export const clockReadGuardMs = 20;

export interface QualifiedClockPort {
  /** Native UTC requires independent evidence within this request window. */
  synchronized?(request: QualifiedClockSample, databaseTime: unknown): boolean;
  /**
   * One qualified sample, or `null` when qualification fails (read error,
   * non-finite values, lost sync qualification, bound above `MAX_UTC_ERROR_MS`).
   */
  sample(): QualifiedClockSample | null;
}

export function isQualifiedSample(sample: QualifiedClockSample | null): sample is QualifiedClockSample {
  return sample !== null &&
    Number.isFinite(sample.bootTimeMs) && sample.bootTimeMs >= 0 &&
    Number.isFinite(sample.utcMs) &&
    Number.isFinite(sample.utcErrorBoundMs) && sample.utcErrorBoundMs >= 0 &&
    sample.utcErrorBoundMs <= maxUtcErrorMs;
}

export const utcUpper = (sample: QualifiedClockSample): number => sample.utcMs + sample.utcErrorBoundMs;
export const utcLower = (sample: QualifiedClockSample): number => sample.utcMs - sample.utcErrorBoundMs;

/**
 * §4.3.2 — conservative local boot-time deadline for an absolute deadline `D`:
 *
 * ```ts
 * localBootDeadline = sample.bootTimeMs
 *   + max(0, floor((D - utcUpper) * (1 - CLOCK_RATE_GUARD)) - CLOCK_READ_GUARD_MS)
 * ```
 */
export function computeLocalBootDeadline(sample: QualifiedClockSample, deadlineMs: number): number {
  return sample.bootTimeMs +
    Math.max(0, Math.floor((deadlineMs - utcUpper(sample)) * (1 - clockRateGuard)) - clockReadGuardMs);
}

/**
 * Both conditions must hold for an installed deadline: the qualified UTC upper
 * bound is before the absolute deadline AND the current `CLOCK_BOOTTIME` is
 * before the installed boot-time deadline.
 */
export function deadlineHolds(
  sample: QualifiedClockSample,
  installedBootDeadline: number,
  deadlineMs: number,
): boolean {
  return utcUpper(sample) < deadlineMs && sample.bootTimeMs < installedBootDeadline;
}

/**
 * §4.3.2 clock-continuity check between two qualified samples. Anything outside
 * the combined uncertainty and rate bounds — read failure, lost qualification,
 * boot-time regression, UTC/boot-time discontinuity — is clock uncertainty.
 */
export function samplesContinuous(
  previous: QualifiedClockSample,
  next: QualifiedClockSample,
): boolean {
  if (!isQualifiedSample(previous) || !isQualifiedSample(next)) return false;
  if (next.bootTimeMs < previous.bootTimeMs) return false;
  const bootDelta = next.bootTimeMs - previous.bootTimeMs;
  const utcDelta = next.utcMs - previous.utcMs;
  const tolerance = previous.utcErrorBoundMs + next.utcErrorBoundMs +
    bootDelta * clockRateGuard + clockReadGuardMs;
  return Math.abs(utcDelta - bootDelta) <= tolerance;
}

function readProcUptimeBootMs(): number | null {
  try {
    const first = readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/u)[0];
    const seconds = Number(first);
    // /proc/uptime is CLOCK_BOOTTIME-based: it includes time spent suspended.
    return Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds * 1000) : null;
  } catch {
    return null;
  }
}

export interface LinuxQualifiedClockOptions {
  /**
   * BLOCKER-6: the ONLY bound source. An operator-verified UTC error bound in
   * ms (production: `REMOTE_UTC_ERROR_BOUND_MS`), from real synchronization
   * evidence for the host. A kernel clocksource name is evidence about counter
   * hardware, never about UTC synchronization, so it can no longer qualify a
   * sample; without an explicit bound the sample is unqualified and control
   * refuses. `0` is accepted for tests that drive the fake clock contract.
   */
  readonly verifiedUtcErrorBoundMs?: number;
  readonly readBootMs?: () => number | null;
  readonly now?: () => number;
}

/**
 * Linux adapter: `CLOCK_BOOTTIME` from `/proc/uptime`, UTC from `Date.now()`,
 * and the error bound from the operator-verified configuration. Anything else
 * is unqualified and control refuses.
 */
export function createLinuxQualifiedClock(options: LinuxQualifiedClockOptions = {}): QualifiedClockPort {
  const readBootMs = options.readBootMs ?? readProcUptimeBootMs;
  const now = options.now ?? Date.now;
  return {
    synchronized(request, databaseTime) {
      const receipt = this.sample();
      // A continuous local clock can still be minutes wrong after a step.
      // heartbeat_at is written by clock_timestamp() in this exact renewal.
      return receipt !== null && samplesContinuous(request, receipt) && databaseTime instanceof Date &&
        databaseTime.getTime() >= utcLower(request) && databaseTime.getTime() <= utcUpper(receipt);
    },
    sample() {
      const bootTimeMs = readBootMs();
      const utcMs = now();
      if (bootTimeMs === null || !Number.isFinite(utcMs)) return null;
      const bound = options.verifiedUtcErrorBoundMs;
      if (bound === undefined) return null;
      const sample = { bootTimeMs, utcMs, utcErrorBoundMs: bound };
      return isQualifiedSample(sample) ? sample : null;
    },
  };
}

/** Test double: a scripted sequence of samples. */
export function createFakeQualifiedClock(samples: (QualifiedClockSample | null)[]): QualifiedClockPort & {
  push(sample: QualifiedClockSample | null): void;
} {
  const queue = [...samples];
  return {
    sample: () => queue.shift() ?? null,
    push: (sample) => { queue.push(sample); },
  };
}
