/**
 * Remote V6 client profile (design §2 Profile, §4 row 01): the values a workstation trusts for one
 * Remote cluster, accepted only from exact bytes that are either independently pinned (SHA-256 hex
 * obtained out of band) or signed with Ed25519 by a key the caller already trusts.
 *
 * Source-gap P: Sentropic #1281 configures the server (`REMOTE_CLUSTER_PROFILE`) but defines no
 * client profile distribution, signing key or subject mapping format. This module is the h2a side
 * only and fails closed; it invents no site endpoint and nothing calls it yet.
 */
import { createHash, createPublicKey, timingSafeEqual, verify } from "node:crypto";

import { SentropicPublishError } from "./publish-errors.js";

export interface RemoteClientProfile {
  readonly version: 1;
  readonly profile: "production" | "enterprise" | "qualification";
  readonly clusterId: string;
  readonly meshId: string;
  readonly tenantId: string;
  /** Bare HTTPS origin of the Remote site (scheme, host and non-default port only). */
  readonly publicOrigin: string;
  readonly issuer: string;
  /** Always `wss://<publicOrigin host, port included>/trunk/v1`. */
  readonly trunkUrl: string;
  readonly revision: number;
  readonly expiresAt: string;
  /** ID token claim that names the account (source-gap: site mapping format unknown). */
  readonly subjectClaim: string;
  readonly oauthClientId: string;
  readonly audience: string;
  readonly scopes: readonly string[];
}

export type RemoteProfileTrust =
  | { readonly kind: "pinned"; readonly sha256: string }
  | { readonly kind: "signed"; readonly publicKey: string; readonly signature: string };

const KEYS = ["version", "profile", "clusterId", "meshId", "tenantId", "publicOrigin", "issuer", "trunkUrl",
  "revision", "expiresAt", "subjectClaim", "oauthClientId", "audience", "scopes"] as const;
/**
 * Never retarget (design §1 P): a newer revision may only change revision, expiry and scopes. Any change to the
 * cluster identity or to the account binding (subject claim, OAuth client, audience) is a new binding that needs
 * explicit consent outside this verifier, so it is refused here.
 */
const BINDING = ["profile", "clusterId", "meshId", "tenantId", "publicOrigin", "issuer", "trunkUrl",
  "subjectClaim", "oauthClientId", "audience"] as const;
const PROFILES = new Set(["production", "enterprise", "qualification"]);

const refuse = (reason: string): never => {
  throw new SentropicPublishError("config", `Remote profile refused: ${reason}.`);
};
// Site rules (Sentropic #1281 packages/remote/src/config/startup.ts clusterIdentifier, httpsUrl, preprod).
const id = (value: unknown): boolean => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
export const PREPROD_MARKER = /(?:^|[._-])preprod(?:[._-]|$)/iu;
function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
function httpsUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.startsWith("https://") || /[\\?#\s]/u.test(value)) return undefined;
  const url = parseUrl(value);
  return url && !url.username && !url.password && (url.href === value || url.href === `${value}/`) ? url : undefined;
}

function trusted(data: Uint8Array, trust: RemoteProfileTrust): boolean {
  switch (trust?.kind) {
    case "pinned": {
      const expected = /^[0-9a-f]{64}$/u.test(trust.sha256) ? Buffer.from(trust.sha256, "hex") : Buffer.alloc(0);
      return expected.length === 32 && timingSafeEqual(createHash("sha256").update(data).digest(), expected);
    }
    case "signed": break;
    default:
      return refuse("unsupported trust kind");
  }
  try {
    const raw = Buffer.from(trust.publicKey, "base64");
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") }, format: "jwk" });
    return verify(null, data, key, Buffer.from(trust.signature, "base64"));
  } catch {
    return false;
  }
}

/** Verify trust, shape, WSS pin, preprod marker, expiry and continuity with the accepted profile. */
export function verifyRemoteProfile(bytes: Uint8Array, trust: RemoteProfileTrust,
  { now, previous }: { now: number; previous?: RemoteClientProfile | undefined }): RemoteClientProfile {
  if (!(bytes instanceof Uint8Array)) refuse("original bytes are required");
  if (typeof now !== "number" || !Number.isFinite(now)) refuse("invalid clock");
  const own = new Uint8Array(bytes); // One private snapshot (fresh ArrayBuffer, no species): a shared view cannot change it.
  if (!trusted(own, trust)) refuse("bytes are neither pinned nor signed by the trusted key");
  let data: Record<string, unknown> = {};
  try {
    // Strict decode of the authenticated bytes: invalid UTF-8 or a BOM is refused, never repaired.
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(own)) as Record<string, unknown>;
  } catch {
    refuse("not JSON");
  }
  if (data === null || typeof data !== "object" || Array.isArray(data) ||
      Object.keys(data).length !== KEYS.length || !KEYS.every((key) => Object.hasOwn(data, key))) refuse("unexpected fields");
  const origin = typeof data.publicOrigin === "string" ? parseUrl(data.publicOrigin) : null;
  const issuer = httpsUrl(data.issuer);
  const expires = typeof data.expiresAt === "string" ? Date.parse(data.expiresAt) : NaN;
  if (data.version !== 1 || !PROFILES.has(data.profile as string) || !id(data.clusterId) || !id(data.meshId) ||
      !id(data.tenantId) || typeof data.oauthClientId !== "string" || !/^[\x21-\x7e]{1,256}$/u.test(data.oauthClientId) || !Number.isSafeInteger(data.revision) || (data.revision as number) < 0 ||
      typeof data.subjectClaim !== "string" || !/^[A-Za-z0-9_.:-]{1,64}$/u.test(data.subjectClaim) ||
      !issuer || !httpsUrl(data.audience) || !Array.isArray(data.scopes) || data.scopes.length === 0 ||
      !data.scopes.every((scope) => typeof scope === "string" && /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/u.test(scope)) ||
      !Number.isFinite(expires) || new Date(expires).toISOString() !== data.expiresAt) refuse("malformed field");
  if (!origin || !httpsUrl(data.publicOrigin) || origin.origin !== data.publicOrigin) refuse("public origin is not a bare HTTPS origin");
  if (data.trunkUrl !== `wss://${origin!.host}/trunk/v1`) refuse("WSS pin drifts from the public origin");
  if ([data.meshId as string, origin!.hostname, issuer!.hostname].some((value) => PREPROD_MARKER.test(value)) &&
      data.profile !== "qualification") refuse("preprod marker requires the qualification profile");
  if (expires <= now) refuse("expired");
  const profile = data as unknown as RemoteClientProfile;
  if (previous) {
    if (BINDING.some((key) => profile[key] !== previous[key])) refuse("identity or binding differs from the accepted profile");
    if (profile.revision < previous.revision ||
        (profile.revision === previous.revision && KEYS.some((key) => JSON.stringify(profile[key]) !== JSON.stringify(previous[key])))) {
      refuse("revision is older than the accepted profile");
    }
  }
  return profile;
}
