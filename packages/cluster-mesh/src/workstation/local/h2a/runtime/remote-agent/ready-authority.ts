/**
 * H2A-RA r4 (BRIEF §4, §7.5–§7.6, §7.10, §10), tests RA-R4-10 and RA-R4-11: the
 * deadlines the workstation serves under, and the refusal that follows.
 *
 * `ready` is the only place the workstation learns which authority it serves
 * under. Its r4 fields are REQUIRED: generations are canonical decimal strings
 * (a `2^53` generation would lose precision as a JSON number), the absolute
 * authority deadline is epoch milliseconds, and the retained `serverTime` /
 * `hardExpiresAt` remain. A missing, malformed or already-expired field is a
 * refusal — a legacy record is never read in a permissive mode.
 *
 * A delayed renewal cannot buy authority back. `renewAuthority` accepts a
 * record only from the same broker generation, boot and trunk, only with a
 * strictly newer state generation, and only if it does not move any bound
 * later; the first refusal latches, so every later check keeps answering "no".
 */

import {
  isAbsoluteDeadlineMs,
  isCanonicalDecimalString,
  isOpaqueAsciiId,
  type TrunkReadyAuthority
} from "./authority-ids.js";

export type TrunkReadyAuthorityParseResult =
  | { readonly ok: true; readonly authority: TrunkReadyAuthority }
  | {
      readonly ok: false;
      readonly reason: "authority-missing" | "authority-malformed" | "authority-expired";
      readonly field: keyof TrunkReadyAuthority | "authority-missing" | "not-an-object" | "unknown-field";
    };

const AUTHORITY_FIELDS: readonly (keyof TrunkReadyAuthority)[] = [
  "brokerGeneration",
  "bootId",
  "trunkId",
  "stateGeneration",
  "authorityExpiresAtMs",
  "stateExpiresAtMs"
];

const DECIMAL_GENERATION_FIELDS = ["brokerGeneration", "stateGeneration"] as const;
const OPAQUE_ID_FIELDS = ["bootId", "trunkId"] as const;

/**
 * Serialize the r4 authority block for the wire. Throws on an invalid value:
 * a caller holding one is a bug, not a refusal path.
 */
export function serializeTrunkReadyAuthority(
  authority: TrunkReadyAuthority
): readonly (readonly [string, string | number])[] {
  for (const field of DECIMAL_GENERATION_FIELDS) {
    if (!isCanonicalDecimalString(authority[field])) {
      throw new Error(`authority-ids: ${field} must be a canonical decimal string`);
    }
  }
  for (const field of OPAQUE_ID_FIELDS) {
    if (!isOpaqueAsciiId(authority[field])) {
      throw new Error(`authority-ids: ${field} must be an opaque ASCII id`);
    }
  }
  if (!isAbsoluteDeadlineMs(authority.authorityExpiresAtMs)) {
    throw new Error("authority-ids: authorityExpiresAtMs must be epoch milliseconds");
  }
  if (!isAbsoluteDeadlineMs(authority.stateExpiresAtMs)) {
    throw new Error("authority-ids: stateExpiresAtMs must be epoch milliseconds");
  }
  return [
    ["brokerGeneration", authority.brokerGeneration],
    ["bootId", authority.bootId],
    ["trunkId", authority.trunkId],
    ["stateGeneration", authority.stateGeneration],
    ["authorityExpiresAtMs", authority.authorityExpiresAtMs],
    ["stateExpiresAtMs", authority.stateExpiresAtMs]
  ];
}

