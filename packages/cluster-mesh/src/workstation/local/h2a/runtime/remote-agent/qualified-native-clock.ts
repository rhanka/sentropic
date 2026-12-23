/**
 * H2A-RA r4 (BRIEF §7 "Suspend-aware clock and deadlines"): the adapter that
 * turns the operating system's own readings into a `QualifiedClockSample`.
 *
 * Two readings make the sample, plus the uncertainty the time daemon reports
 * about itself:
 *
 * - `CLOCK_BOOTTIME`, via `/proc/uptime`. This is the clock the workstation
 *   reasons on, because it keeps counting while the machine sleeps: a budget
 *   derived from it is SPENT by a suspend, never preserved through one.
 * - the wall clock, which is only ever an upper bound on the broker's clock.
 * - the wall clock's OWN uncertainty, which this adapter does not invent. The
 *   production source is LIVE `chronyc -n tracking`, which an ordinary user can
 *   run; the privileged `/var/lib/chrony/tracking` file the previous adapter
 *   read is not evidence every host can obtain, and where it IS readable it
 *   states an offset rather than the bound the contract needs.
 *
 * The bound is the true worst case of a synchronized clock:
 *
 *     max(1, ceil((|System time| + Root dispersion + Root delay / 2) * 1000))
 *
 * `max(1, …)` is the contract floor, not a refusal: a sub-millisecond bound is
 * strictly better than 1 ms. A source that cannot state its sync state, its
 * stratum, or a reference reading inside the last hour has no qualified sample,
 * and an unqualified clock authorizes nothing (BRIEF §8).
 *
 * The command is asynchronous and bounded by `CHRONY_TRACKING_TIMEOUT_MS`; it
 * is never run on the PTY-write path. A settled QUALIFIED result may be reused
 * for `CLOCK_SAMPLE_MAX_CACHE_MS`, because the broker renews every 2 s and a
 * 5 s cache still describes the same window. A refusal is never cached: the
 * next renewal must be free to see the clock recover.
 */

import { spawn } from "node:child_process";

import { readProcUptime } from "./lease-deadline.js";
import { readQualifiedClockSample, type QualifiedClockRefusal, type QualifiedClockSampleResult } from "./qualified-clock.js";

/** The unprivileged command whose output is the ONLY production evidence. */
export const CHRONY_TRACKING_COMMAND = ["chronyc", "-n", "tracking"] as const;
/** How long `chronyc` may take before the clock counts as unqualified. */
export const CHRONY_TRACKING_TIMEOUT_MS = 500 as const;
/** How old the daemon's own reference reading may be and stay evidence. */
export const CHRONY_TRACKING_MAX_REF_AGE_MS = 3_600_000 as const;
/** How long a settled qualified sample may serve later renewals. */
export const CLOCK_SAMPLE_MAX_CACHE_MS = 5_000 as const;
/** Never read more than this much of the report: it is a few hundred bytes. */
const TRACKING_READ_LIMIT = 8_192;

/** One read of the UTC error bound, or why there is none. */
export type ChronyBoundRead =
  | { readonly ok: true; readonly utcErrorBoundMs: number }
  | { readonly ok: false; readonly reason: QualifiedClockRefusal };

/**
 * One qualification read. `sample()` never throws and never rejects: every
 * outcome is a reportable refusal a caller can log and act on.
 */
export interface QualifiedClockSampler {
  /**
   * Take a reading. Concurrent callers share ONE read: the ruling requires
   * samples to be serialized, and two renewals that arrive together must not
   * spawn two commands whose answers could then be published out of order.
   *
   * `fresh` bypasses a settled cache. A NEW `ready` establishes a new authority,
   * so it must never be qualified by a bound read for the previous one.
   */
  sample(options?: { readonly fresh?: boolean }): Promise<QualifiedClockSampleResult>;
}

export interface QualifiedNativeClockOptions {
  /** `CLOCK_BOOTTIME`, injected so a test can move it. */
  readonly bootTimeMs?: () => number;
  /** The wall clock reading taken at the same instant. */
  readonly utcMs?: () => number;
  /**
   * The uncertainty the source claims about itself. Production leaves this
   * unset so it is read from the time daemon; supplying it here is a test seam,
   * and the value still has to pass the qualification limit to be used.
   */
  readonly utcErrorBoundMs?: () => number;
}

export interface ChronyClockSamplerOptions extends QualifiedNativeClockOptions {
  /**
   * The text `chronyc -n tracking` prints. This is the test seam: no test in
   * this repository runs the real command.
   */
  readonly readTracking?: () => Promise<string | null>;
  readonly timeoutMs?: number;
  readonly cacheMs?: number;
}

function hasLineSeparator(line: string): boolean {
  return line.includes(":");
}

