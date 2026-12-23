/**
 * H2A-RA r4 (BRIEF §4 "Required `ready` fields", "Authority renewal", §7
 * deadlines; RED tests RA-R4-09, RA-R4-10, RA-R4-11): the independent
 * generation authority and its absolute deadline.
 *
 * Three deadlines now bound a remote effect, and the EARLIEST one wins:
 *
 *   - the controller lease (`leaseExpiresAtMs`, RA-3b),
 *   - the broker-generation authority (`authorityExpiresAtMs`, here),
 *   - the v1 hard deadline (`hardExpiresAt`, here).
 *
 * They are independent on purpose. A lease is per controller and short; the
 * generation authority belongs to the whole link; the hard deadline belongs to
 * the session. Renewing one never extends another, and no later clock sample
 * can push a deadline out — `deadlineFloor()` only ever tightens.
 *
 * A handshake that arrives late (the brief asks for up to three seconds of
 * delay) must not buy time: the absolute deadline is stamped in SERVER time at
 * the broker, so a workstation that receives it three seconds late is simply
 * three seconds closer to it, never three seconds further.
 */

import { isAbsoluteDeadlineMs, isCanonicalDecimalString, isOpaqueAsciiId } from "./authority-ids.js";

export interface GenerationAuthority {
  readonly brokerGeneration: string;
  readonly bootId: string;
  readonly stateGeneration: string;
  readonly trunkId: string;
  readonly authorityExpiresAtMs: number;
}

/** The hard deadline `ready` must also carry (BRIEF §4: retained). */
export interface HardDeadline {
  readonly hardExpiresAtMs: number;
}

export type GenerationAuthorityRefusal =
  | "generation-field-missing"
  | "generation-field-malformed"
  | "authority-already-expired"
  | "hard-deadline-missing"
  | "hard-deadline-malformed"
  | "hard-deadline-passed"
  | "generation-mismatch";

export type GenerationAuthorityParse =
  | { readonly ok: true; readonly authority: GenerationAuthority; readonly hardExpiresAtMs: number }
  | { readonly ok: false; readonly reason: GenerationAuthorityRefusal; readonly field?: string };

/** Canonical R2 ISO 8601 UTC string, never epoch-ms. */
export function parseHardExpiresAtMs(value: unknown): number | null {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  return null;
}

/**
 * Read the generation authority out of an untrusted `ready` record.
 *
 * Missing, malformed or already-expired fields are a REFUSAL, never a fallback
 * into a permissive mode: a build that accepted a `ready` without a deadline
 * would serve effects it can never prove were authorized.
 *
 * `serverNowMs` is the conservative server-time estimate the caller derived
 * from `ready.serverTime` (never the workstation wall clock). An authority that
 * has already passed is refused here, before any trunk is considered live.
 */
export function parseReadyGenerationAuthority(
  ready: unknown,
  serverNowMs: number
): GenerationAuthorityParse {
  if (!ready || typeof ready !== "object" || Array.isArray(ready)) {
    return { ok: false, reason: "generation-field-malformed", field: "ready" };
  }
  const rec = ready as Record<string, unknown>;
  for (const field of ["brokerGeneration", "stateGeneration"] as const) {
    if (!(field in rec)) return { ok: false, reason: "generation-field-missing", field };
    if (!isCanonicalDecimalString(rec[field])) {
      return { ok: false, reason: "generation-field-malformed", field };
    }
  }
  for (const field of ["bootId", "trunkId"] as const) {
    if (!(field in rec)) return { ok: false, reason: "generation-field-missing", field };
    if (!isOpaqueAsciiId(rec[field])) {
      return { ok: false, reason: "generation-field-malformed", field };
    }
  }
  if (!("authorityExpiresAtMs" in rec)) {
    return { ok: false, reason: "generation-field-missing", field: "authorityExpiresAtMs" };
  }
  if (!isAbsoluteDeadlineMs(rec["authorityExpiresAtMs"])) {
    return { ok: false, reason: "generation-field-malformed", field: "authorityExpiresAtMs" };
  }
  if (!("hardExpiresAt" in rec)) {
    return { ok: false, reason: "hard-deadline-missing", field: "hardExpiresAt" };
  }
  const hardRaw = parseHardExpiresAtMs(rec["hardExpiresAt"]);
  if (hardRaw === null) {
    return { ok: false, reason: "hard-deadline-malformed", field: "hardExpiresAt" };
  }
  const authority: GenerationAuthority = {
    brokerGeneration: rec["brokerGeneration"] as string,
    bootId: rec["bootId"] as string,
    stateGeneration: rec["stateGeneration"] as string,
    trunkId: rec["trunkId"] as string,
    authorityExpiresAtMs: rec["authorityExpiresAtMs"]
  };
  if (!Number.isFinite(serverNowMs) || serverNowMs >= authority.authorityExpiresAtMs) {
    return { ok: false, reason: "authority-already-expired", field: "authorityExpiresAtMs" };
  }
  if (serverNowMs >= hardRaw) {
    return { ok: false, reason: "hard-deadline-passed", field: "hardExpiresAt" };
  }
  return { ok: true, authority, hardExpiresAtMs: hardRaw };
}

