/**
 * H2A-RA r4 (BRIEF §4 "Required `ready` fields", §5 `RemoteShareEntry`, §7): the
 * identity values that bind one remote authority to one exact runner, trunk,
 * boot, share revision and absolute deadline.
 *
 * Shared by both lanes. The workstation's runner authority, the trunk `ready`
 * record, the authority renewal and the catalogue row all carry the same five
 * fields, and the native host compares them field by field. One serializer,
 * one parser, so a shape cannot drift between the producer and the checker.
 *
 * Wire rule (BRIEF §4): every generation and identity value is a CANONICAL
 * DECIMAL STRING, never a number — a `2^53` generation would lose precision as
 * a JSON number. The absolute deadline is epoch MILLISECONDS, as a safe
 * integer. Parsing fails closed: a missing field, a non-canonical decimal
 * (`"01"`, `"+1"`, `"1e3"`, `" 1"`) or a deadline outside the safe integer
 * range is a refusal, never a coerced default.
 */

export const AUTHORITY_IDS_VERSION = 1 as const;

/** Canonical decimal string: `0` or `[1-9][0-9]*`, no sign, no padding. */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

/** Opaque ASCII broker ids: 32-hex bootId, 22-base64url trunkId. */
export const OPAQUE_ASCII_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The five identity fields that scope one remote authority. */
export interface RemoteAuthorityIds {
  /** Broker generation that issued the authority (decimal string). */
  readonly brokerGeneration: string;
  /** Broker boot identity that issued the authority (decimal string). */
  readonly bootId: string;
  /** Trunk identity this authority belongs to (decimal string). */
  readonly trunkId: string;
  /** Native share revision, 128-bit base64url (22 characters). */
  readonly shareRevision: string;
  /** Absolute authority deadline, epoch milliseconds. */
  readonly authorityExpiresAtMs: number;
}

/** The generation/trunk part of the authority, without the share-scoped fields. */
export type RemoteRunnerAuthorityIds = Pick<
  RemoteAuthorityIds,
  "brokerGeneration" | "bootId" | "trunkId"
>;

/** 128 bits, base64url, unpadded: 22 characters. */
const SHARE_REVISION = /^[A-Za-z0-9_-]{22}$/;

export function isCanonicalDecimalString(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_DECIMAL.test(value);
}

export function isOpaqueAsciiId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ASCII_ID.test(value);
}

export function isShareRevision(value: unknown): value is string {
  return typeof value === "string" && SHARE_REVISION.test(value);
}

export function isAbsoluteDeadlineMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * Serialize the identity fields for the wire. Throws rather than emit a shape
 * the other side would have to guess at: a caller holding an invalid value is
 * a bug, not a refusal path.
 */
export function serializeAuthorityIds(ids: RemoteAuthorityIds): Record<string, string | number> {
  if (!isCanonicalDecimalString(ids.brokerGeneration)) {
    throw new Error("authority-ids: brokerGeneration must be a canonical decimal string");
  }
  if (!isOpaqueAsciiId(ids.bootId)) {
    throw new Error("authority-ids: bootId must be an opaque ASCII id");
  }
  if (!isOpaqueAsciiId(ids.trunkId)) {
    throw new Error("authority-ids: trunkId must be an opaque ASCII id");
  }
  if (!isShareRevision(ids.shareRevision)) {
    throw new Error("authority-ids: shareRevision must be a 128-bit base64url string");
  }
  if (!isAbsoluteDeadlineMs(ids.authorityExpiresAtMs)) {
    throw new Error("authority-ids: authorityExpiresAtMs must be epoch milliseconds");
  }
  return {
    brokerGeneration: ids.brokerGeneration,
    bootId: ids.bootId,
    trunkId: ids.trunkId,
    shareRevision: ids.shareRevision,
    authorityExpiresAtMs: ids.authorityExpiresAtMs
  };
}

export type AuthorityIdsParseResult =
  | { readonly ok: true; readonly ids: RemoteAuthorityIds }
  | {
      readonly ok: false;
      readonly reason: "authority-ids-malformed";
      readonly field: keyof RemoteAuthorityIds | "unknown-field" | "not-an-object";
    };

const AUTHORITY_ID_FIELDS: readonly (keyof RemoteAuthorityIds)[] = [
  "brokerGeneration",
  "bootId",
  "trunkId",
  "shareRevision",
  "authorityExpiresAtMs"
];

/**
 * Parse the identity fields from an untrusted record. Missing, extra,
 * non-canonical or out-of-range values all refuse with the offending field so
 * the caller can report it without echoing the value.
 */
export function parseAuthorityIds(raw: unknown): AuthorityIdsParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "authority-ids-malformed", field: "not-an-object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!(AUTHORITY_ID_FIELDS as readonly string[]).includes(key)) {
      return { ok: false, reason: "authority-ids-malformed", field: "unknown-field" };
    }
  }
  for (const field of AUTHORITY_ID_FIELDS) {
    if (!(field in obj)) {
      return { ok: false, reason: "authority-ids-malformed", field };
    }
  }
  if (!isCanonicalDecimalString(obj["brokerGeneration"])) {
    return { ok: false, reason: "authority-ids-malformed", field: "brokerGeneration" };
  }
  if (!isOpaqueAsciiId(obj["bootId"])) {
    return { ok: false, reason: "authority-ids-malformed", field: "bootId" };
  }
  if (!isOpaqueAsciiId(obj["trunkId"])) {
    return { ok: false, reason: "authority-ids-malformed", field: "trunkId" };
  }
  if (!isShareRevision(obj["shareRevision"])) {
    return { ok: false, reason: "authority-ids-malformed", field: "shareRevision" };
  }
  if (!isAbsoluteDeadlineMs(obj["authorityExpiresAtMs"])) {
    return { ok: false, reason: "authority-ids-malformed", field: "authorityExpiresAtMs" };
  }
  return {
    ok: true,
    ids: {
      brokerGeneration: obj["brokerGeneration"] as string,
      bootId: obj["bootId"] as string,
      trunkId: obj["trunkId"] as string,
      shareRevision: obj["shareRevision"] as string,
      authorityExpiresAtMs: obj["authorityExpiresAtMs"] as number
    }
  };
}

/**
 * The r4 authority block a `ready` record carries (BRIEF §4 "Required `ready`
 * fields", §7 "generation-authority deadline"). `stateGeneration` names the
 * generation whose deadline is `stateExpiresAtMs`; both deadlines are absolute
 * epoch milliseconds, and the earliest of them wins.
 */
export interface TrunkReadyAuthority extends RemoteRunnerAuthorityIds {
  readonly stateGeneration: string;
  readonly authorityExpiresAtMs: number;
  readonly stateExpiresAtMs: number;
}

/** The absolute bounds the workstation serves under. */
export interface AuthorityDeadlines {
  readonly authorityExpiresAtMs: number;
  readonly stateExpiresAtMs: number;
}
