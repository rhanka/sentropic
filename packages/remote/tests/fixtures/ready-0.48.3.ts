/**
 * The reader of `ready` in cluster-mesh 0.48.3 (commit cad8a9e0bd), unchanged:
 * `generation-authority.ts` and the three checks it took from `authority-ids.ts`.
 * It stands for a workstation that requires an end in every `ready`.
 */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const OPAQUE_ASCII_ID = /^[A-Za-z0-9_-]{1,64}$/;
function isCanonicalDecimalString(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_DECIMAL.test(value);
}
function isOpaqueAsciiId(value: unknown): value is string {
  return typeof value === "string" && OPAQUE_ASCII_ID.test(value);
}
function isAbsoluteDeadlineMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export interface GenerationAuthority {
  readonly brokerGeneration: string;
  readonly bootId: string;
  readonly stateGeneration: string;
  readonly trunkId: string;
  readonly authorityExpiresAtMs: number;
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