/**
 * A monotone floor over every deadline the workstation has ever been told.
 *
 * `current()` is the earliest live deadline; `observe()` may only lower it.
 * That is what makes "a later clock sample cannot extend an existing deadline"
 * true by construction rather than by remembering to check.
 */
export interface DeadlineFloor {
  current(): number;
  observe(deadlineMs: number): number;
  /** Everything the floor currently holds, earliest first. */
  all(): readonly number[];
}

export function createDeadlineFloor(initialMs: number = Number.POSITIVE_INFINITY): DeadlineFloor {
  let lowest = initialMs;
  const seen = new Set<number>();
  return {
    current: () => lowest,
    observe(deadlineMs: number): number {
      if (isAbsoluteDeadlineMs(deadlineMs)) {
        seen.add(deadlineMs);
        if (deadlineMs < lowest) lowest = deadlineMs;
      }
      return lowest;
    },
    all: () => [...seen].sort((a, b) => a - b)
  };
}

export type RenewalCheck =
  | { readonly ok: true; readonly authority: GenerationAuthority }
  | { readonly ok: false; readonly reason: GenerationAuthorityRefusal };

/**
 * Validate an `authority.renew` against the authority it claims to renew
 * (BRIEF §4 "Authority renewal").
 *
 * Only the exact live identity may renew: a mismatched generation, boot or
 * trunk is refused, and so is a renewal that arrives after the deadline it was
 * meant to extend — the receipt of a refusal must not become a grant. The
 * renewed deadline may not move backwards either, which would silently shorten
 * an authority the broker still believes in.
 */
export function checkAuthorityRenewal(
  current: GenerationAuthority,
  renewal: unknown,
  serverNowMs: number,
  hardExpiresAtMs: number
): RenewalCheck {
  return validateRenewal(current, renewal, serverNowMs, hardExpiresAtMs, "live");
}

/** Validate an ordered backlog while fenced. Even a well-formed entry
 * grants nothing until its own deadline and clock are checked at wake. */
export function stageWakeRenewal(
  current: GenerationAuthority, renewal: unknown, serverNowMs: number, hardExpiresAtMs: number
): RenewalCheck {
  return validateRenewal(current, renewal, serverNowMs, hardExpiresAtMs, "fenced");
}

function validateRenewal(
  current: GenerationAuthority, renewal: unknown, serverNowMs: number, hardExpiresAtMs: number,
  mode: "live" | "fenced"
): RenewalCheck {
  if (!isAbsoluteDeadlineMs(hardExpiresAtMs)) {
    return { ok: false, reason: "hard-deadline-malformed" };
  }
  if (!renewal || typeof renewal !== "object" || Array.isArray(renewal)) {
    return { ok: false, reason: "generation-field-malformed" };
  }
  const rec = renewal as Record<string, unknown>;
  if (rec["t"] !== "authority.renew") {
    return { ok: false, reason: "generation-field-malformed" };
  }
  for (const field of ["brokerGeneration", "bootId", "stateGeneration", "trunkId"] as const) {
    if (rec[field] !== current[field]) {
      return { ok: false, reason: "generation-mismatch" };
    }
  }
  if (!isAbsoluteDeadlineMs(rec["authorityExpiresAtMs"])) {
    return { ok: false, reason: "generation-field-malformed" };
  }
  // The hard deadline applies even to a staged record.
  if (!Number.isFinite(serverNowMs)) {
    return { ok: false, reason: "authority-already-expired" };
  }
  if (serverNowMs >= hardExpiresAtMs) {
    return { ok: false, reason: "hard-deadline-passed" };
  }
  if (mode === "live" && serverNowMs >= current.authorityExpiresAtMs) {
    return { ok: false, reason: "authority-already-expired" };
  }
  if (rec["authorityExpiresAtMs"] < current.authorityExpiresAtMs) {
    return { ok: false, reason: "generation-field-malformed" };
  }
  // A renewal can never extend past the session's hard deadline.
  if (rec["authorityExpiresAtMs"] > hardExpiresAtMs) {
    return { ok: false, reason: "hard-deadline-passed" };
  }
  return {
    ok: true,
    authority: { ...current, authorityExpiresAtMs: rec["authorityExpiresAtMs"] }
  };
}

/**
 * The wire shape of a renewal the workstation may send. Only a matching live
 * authenticated trunk renews, so the caller must already hold `current`.
 */
export function buildAuthorityRenewRecord(
  current: GenerationAuthority,
  seq: number,
  authorityExpiresAtMs: number
): Record<string, unknown> {
  return {
    v: 1,
    t: "authority.renew",
    ch: 0,
    s: seq,
    brokerGeneration: current.brokerGeneration,
    bootId: current.bootId,
    stateGeneration: current.stateGeneration,
    trunkId: current.trunkId,
    authorityExpiresAtMs
  };
}