/** The `Name : value` pairs of one report, keyed by the field name. */
function trackingFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of text.split(/\r?\n/u)) {
    if (!hasLineSeparator(line)) continue;
    const at = line.indexOf(":");
    const name = line.slice(0, at).trim();
    if (name.length === 0) continue;
    fields.set(name, line.slice(at + 1).trim());
  }
  return fields;
}

/**
 * Whole microseconds a `N seconds` field states, or `null` when it states no
 * duration at all. Integer microseconds are not fussiness: `0.004 + 0.003`
 * seconds is `0.013000000000000001` ms as a float, and `Math.ceil` would
 * report that exact-boundary sum as 14 ms. Sub-microsecond digits round
 * UPWARDS, so the bound may overstate and never understate.
 */
function microsOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?\s+seconds/u.exec(value);
  if (match === null) return null;
  const whole = Number(match[2] ?? "");
  if (!Number.isSafeInteger(whole)) return null;
  const fraction = match[3] ?? "";
  const micros = whole * 1_000_000 + Number((fraction + "000000").slice(0, 6)) + (/[1-9]/u.test(fraction.slice(6)) ? 1 : 0);
  return match[1] === "-" ? -micros : micros;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/**
 * `Ref time (UTC)  : Wed Dec 16 18:29:42 2026`. chronyc prints UTC and names no
 * zone, so the fields are read positionally and assembled with `Date.UTC`:
 * letting `Date.parse` guess would silently read the stamp in local time.
 */
function refTimeOf(value: string | undefined): number | null {
  if (value === undefined) return null;
  const match = /^(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/u.exec(value);
  if (match === null) return null;
  const month = MONTHS.indexOf((match[1] ?? "") as (typeof MONTHS)[number]);
  if (month < 0) return null;
  const day = Number(match[2]);
  const hour = Number(match[3]);
  const minute = Number(match[4]);
  const second = Number(match[5]);
  const year = Number(match[6]);
  if (![day, hour, minute, second, year].every((part) => Number.isInteger(part))) return null;
  return Date.UTC(year, month, day, hour, minute, second);
}

/**
 * The UTC error bound one `chronyc -n tracking` report states, or the reason it
 * states none. Every refusal is one of the reportable clock reasons; none is a
 * grant, and none is a constant this build chose.
 */
export function readChronyUtcErrorBoundMs(text: string, nowMs: number): ChronyBoundRead {
  const fields = trackingFields(text);
  // A clock whose leap state is not `Normal` is not synchronized, whatever its
  // stratum says: `Not synchronised` is the daemon's own admission.
  if (fields.get("Leap status") !== "Normal") return { ok: false, reason: "clock-unqualified" };
  const stratumText = fields.get("Stratum");
  if (stratumText === undefined || !/^\d{1,2}$/u.test(stratumText)) return { ok: false, reason: "clock-unqualified" };
  const stratum = Number(stratumText);
  // 0 is an unsynchronized reference; 16 and above is a server that is itself
  // unsynchronized. Only a real stratum is evidence.
  if (stratum < 1 || stratum > 15) return { ok: false, reason: "clock-unqualified" };
  const offset = microsOf(fields.get("System time"));
  const dispersion = microsOf(fields.get("Root dispersion"));
  const delay = microsOf(fields.get("Root delay"));
  if (offset === null || dispersion === null || delay === null) return { ok: false, reason: "clock-invalid" };
  if (dispersion < 0 || delay < 0) return { ok: false, reason: "clock-invalid" };
  const refTimeMs = refTimeOf(fields.get("Ref time (UTC)"));
  if (refTimeMs === null || !Number.isFinite(nowMs)) return { ok: false, reason: "clock-unqualified" };
  // A reference reading AHEAD of this host's own UTC reading is an impossible
  // report, not a good one: one of the two clocks is wrong and the report
  // cannot say which. The second of slack is chrony's own print granularity
  // (`Ref time` is truncated to whole seconds), nothing more.
  if (refTimeMs > nowMs + 1_000) return { ok: false, reason: "clock-invalid" };
  // Standard chrony polls at up to 1 024 s, so an hour tolerates missed polls
  // and still refuses a clock that has been offline for longer.
  if (nowMs - refTimeMs > CHRONY_TRACKING_MAX_REF_AGE_MS) return { ok: false, reason: "clock-unqualified" };
  // A negative offset is a magnitude, and half a root delay is rounded up: both
  // are uncertainty, never credit.
  const spreadMicros = Math.abs(offset) + dispersion + Math.ceil(delay / 2);
  if (!Number.isSafeInteger(spreadMicros)) return { ok: false, reason: "clock-invalid" };
  return { ok: true, utcErrorBoundMs: Math.max(1, Math.ceil(spreadMicros / 1_000)) };
}

/**
 * Run the unprivileged command and read its report. `null` covers "no such
 * command", a non-zero exit, and a read that outlived its bound: absence of
 * evidence is not evidence of accuracy.
 */
function runChronyTracking(timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(CHRONY_TRACKING_COMMAND[0], CHRONY_TRACKING_COMMAND.slice(1), {
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process is already gone; the answer is the same.
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    const chunks: Buffer[] = [];
    let bytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= TRACKING_READ_LIMIT) chunks.push(chunk);
    });
    child.on("error", () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : null);
    });
  });
}

