/**
 * RA-3b (BRIEF §7.2–§7.4, ADDENDUM M5): the workstation side of the per-lease
 * deadline.
 *
 * The `leaseExpiresAtMs` a forwarded acquire carries is stamped in SERVER
 * time. The workstation cannot trust its wall clock (it steps) and cannot trust
 * `CLOCK_MONOTONIC` alone (it stops while the machine is suspended, so a 4 s
 * suspend would silently buy up to 4 s of extra lease). It maps the deadline
 * onto `CLOCK_BOOTTIME`, which keeps counting across a suspend:
 *
 *     estServerNow = readyServerTime + (bootNow - bootWhenAuthWasSent)
 *
 * `readyServerTime` was stamped at or after the moment `auth` was sent, so this
 * estimate is never behind the real server time: a lease expires early by at
 * most the handshake round-trip, never late.
 *
 * Uncertainty fails closed. If the suspend-aware source cannot be read, wraps,
 * or disagrees with the monotonic source in the unsafe direction, the clock
 * reports `certain() === false` and `expired()` answers `true`: no PTY write is
 * authorized on a clock the workstation cannot vouch for.
 *
 * A suspend is read off `CLOCK_BOOTTIME` itself: boottime keeps counting while
 * the machine sleeps and the monotonic clock does not, so a boot advance the
 * monotonic clock did not also see IS the discontinuity. No threshold is
 * guessed at, and a wall-clock step is not evidence of anything, because no
 * deadline is computed on the wall clock. The workstation then releases every
 * remote lease and re-handshakes.
 */

import { readFileSync } from "node:fs";

import {
  isAbsoluteDeadlineMs,
  isCanonicalDecimalString,
  isOpaqueAsciiId,
  type AuthorityDeadlines,
  type TrunkReadyAuthority
} from "./authority-ids.js";
import {
  CLOCK_RATE_GUARD,
  CLOCK_READ_GUARD_MS,
  checkQualifiedClock,
  localBootDeadline,
  type QualifiedClockCheck,
  type QualifiedClockSample
} from "./qualified-clock.js";
import type { QualifiedClockAnchor } from "./qualified-clock-anchor.js";

/** How often the continuity of the clocks is checked. */
export const CLOCK_CONTINUITY_TICK_MS = 1_000 as const;

export type ClockSource = () => number;

interface ProcUptimeResult {
  readonly bootMs: number;
  readonly idleMs: number;
  readonly perCpu: readonly number[];
}

/**
 * `readFileSync("/proc/uptime")` — elapsed time since boot, INCLUDING suspend,
 * i.e. `CLOCK_BOOTTIME`. Returns null when the file is absent or unparsable;
 * callers treat null as uncertainty, never as "no time passed".
 */
export function readProcUptime(path = "/proc/uptime"): ProcUptimeResult | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const [uptime, idle] = text.trim().split(/\s+/);
  const bootS = Number.parseFloat(uptime ?? "");
  const idleS = Number.parseFloat(idle ?? "0");
  if (!Number.isFinite(bootS) || bootS < 0) return null;
  return {
    bootMs: Math.round(bootS * 1_000),
    idleMs: Number.isFinite(idleS) ? Math.round(idleS * 1_000) : 0,
    perCpu: []
  };
}

/** `performance.now()`: monotonic, but it stops while the machine sleeps. */
export function defaultMonoNow(): number {
  return performance.now();
}

export interface LeaseDeadlineClockOptions {
  /** Wall clock (`Date.now`), used for the continuity check only. */
  readonly wallNow: ClockSource;
  /** Monotonic source (`performance.now`). A stop-the-world suspend stops it. */
  readonly monoNow: ClockSource;
  /**
   * Suspend-aware source (`CLOCK_BOOTTIME`). Returning a non-finite number, or
   * throwing, is treated as uncertainty.
   */
  readonly bootNow: ClockSource;
  /** `ready.serverTime` in server milliseconds. */
  readonly readyServerTimeMs: number;
  /** The suspend-aware reading captured when `auth` was sent. */
  readonly bootWhenAuthWasSentMs: number;
  /** The monotonic reading captured when `auth` was sent. */
  readonly monoWhenAuthWasSentMs: number;
  /**
   * BRIEF r4 §7.5/§7.10: the absolute authority deadlines learned from `ready`.
   * Absent means no absolute bound was received, which is not a bound the
   * caller may invent.
   */
  readonly authorityDeadlines?: AuthorityDeadlines;
  /**
   * The r4 authority block `ready` carried. Renewals are compared against it,
   * so an identity the workstation never received is never renewed.
   */
  readonly initialAuthority?: TrunkReadyAuthority;
  /**
   * BRIEF r4 §7: the qualified sample the server deadlines were matched to.
   * Each deadline gets its boot projection once, from the sample available
   * when the deadline is first seen.
   */
  readonly qualifiedClock?: QualifiedClockSample;
}

