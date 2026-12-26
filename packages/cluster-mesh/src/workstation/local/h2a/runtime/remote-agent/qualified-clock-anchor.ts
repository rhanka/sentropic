/**
 * H2A-RA r4 (BRIEF §7 "For each received absolute deadline `D` … The native
 * host requires both its qualified UTC upper bound and boot-time sample to
 * remain before their respective deadline bounds"; REVUE Q4): the durable
 * ANCHOR, one atomic record pairing the sample with the deadline it was taken
 * for.
 *
 * The record says five things at once, and they are only useful together:
 *
 * - the `sample` (boot reading, UTC reading, and the UTC reading's own error
 *   bound),
 * - `boundExpiresAtMs`, the authority deadline that sample was matched to,
 * - `bootDeadlineMs`, the last boot reading that is provably before that
 *   deadline on that sample — computed once, at publication time, because
 *   recomputing it later from a newer sample is exactly the extension the
 *   ruling forbids,
 * - the broker identity (`brokerGeneration`, `bootId`, `trunkId`) the record
 *   belongs to.
 *
 * Writing them as ONE file, through one rename, is what makes a crash between
 * the two halves of a publication impossible to observe: the boundary compares
 * the anchor against the runner-authority record and refuses on any identity or
 * deadline mismatch, so a half-written state fails closed instead of pairing a
 * sample with a deadline that was never matched to it.
 *
 * Two consequences shape the rest of this file:
 *
 * 1. It has to be shared for this boot. The process enforcing the
 *    deadline is the native host, which did not hold the handshake; it reads
 *    the anchor rather than sampling its own clock, because its own clock says
 *    nothing about when the deadline was matched to a UTC reading.
 * 2. It must not move. `publishQualifiedClockAnchor` refuses to overwrite an
 *    anchor unless the caller explicitly says this is a NEW authority and a
 *    strictly advancing deadline, because silently re-anchoring is exactly how
 *    a later sample buys a later bound out of the same stale deadline.
 *
 * An anchor that cannot be read, that claims an uncertainty beyond the
 * qualification limit, or that names no deadline is not repaired and not
 * clamped: it is `invalid`, and an invalid anchor authorizes nothing.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { bootRecordPath, clearBootRecord } from "../../../../link/boot-record.js";

import { isCanonicalDecimalString } from "./authority-ids.js";
import { MAX_UTC_ERROR_MS, type QualifiedClockSample } from "./qualified-clock.js";

export const REMOTE_QUALIFIED_CLOCK_FILENAME = "qualified-clock.json" as const;
/** The record this build writes and the only shape it accepts. */
export const QUALIFIED_CLOCK_ANCHOR_VERSION = 2 as const;

export interface QualifiedClockAnchorOptions {
  readonly root: string;
}

/** The broker identity an anchor is only valid under (BRIEF §8). */
export interface QualifiedClockAnchorIdentity {
  readonly brokerGeneration: string;
  readonly bootId: string;
  readonly trunkId: string;
}

export interface QualifiedClockAnchor {
  readonly sample: QualifiedClockSample;
  /** The authority deadline this sample was matched to. */
  readonly boundExpiresAtMs: number;
  /** The last boot reading provably before `boundExpiresAtMs` on this sample. */
  readonly bootDeadlineMs: number;
  readonly brokerGeneration: string;
  readonly bootId: string;
  readonly trunkId: string;
}

export interface PublishQualifiedClockAnchorOptions extends QualifiedClockAnchorOptions {
  readonly anchor: QualifiedClockAnchor;
  /**
   * Replace an existing anchor. Only a FRESH authority, or a strictly advancing
   * deadline, does this: re-anchoring under a live deadline would move that
   * deadline's bound later.
   */
  readonly replace?: boolean;
}

export type PublishQualifiedClockAnchorResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "anchor-invalid" | "anchor-already-published" | "anchor-unavailable";
    };

export type PublishedQualifiedClockRead =
  | { readonly state: "valid"; readonly anchor: QualifiedClockAnchor }
  | { readonly state: "absent" }
  | { readonly state: "invalid"; readonly reason: "anchor-invalid" | "anchor-unavailable" };

export function resolveQualifiedClockPath(root: string, access: "read" | "write" = "read"): string {
  return bootRecordPath(join(root, "remote-control", REMOTE_QUALIFIED_CLOCK_FILENAME), access);
}

function isSample(value: unknown): value is QualifiedClockSample {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  if (keys.length !== 3) return false;
  if (keys[0] !== "bootTimeMs" || keys[1] !== "utcErrorBoundMs" || keys[2] !== "utcMs") return false;
  const boot = rec["bootTimeMs"];
  const utc = rec["utcMs"];
  const bound = rec["utcErrorBoundMs"];
  if (typeof boot !== "number" || !Number.isFinite(boot) || boot < 0) return false;
  if (typeof utc !== "number" || !Number.isSafeInteger(utc) || utc <= 0) return false;
  if (typeof bound !== "number" || !Number.isFinite(bound) || bound < 0) return false;
  // The qualification limit is enforced on the way IN and on the way OUT: a
  // file another writer produced cannot raise it either.
  if (bound > MAX_UTC_ERROR_MS) return false;
  return true;
}

