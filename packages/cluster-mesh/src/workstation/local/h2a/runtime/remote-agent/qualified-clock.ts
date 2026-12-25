/**
 * H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines", §8 "qualified
 * clock"): the qualified boot-time clock the native host uses to judge an
 * absolute authority deadline.
 *
 * The workstation cannot trust its own wall clock: it steps, and it is not the
 * broker's clock. It CAN trust `CLOCK_BOOTTIME`, which keeps counting across a
 * suspend, so any budget it derives from the boot clock is spent by a machine
 * that was asleep, not preserved by it. What it cannot do is pretend the UTC
 * reading it pairs that sample with is exact — so every sample carries its own
 * error bound, and the bound is never defaulted.
 *
 * For an absolute server deadline `D` the projection below answers only one
 * question: which boot-time reading is the LAST one that is still provably
 * before `D`? Both halves of the sample have to stay inside their own bound,
 * so the UTC upper bound (`utcMs + utcErrorBoundMs`) is what `D` is compared
 * against, and whatever budget survives is shrunk by the rate guard and the
 * read guard. A deadline reached this way can only be reached early.
 *
 * `MAX_UTC_ERROR_MS` is the qualification limit: a host that cannot state its
 * UTC uncertainty within that tolerance has no qualified sample, and an
 * unqualified clock authorizes nothing (BRIEF §8).
 */

/** Largest UTC uncertainty a sample may claim and stay qualified. */
export const MAX_UTC_ERROR_MS = 250 as const;
/** Fraction of the remaining budget the rate guard withholds. */
export const CLOCK_RATE_GUARD = 0.002 as const;
/** Flat budget the read guard withholds, in milliseconds. */
export const CLOCK_READ_GUARD_MS = 20 as const;

/**
 * One reading of the native clock. Every field is evidence, `utcErrorBoundMs`
 * included: it is what the source can say about its own accuracy, not an
 * assumption this module makes on its behalf.
 */
export interface QualifiedClockSample {
  /** `CLOCK_BOOTTIME`, milliseconds since boot, including suspend. */
  readonly bootTimeMs: number;
  /** UTC reading taken at the same instant, epoch milliseconds. */
  readonly utcMs: number;
  /** Half-width of the UTC reading's uncertainty, milliseconds. */
  readonly utcErrorBoundMs: number;
}

/** Why a sample was refused. Every value is reportable; none is a secret. */
export type QualifiedClockRefusal =
  | "clock-invalid"
  | "clock-unqualified"
  | "clock-uncertain"
  | "clock-regressed";

export type QualifiedClockSampleResult =
  | { readonly ok: true; readonly sample: QualifiedClockSample }
  | { readonly ok: false; readonly reason: QualifiedClockRefusal };

/** The three readings a sample needs, each injected so tests can drive them. */
export interface QualifiedClockSources {
  readonly bootTimeMs: () => number;
  readonly utcMs: () => number;
  /**
   * The uncertainty the UTC source reports about ITSELF. Absent means the
   * source has no qualified accuracy claim, which is not the same as an
   * accurate source: the sample is refused instead of being given a constant.
   */
  readonly utcErrorBoundMs?: () => number;
}