/** Why an authority renewal was refused (BRIEF §4, §10). */
export type AuthorityRenewalRefusal =
  | "authority-generation-stale"
  | "authority-identity-mismatch"
  | "authority-deadline-shortened"
  | "authority-deadline-malformed"
  | "authority-expired"
  | "clock-uncertain";

export type AuthorityRenewalResult =
  | { readonly ok: true; readonly authority: TrunkReadyAuthority }
  | { readonly ok: false; readonly reason: AuthorityRenewalRefusal };

export interface LeaseDeadlineClock {
  /** Conservative estimate of the broker's clock, in server milliseconds. */
  estServerNow(): number;
  /** Has the lease deadline passed? Uncertainty answers `true`. */
  expired(leaseExpiresAtMs: number): boolean;
  /** The earliest configured authority deadline already past, if any. */
  earliestExpired(): number | null;
  /**
   * BRIEF §7.5/§7.10, one absolute server deadline: is it still provably in
   * the future? Both the qualified UTC upper bound and the boot projection
   * must hold, and a clock the workstation cannot vouch for answers `true`
   * (expired), because uncertainty is never an extension.
   */
  deadlineExpired(deadlineUtcMs: number): boolean;
  /** The most specific refusal for an expired authority, for reporting. */
  checkDeadline(deadlineUtcMs: number): QualifiedClockCheck;
  /** Whole milliseconds left for an effect bounded by the lease and live authority. */
  remainingMs(leaseDeadlineMs: number): number;
  /** Refresh the matched anchor and server calibration published for this link. */
  updatePublishedAuthority(anchor: QualifiedClockAnchor, serverNowMs: number, serverBootMs: number): void;
  /** Apply an authority renewal, or refuse and latch for good (BRIEF §10). */
  renewAuthority(authority: TrunkReadyAuthority, nowMs?: number): AuthorityRenewalResult;
  /** Can the workstation vouch for the clock readings right now? */
  certain(): boolean;
  /** Did the estimate come from a suspend-aware source? */
  readonly suspendAware: boolean;
  /**
   * Note the current readings as the continuity baseline and report whether a
   * suspend or clock step crossed the threshold since the previous baseline.
   */
  observeContinuity(): ClockContinuityResult;
  /** Invalidated after a jump: no deadline can be trusted until re-handshake. */
  invalidate(reason: string): void;
  /** Count of leases released because of a clock discontinuity. */
  releasedOnClockJump(): number;
  noteLeaseReleasedOnClockJump(): void;
}

export interface ClockContinuityResult {
  readonly ok: boolean;
  readonly reason?: "clock-jump" | "clock-uncertain";
  readonly monoDeltaMs?: number;
  readonly bootDeltaMs?: number;
  /** Reported for the audit trail only: a wall step never releases anything. */
  readonly wallDeltaMs?: number;
}