function isDeadline(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isOpaqueAsciiId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function isIdentity(value: Partial<Record<keyof QualifiedClockAnchorIdentity, unknown>>): value is QualifiedClockAnchorIdentity {
  return isCanonicalDecimalString(value.brokerGeneration) && isOpaqueAsciiId(value.bootId) && isOpaqueAsciiId(value.trunkId);
}

/** The exact key set this build writes: an extra field is another shape. */
const ANCHOR_KEYS = [
  "version",
  "sample",
  "boundExpiresAtMs",
  "bootDeadlineMs",
  "brokerGeneration",
  "bootId",
  "trunkId"
] as const;

function writeAnchor(path: string, anchor: QualifiedClockAnchor): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // mode already requested on creation
  }
  const staging = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const record = {
    version: QUALIFIED_CLOCK_ANCHOR_VERSION,
    sample: {
      bootTimeMs: anchor.sample.bootTimeMs,
      utcMs: anchor.sample.utcMs,
      utcErrorBoundMs: anchor.sample.utcErrorBoundMs
    },
    boundExpiresAtMs: anchor.boundExpiresAtMs,
    bootDeadlineMs: anchor.bootDeadlineMs,
    brokerGeneration: anchor.brokerGeneration,
    bootId: anchor.bootId,
    trunkId: anchor.trunkId
  };
  try {
    writeFileSync(staging, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    // ONE rename publishes every field at once: a reader sees the whole pair or
    // nothing, never a sample with a deadline it was not taken for.
    renameSync(staging, path);
  } catch (err) {
    try {
      rmSync(staging, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Record the anchor for the authority being established or advanced. A sample
 * that does not carry a usable, in-limit uncertainty, or an anchor that names no
 * deadline, is refused before anything is written: there is no point storing an
 * anchor no checker may use.
 */
export function publishQualifiedClockAnchor(
  options: PublishQualifiedClockAnchorOptions
): PublishQualifiedClockAnchorResult {
  const anchor = options.anchor;
  if (!anchor || !isSample(anchor.sample)) return { ok: false, reason: "anchor-invalid" };
  if (!isDeadline(anchor.boundExpiresAtMs) || !isDeadline(anchor.bootDeadlineMs)) {
    return { ok: false, reason: "anchor-invalid" };
  }
  if (!isIdentity(anchor)) return { ok: false, reason: "anchor-invalid" };
  if (options.replace !== true && existsSync(resolveQualifiedClockPath(options.root))) {
    return { ok: false, reason: "anchor-already-published" };
  }
  try {
    writeAnchor(resolveQualifiedClockPath(options.root, "write"), anchor);
    return { ok: true };
  } catch {
    return { ok: false, reason: "anchor-unavailable" };
  }
}

/**
 * Read the anchor. A missing file is `absent` — which a caller must treat as
 * "no qualified clock", never as an accurate one. A file that does not parse,
 * carries an unexpected field (including the retired version 1 shape, which
 * pairs a sample with no deadline), or states an out-of-limit uncertainty is
 * `invalid`.
 */
export function readPublishedQualifiedClock(
  options: QualifiedClockAnchorOptions
): PublishedQualifiedClockRead {
  const path = resolveQualifiedClockPath(options.root);
  if (!existsSync(path)) return { state: "absent" };
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { state: "invalid", reason: "anchor-unavailable" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  const rec = parsed as Record<string, unknown>;
  if (rec["version"] !== QUALIFIED_CLOCK_ANCHOR_VERSION) return { state: "invalid", reason: "anchor-invalid" };
  // An unknown field is a shape this build cannot reason about: refuse rather
  // than ignore something another writer added.
  if (Object.keys(rec).some((key) => !ANCHOR_KEYS.includes(key as (typeof ANCHOR_KEYS)[number]))) {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  const sample = rec["sample"];
  if (!isSample(sample)) return { state: "invalid", reason: "anchor-invalid" };
  const boundExpiresAtMs = rec["boundExpiresAtMs"];
  const bootDeadlineMs = rec["bootDeadlineMs"];
  if (!isDeadline(boundExpiresAtMs) || !isDeadline(bootDeadlineMs)) {
    return { state: "invalid", reason: "anchor-invalid" };
  }
  if (!isIdentity(rec)) return { state: "invalid", reason: "anchor-invalid" };
  const anchor: QualifiedClockAnchor = {
    sample,
    boundExpiresAtMs,
    bootDeadlineMs,
    brokerGeneration: rec.brokerGeneration,
    bootId: rec.bootId,
    trunkId: rec.trunkId
  };
  return { state: "valid", anchor };
}

/** Drop the anchor: `down`, a kill, or a fence of the whole authority. */
export function clearQualifiedClockAnchor(options: QualifiedClockAnchorOptions): boolean {
  return clearBootRecord(join(options.root, "remote-control", REMOTE_QUALIFIED_CLOCK_FILENAME));
}