function readSource(source: (() => number) | undefined): number | null {
  if (source === undefined) return null;
  try {
    const value = source();
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Read one qualified sample, or explain why the clock cannot be qualified right
 * now. `bootTimeMs` must be non-negative; a negative reading is a wrapped or
 * nonsensical source, never "just after boot".
 */
export function readQualifiedClockSample(sources: QualifiedClockSources): QualifiedClockSampleResult {
  if (sources.utcErrorBoundMs === undefined) return { ok: false, reason: "clock-unqualified" };
  const bootTimeMs = readSource(sources.bootTimeMs);
  const utcMs = readSource(sources.utcMs);
  const utcErrorBoundMs = readSource(sources.utcErrorBoundMs);
  if (bootTimeMs === null || utcMs === null || utcErrorBoundMs === null) {
    return { ok: false, reason: "clock-invalid" };
  }
  if (bootTimeMs < 0 || utcErrorBoundMs < 0) return { ok: false, reason: "clock-invalid" };
  if (utcErrorBoundMs > MAX_UTC_ERROR_MS) return { ok: false, reason: "clock-uncertain" };
  return { ok: true, sample: { bootTimeMs, utcMs, utcErrorBoundMs } };
}

function isDeadlineMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * The last `CLOCK_BOOTTIME` reading that is provably before the absolute
 * deadline `deadlineUtcMs`, or `null` when the deadline itself is not a usable
 * absolute stamp (a caller holding one has a bug, not an expiry).
 *
 * `max(0, …)` is load-bearing: a deadline already behind the UTC upper bound
 * leaves no budget, and the answer is "now", never a negative bonus.
 */
export function localBootDeadline(sample: QualifiedClockSample, deadlineUtcMs: unknown): number | null {
  if (!isDeadlineMs(deadlineUtcMs)) return null;
  const utcUpper = sample.utcMs + sample.utcErrorBoundMs;
  const budget = Math.max(
    0,
    Math.floor((deadlineUtcMs - utcUpper) * (1 - CLOCK_RATE_GUARD)) - CLOCK_READ_GUARD_MS
  );
  return sample.bootTimeMs + budget;
}

export type QualifiedClockCheck =
  | { readonly state: "valid" }
  | { readonly state: "expired"; readonly deadlineUtcMs: number }
  | { readonly state: "refused"; readonly reason: QualifiedClockRefusal };

/**
 * Judge one deadline against one sample. Two independent conditions must hold:
 * the UTC upper bound is before the deadline, and the boot reading is before
 * the projected boot deadline. Either one failing is an expiry — uncertainty
 * is never an extension.
 *
 * `bootDeadlineMs` is the projection made from the ANCHOR sample, the one whose
 * UTC reading the deadline was matched to. It is passed in rather than
 * recomputed here on purpose: recomputing it from the current sample would let
 * a later boot reading re-derive a later bound from the same stale UTC stamp,
 * which is exactly the extension this check exists to prevent.
 */
export function checkQualifiedClock(
  sample: QualifiedClockSample | null,
  deadlineUtcMs: unknown,
  bootDeadlineMs?: number,
  /**
   * The boot reading to judge, when it is NOT the anchor's own. A bound
   * projected from the anchor sample must be compared against the reading the
   * workstation holds at the moment of the effect: the anchor's own boot
   * reading is in the past by however long the authority has been alive.
   */
  bootNowMs?: number
): QualifiedClockCheck {
  if (sample === null) return { state: "refused", reason: "clock-invalid" };
  if (!isDeadlineMs(deadlineUtcMs)) return { state: "refused", reason: "clock-invalid" };
  if (
    !Number.isFinite(sample.bootTimeMs) ||
    !Number.isFinite(sample.utcMs) ||
    !Number.isFinite(sample.utcErrorBoundMs) ||
    sample.bootTimeMs < 0 ||
    sample.utcErrorBoundMs < 0
  ) {
    return { state: "refused", reason: "clock-invalid" };
  }
  if (sample.utcErrorBoundMs > MAX_UTC_ERROR_MS) {
    return { state: "refused", reason: "clock-uncertain" };
  }
  if (!(sample.utcMs + sample.utcErrorBoundMs < deadlineUtcMs)) {
    return { state: "expired", deadlineUtcMs };
  }
  const bootDeadline = bootDeadlineMs ?? localBootDeadline(sample, deadlineUtcMs);
  if (bootDeadline === null || !Number.isFinite(bootDeadline)) {
    return { state: "refused", reason: "clock-invalid" };
  }
  const bootNow = bootNowMs ?? sample.bootTimeMs;
  if (!Number.isFinite(bootNow) || bootNow < sample.bootTimeMs) {
    return { state: "refused", reason: "clock-invalid" };
  }
  if (!(bootNow < bootDeadline)) return { state: "expired", deadlineUtcMs };
  return { state: "valid" };
}