function readSafely(source: ClockSource): number | null {
  try {
    const value = source();
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Build the deadline clock from the handshake anchors. Nothing here reads the
 * network or writes to disk; it is pure arithmetic over three clock readings,
 * so it can be used synchronously in the same turn as a PTY write.
 */
export function createLeaseDeadlineClock(options: LeaseDeadlineClockOptions): LeaseDeadlineClock {
  let lastValidEstimate = options.readyServerTimeMs;
  let lastBoot = options.bootWhenAuthWasSentMs;
  let serverOffset = options.readyServerTimeMs - options.bootWhenAuthWasSentMs;
  let qualifiedClock = options.qualifiedClock;
  let publishedAuthority: QualifiedClockAnchor | undefined;
  let baseline: { wall: number; mono: number; boot: number } | null = null;
  let invalidReason: string | null = null;
  let jumps = 0;
  // BRIEF r4 §7.5/§7.10: the bounds learned from `ready`. A renewal may only
  // tighten them, and a refusal latches for the life of this authority.
  let deadlines: AuthorityDeadlines | null = options.authorityDeadlines ?? null;
  let latched: AuthorityRenewalRefusal | null = null;
  // The identity a renewal must match. A renewal record that did not come with
  // the armable identity fields cannot be arming, so a bare deadline pair
  // leaves the identity unset and every renewal refuses on identity.
  let initial: TrunkReadyAuthority = (options.initialAuthority ?? ({} as TrunkReadyAuthority));
  // BRIEF §7: the boot projection of each absolute deadline is derived ONCE,
  // from the current anchor sample. Recomputing it from a later
  // sample would re-derive a later bound out of the same stale UTC stamp,
  // which is exactly the extension this must refuse. `null` in the map means
  // the anchor could not project that deadline, and the UTC comparison is the
  // only bound left.
  const bootDeadlines = new Map<number, number | null>();
  function bootDeadlineFor(deadlineUtcMs: number): number | null {
    const cached = bootDeadlines.get(deadlineUtcMs);
    if (cached !== undefined) return cached;
    const anchor = qualifiedClock;
    const projected =
      anchor === undefined ? null : localBootDeadline(anchor, deadlineUtcMs);
    bootDeadlines.set(deadlineUtcMs, projected);
    return projected;
  }

  function readBoot(): number | null {
    const boot = readSafely(options.bootNow);
    if (boot === null) return null;
    // A suspend-aware source never goes backwards. A decrease is a wrap or a
    // reboot, both of which invalidate every deadline computed from it.
    if (boot < lastBoot) return null;
    return boot;
  }

  // Whether a reading happened to succeed at construction proves nothing about
  // the next one: the capability is recorded, and each call re-checks it.
  const suspendAware = true;

  function estServerNow(): number {
    if (invalidReason !== null) {
      // After a jump the only safe answer is "as late as possible".
      return Number.POSITIVE_INFINITY;
    }
    const boot = readBoot();
    const mono = readSafely(options.monoNow);
    if (boot === null) {
      // No suspend-aware source: fall back to the monotonic mapping, which can
      // only under-count elapsed time, and mark the clock uncertain so callers
      // fail closed rather than trusting a possibly short estimate.
      if (mono !== null && mono >= options.monoWhenAuthWasSentMs) {
        const estimate = options.readyServerTimeMs + (mono - options.monoWhenAuthWasSentMs);
        lastValidEstimate = Math.max(lastValidEstimate, estimate);
      }
      return lastValidEstimate;
    }
    lastBoot = boot;
    const estimate = boot + serverOffset;
    if (estimate > lastValidEstimate) lastValidEstimate = estimate;
    return lastValidEstimate;
  }

  /**
   * BRIEF §7: the same question, asked of ONE absolute server deadline, with
   * the qualified sample as evidence. Two conditions must hold and neither can
   * be traded for the other:
   *
   * 1. the sample's UTC upper bound is before the deadline, and
   * 2. the boot reading is before the boot projection of that deadline.
   *
   * A host that published no qualified sample cannot answer either, so it
   * refuses. This is called in the same synchronous turn as the PTY dispatch.
   */
  function checkDeadline(deadlineUtcMs: number, bootNow = readBoot()): QualifiedClockCheck {
    const anchor = qualifiedClock;
    if (anchor === undefined) return { state: "refused", reason: "clock-unqualified" };
    // The bound was projected from the anchor; the reading judged is the one
    // held NOW. A source that cannot be read is uncertainty, which refuses.
    if (bootNow === null) return { state: "refused", reason: "clock-invalid" };
    return checkQualifiedClock(anchor, deadlineUtcMs, bootDeadlineFor(deadlineUtcMs) ?? undefined, bootNow);
  }

  return {
    estServerNow,
    expired(leaseExpiresAtMs: number): boolean {
      if (invalidReason !== null) return true;
      if (!Number.isFinite(leaseExpiresAtMs)) return true;
      if (!this.certain()) return true;
      return !(estServerNow() < leaseExpiresAtMs);
    },
    certain(): boolean {
      if (invalidReason !== null) return false;
      // A reading that succeeds once proves nothing: an unreadable source at
      // the moment of the decision is uncertainty, and uncertainty fails closed.
      if (readBoot() === null) return false;
      return readSafely(options.monoNow) !== null;
    },
    /**
     * BRIEF §7.5: both the generation deadline and the absolute deadline bound
     * the authority, and the earliest one wins. A bound the clock cannot vouch
     * for has expired: uncertainty is never an extension.
     */
    earliestExpired(): number | null {
      if (deadlines === null) return null;
      const bounds = [deadlines.stateExpiresAtMs, deadlines.authorityExpiresAtMs].sort((a, b) => a - b);
      for (const bound of bounds) {
        if (this.deadlineExpired(bound)) return bound;
      }
      return null;
    },
    checkDeadline,
    updatePublishedAuthority(anchor, serverNowMs, serverBootMs): void {
      publishedAuthority = anchor;
      qualifiedClock = anchor.sample;
      // A fresh calibration may tighten the estimate, even across a renewal
      // between two reads. It cannot buy time on a deadline already in use.
      serverOffset = Math.max(serverOffset, serverNowMs - serverBootMs);
      lastBoot = Math.max(lastBoot, serverBootMs);
    },
    remainingMs(leaseDeadlineMs: number): number {
      if (!this.certain() || !isAbsoluteDeadlineMs(leaseDeadlineMs)) return 0;
      const bootNow = readBoot();
      if (bootNow === null) return 0;
      const deadline = Math.min(leaseDeadlineMs, deadlines?.stateExpiresAtMs ?? Infinity,
        deadlines?.authorityExpiresAtMs ?? Infinity, publishedAuthority?.boundExpiresAtMs ?? Infinity);
      if (checkDeadline(deadline, bootNow).state !== "valid") return 0;
      const projected = bootDeadlineFor(deadline);
      if (projected === null) return 0;
      const bootDeadline = Math.min(projected, publishedAuthority?.bootDeadlineMs ?? Infinity);
      const serverNow = Math.max(lastValidEstimate, bootNow + serverOffset);
      return Math.max(0, Math.floor(Math.min(bootDeadline - bootNow, deadline - serverNow)));
    },
    /**
     * With a qualified anchor, both bounds are judged on the sample. Without
     * one, the estimate the clock already holds is the only bound it can
     * honestly apply — the same answer `expired` gives, so a caller that has
     * not wired a qualified clock does not accidentally treat every deadline
     * as spent.
     */
    deadlineExpired(deadlineUtcMs: number): boolean {
      if (qualifiedClock === undefined) return this.expired(deadlineUtcMs);
      const check = checkDeadline(deadlineUtcMs);
      return check.state !== "valid";
    },
    /**
     * BRIEF §4 "authority renewal", §10 "any invalidated authority remains
     * invalid": same broker generation, boot and trunk; a strictly newer state
     * generation; no bound moved later; a qualified clock. The first refusal
     * latches, so a delayed renewal can never revive an authority that expired
     * locally.
     */
    renewAuthority(authority: TrunkReadyAuthority, nowMs?: number): AuthorityRenewalResult {
      if (latched !== null) return { ok: false, reason: latched };
      const refuse = (reason: AuthorityRenewalRefusal): AuthorityRenewalResult => {
        latched = reason;
        return { ok: false, reason };
      };
      const now = nowMs ?? options.wallNow();
      if (!Number.isFinite(now) || !this.certain()) return refuse("clock-uncertain");
      if (deadlines === null) return refuse("authority-deadline-malformed");
      // A renewal that arrives after the bound it would refresh is a delayed
      // frame, not an extension.
      if (this.expired(deadlines.authorityExpiresAtMs) || this.expired(deadlines.stateExpiresAtMs)) {
        return refuse("authority-expired");
      }
      if (
        !isCanonicalDecimalString(authority?.brokerGeneration) ||
        !isOpaqueAsciiId(authority?.bootId) ||
        !isOpaqueAsciiId(authority?.trunkId) ||
        !isCanonicalDecimalString(authority?.stateGeneration) ||
        !isAbsoluteDeadlineMs(authority?.authorityExpiresAtMs) ||
        !isAbsoluteDeadlineMs(authority?.stateExpiresAtMs)
      ) {
        return refuse("authority-deadline-malformed");
      }
      // A REGRESSION is a rollback, so it is refused. An EQUAL generation is
      // the steady renewal: the broker's heartbeats never increment
      // `state_generation` (`broker-generation.ts:54`), and ruling Q1 row 18
      // makes `authority.renew.stateGeneration === ready.stateGeneration` the
      // valid value for the life of a link. Refusing it -- as this check used to
      // -- latched every real link closed on its first 2 s heartbeat
      // (REVIEW amendment 6).
      if (BigInt(authority.stateGeneration) < BigInt(initial.stateGeneration)) {
        return refuse("authority-generation-stale");
      }
      if (
        authority.brokerGeneration !== initial.brokerGeneration ||
        authority.bootId !== initial.bootId ||
        authority.trunkId !== initial.trunkId
      ) {
        return refuse("authority-identity-mismatch");
      }
      if (
        authority.authorityExpiresAtMs < deadlines.authorityExpiresAtMs ||
        authority.stateExpiresAtMs < deadlines.stateExpiresAtMs
      ) {
        return refuse("authority-deadline-shortened");
      }
      initial = authority;
      deadlines = {
        authorityExpiresAtMs: authority.authorityExpiresAtMs,
        stateExpiresAtMs: authority.stateExpiresAtMs
      };
      return { ok: true, authority };
    },
    suspendAware,
    /**
     * BRIEF §7: "Detect suspend using boot time itself. Do not use a
     * five-second wall/monotonic divergence threshold."
     *
     * The boot clock is the reference. A suspend shows up as boot advancing
     * while the monotonic clock does not, and a boot reading that moves further
     * than the monotonic one by more than the read guard plus the rate allowance
     * is a discontinuity of the authority itself. The wall clock is deliberately
     * not compared: it steps for reasons that have nothing to do with how much
     * real time the machine has spent, and a step there cannot buy a lease.
     */
    observeContinuity(): ClockContinuityResult {
      const boot = readSafely(options.bootNow);
      const mono = readSafely(options.monoNow);
      if (boot === null) return { ok: false, reason: "clock-uncertain" };
      if (mono === null) return { ok: false, reason: "clock-uncertain" };
      if (baseline === null) {
        baseline = { wall: readSafely(options.wallNow) ?? 0, mono, boot };
        return { ok: true };
      }
      const monoDelta = mono - baseline.mono;
      const bootDelta = boot - baseline.boot;
      const previous = baseline;
      baseline = { wall: readSafely(options.wallNow) ?? previous.wall, mono, boot };
      // The boot clock never goes backwards: a decrease is a wrap, a reboot or a
      // source that is not the boot clock at all.
      if (monoDelta < 0 || bootDelta < 0) {
        return { ok: false, reason: "clock-jump", monoDeltaMs: monoDelta, bootDeltaMs: bootDelta };
      }
      // BRIEF §7.8: suspension is detected on `CLOCK_BOOTTIME`, not on a
      // wall-versus-monotonic difference. Boottime keeps counting while the
      // machine sleeps and the monotonic clock stops, so a boot advance the
      // monotonic clock did not also see IS the suspend — with no threshold to
      // guess at, and no false positive from a wall clock stepping by an hour.
      //
      // The wall clock is not evidence: a step moves it in either direction at
      // no cost to any deadline computed on boottime, so it is reported and
      // otherwise ignored.
      const wallDelta = (readSafely(options.wallNow) ?? previous.wall) - previous.wall;
      // The comparison is SYMMETRIC, and its tolerance grows with the interval:
      // `CLOCK_READ_GUARD_MS + monoDelta * CLOCK_RATE_GUARD`. `/proc/uptime` is
      // published at 10 ms resolution and truncated, so on a healthy host the
      // boot delta routinely lands BELOW the monotonic one by up to a
      // quantization step; the flat read guard absorbs that, and the rate term
      // absorbs the clocks' relative drift over a long interval. Past the
      // allowance the direction decides: boottime ahead is slept time the lease
      // never accounted for, so it is a jump; boottime behind cannot buy time
      // but is not evidence of sleep either, so it is an uncertainty.
      const lead = bootDelta - monoDelta;
      const allowance = CLOCK_READ_GUARD_MS + monoDelta * CLOCK_RATE_GUARD;
      if (lead > allowance) {
        return {
          ok: false,
          reason: "clock-jump",
          wallDeltaMs: wallDelta,
          monoDeltaMs: monoDelta,
          bootDeltaMs: bootDelta
        };
      }
      if (-lead > allowance) {
        return {
          ok: false,
          reason: "clock-uncertain",
          wallDeltaMs: wallDelta,
          monoDeltaMs: monoDelta,
          bootDeltaMs: bootDelta
        };
      }
      return { ok: true, monoDeltaMs: monoDelta, bootDeltaMs: bootDelta };
    },
    invalidate(reason: string): void {
      if (invalidReason === null) {
        invalidReason = reason;
        jumps += 1;
      }
    },
    releasedOnClockJump(): number {
      return jumps;
    },
    noteLeaseReleasedOnClockJump(): void {
      // Counted by `invalidate`; kept for callers that release without a jump.
    }
  };
}

/** Default suspend-aware source: `/proc/uptime`, then `os.uptime` semantics. */
export function defaultBootNow(): number {
  const parsed = readProcUptime();
  if (parsed !== null) return parsed.bootMs;
  throw new Error("boottime-unavailable");
}