/** Bounds a read: a source that does not answer in time is no evidence. */
function withTimeout<T>(value: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const finish = (answer: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    // NOT `unref`ed: this timer is the only thing that will answer when the
    // source never does, so it has to hold the loop open until it fires.
    const timer = setTimeout(() => finish(fallback), timeoutMs);
    value.then(finish, () => finish(fallback));
  });
}

function defaultBootTimeMs(): number {
  const parsed = readProcUptime();
  if (parsed === null) throw new Error("boottime-unavailable");
  return parsed.bootMs;
}

/**
 * Read one qualification, no cache. Both halves of the sample are read at the
 * same instant, AFTER the report arrives, so a slow command cannot date the
 * boot reading.
 */
async function readQualification(
  options: ChronyClockSamplerOptions,
  readTracking: () => Promise<string | null>,
  utcMs: () => number
): Promise<QualifiedClockSampleResult> {
  const bound = options.utcErrorBoundMs;
  if (bound !== undefined) {
    // An injected bound is still a reading, not an assumption: it goes through
    // the same qualification as one the daemon reported.
    return readQualifiedClockSample({ bootTimeMs: options.bootTimeMs ?? defaultBootTimeMs, utcMs, utcErrorBoundMs: bound });
  }
  const timeoutMs = options.timeoutMs ?? CHRONY_TRACKING_TIMEOUT_MS;
  const text = await withTimeout(readTracking(), timeoutMs, null);
  if (text === null) return { ok: false, reason: "clock-unqualified" };
  const report = readChronyUtcErrorBoundMs(text, utcMs());
  if (!report.ok) return report;
  return readQualifiedClockSample({
    bootTimeMs: options.bootTimeMs ?? defaultBootTimeMs,
    utcMs,
    utcErrorBoundMs: () => report.utcErrorBoundMs
  });
}

/**
 * The sampler `up` uses at `ready` and on every `authority.renew`.
 *
 * One read is in flight at a time — a second caller receives that same promise,
 * so samples are serialized and cannot be published out of order. A settled
 * qualified result serves later calls for at most `cacheMs`; a refusal is
 * dropped immediately, so a clock that failed or timed out can never be
 * qualified by a bound that was read before it did.
 */
export function createChronyClockSampler(options: ChronyClockSamplerOptions = {}): QualifiedClockSampler {
  const utcMs = options.utcMs ?? (() => Date.now());
  const readTracking =
    options.readTracking ?? (() => runChronyTracking(options.timeoutMs ?? CHRONY_TRACKING_TIMEOUT_MS));
  const cacheMs = options.cacheMs ?? CLOCK_SAMPLE_MAX_CACHE_MS;
  let cached: { readonly at: number; readonly value: Promise<QualifiedClockSampleResult> } | null = null;
  let inFlight: Promise<QualifiedClockSampleResult> | null = null;
  return {
    sample(sampleOptions = {}): Promise<QualifiedClockSampleResult> {
      if (inFlight !== null) return inFlight;
      const at = utcMs();
      if (sampleOptions.fresh !== true && cached !== null && at >= cached.at && at - cached.at <= cacheMs) return cached.value;
      const value = readQualification(options, readTracking, utcMs);
      inFlight = value;
      cached = { at, value };
      const settle = (result: QualifiedClockSampleResult): void => {
        if (inFlight === value) inFlight = null;
        if (!result.ok && cached?.value === value) cached = null;
      };
      void value.then(settle, () => settle({ ok: false, reason: "clock-invalid" }));
      return value;
    }
  };
}

/** The three sources a qualified sample is read from, as the sampler expects. */
export function qualifiedNativeClockSources(options: QualifiedNativeClockOptions = {}): {
  readonly bootTimeMs: () => number;
  readonly utcMs: () => number;
  readonly utcErrorBoundMs?: () => number;
} {
  return {
    bootTimeMs: options.bootTimeMs ?? defaultBootTimeMs,
    utcMs: options.utcMs ?? (() => Date.now()),
    // Deliberately absent unless injected: `readQualifiedClockSample` refuses
    // the sample when it is missing, so an unqualified host fails closed.
    ...(options.utcErrorBoundMs !== undefined ? { utcErrorBoundMs: options.utcErrorBoundMs } : {})
  };
}

/**
 * Read one qualified sample from the injected sources. Production goes through
 * `createChronyClockSampler`; this is the synchronous seam a caller that holds
 * its own readings uses.
 */
export function readQualifiedNativeClock(
  options: QualifiedNativeClockOptions = {}
): QualifiedClockSampleResult {
  return readQualifiedClockSample(qualifiedNativeClockSources(options));
}