function parseAuthorityBlock(
  raw: unknown,
  nowMs: number | null
): TrunkReadyAuthorityParseResult {
  if (raw === undefined || raw === null) {
    return { ok: false, reason: "authority-missing", field: "authority-missing" };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "authority-malformed", field: "not-an-object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(AUTHORITY_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: "authority-malformed", field: "unknown-field" };
    }
  }
  for (const field of AUTHORITY_FIELDS) {
    if (!(field in obj)) {
      return { ok: false, reason: "authority-malformed", field };
    }
  }
  for (const field of DECIMAL_GENERATION_FIELDS) {
    if (!isCanonicalDecimalString(obj[field])) {
      return { ok: false, reason: "authority-malformed", field };
    }
  }
  for (const field of OPAQUE_ID_FIELDS) {
    if (!isOpaqueAsciiId(obj[field])) {
      return { ok: false, reason: "authority-malformed", field };
    }
  }
  for (const field of ["authorityExpiresAtMs", "stateExpiresAtMs"] as const) {
    if (!isAbsoluteDeadlineMs(obj[field])) {
      return { ok: false, reason: "authority-malformed", field };
    }
  }
  const authority: TrunkReadyAuthority = {
    brokerGeneration: obj["brokerGeneration"] as string,
    bootId: obj["bootId"] as string,
    trunkId: obj["trunkId"] as string,
    stateGeneration: obj["stateGeneration"] as string,
    authorityExpiresAtMs: obj["authorityExpiresAtMs"] as number,
    stateExpiresAtMs: obj["stateExpiresAtMs"] as number
  };
  // Already past either bound: the broker sent an authority the workstation
  // cannot serve under. An unavailable clock is NOT evidence of freshness, so
  // `null` refuses too (BRIEF §7.9).
  if (nowMs === null || nowMs >= authority.authorityExpiresAtMs) {
    return { ok: false, reason: "authority-expired", field: "authorityExpiresAtMs" };
  }
  if (nowMs >= authority.stateExpiresAtMs) {
    return { ok: false, reason: "authority-expired", field: "stateExpiresAtMs" };
  }
  return { ok: true, authority };
}

/**
 * Parse the r4 authority block out of a `ready` record. `nowMs` must come from
 * the qualified clock; omitting it means "no qualified reading", which refuses
 * rather than assuming the record is fresh.
 */
export function parseTrunkReadyAuthority(
  raw: unknown,
  options: { readonly nowMs?: number | null } = {}
): TrunkReadyAuthorityParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "authority-malformed", field: "not-an-object" };
  }
  const obj = raw as Record<string, unknown>;
  const nowMs =
    options.nowMs === undefined
      ? null
      : typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
        ? options.nowMs
        : null;
  return parseAuthorityBlock(obj["authority"], nowMs);
}

export type TrunkReadyRecordResult =
  | {
      readonly ok: true;
      readonly authority: TrunkReadyAuthority;
      readonly serverTimeMs: number;
      readonly hardExpiresAt: number;
    }
  | {
      readonly ok: false;
      readonly reason: "authority-missing" | "authority-malformed" | "authority-expired" | "ready-malformed";
      readonly field: string;
    };

/** Retained `ready.serverTime`: ISO UTC with milliseconds. */
const ISO_UTC_24_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Validate a whole `ready` record: the retained `serverTime` (which anchors
 * every deadline estimate) and `hardExpiresAt`, plus the r4 authority block.
 */
export function readTrunkReadyAuthority(
  record: unknown,
  options: { readonly nowMs?: number | null } = {}
): TrunkReadyRecordResult {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, reason: "ready-malformed", field: "not-an-object" };
  }
  const rec = record as Record<string, unknown>;
  const serverTime = rec["serverTime"];
  if (typeof serverTime !== "string" || !ISO_UTC_24_RE.test(serverTime)) {
    return { ok: false, reason: "ready-malformed", field: "serverTime" };
  }
  const serverTimeMs = Date.parse(serverTime);
  if (!Number.isFinite(serverTimeMs)) {
    return { ok: false, reason: "ready-malformed", field: "serverTime" };
  }
  const hardRaw = rec["hardExpiresAt"];
  const hardExpiresAt =
    typeof hardRaw === "string" && ISO_UTC_24_RE.test(hardRaw) ? Date.parse(hardRaw) : null;
  if (!isAbsoluteDeadlineMs(hardExpiresAt)) {
    return { ok: false, reason: "ready-malformed", field: "hardExpiresAt" };
  }
  const parsed = parseTrunkReadyAuthority(record, options);
  if (!parsed.ok) return parsed;
  const nowMs =
    options.nowMs === undefined || typeof options.nowMs !== "number" || !Number.isFinite(options.nowMs)
      ? null
      : options.nowMs;
  if (nowMs === null || nowMs >= hardExpiresAt) {
    return { ok: false, reason: "authority-expired", field: "hardExpiresAt" };
  }
  return {
    ok: true,
    authority: parsed.authority,
    serverTimeMs,
    hardExpiresAt
  };
}
