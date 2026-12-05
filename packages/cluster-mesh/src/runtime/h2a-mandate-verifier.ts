// Row 20 (6A-S1b, S6A section 2.3 layer 2): the H2AMandateTrustRootPort and the
// fail-closed verifier of the signed H2AEnvelope<H2AMandate>. Ed25519 runs over
// the RFC 8785 + NFC bytes of the envelope without `signatures` (h2a
// envelope.ts signing view); the custody crypto is never reused for mandates.
import { InvalidNhiTrustBundleError, parseH2aNhiTrustBundle, type H2ANhiTrustBundleV1 } from '../nhi.js';

/** Canonical JSON-RPC carrier key (`params._meta`). */
export const H2A_MANDATE_META_KEY = 'sentropic.h2a.mandate';
/** HTTP carrier: base64url of the JCS bytes of the `_meta` value. */
export const H2A_MANDATE_HEADER = 'x-sentropic-h2a-mandate';
export const H2A_MANDATE_HEADER_MAX_BYTES = 8192;

export type H2AMandateRefusalCode =
  | 'INVALID_CARRIER' | 'INVALID_DIGEST' | 'INVALID_ENVELOPE' | 'ISSUER_ROLE_FORBIDDEN' | 'AUTHORITY_UNRESOLVED'
  | 'KEY_REVOKED' | 'SIGNATURE_INVALID' | 'QUORUM_NOT_MET' | 'MANDATE_EXPIRED';

export interface H2AMandateRefusal {
  readonly ok: false;
  readonly code: H2AMandateRefusalCode;
  readonly reason: string;
}

/** One key the trust root holds for `(trustDomain, spiffeId, kid)`. */
export interface H2AMandateTrustKey {
  readonly kid: string;
  readonly publicKeyPem: string;
  readonly status: 'active' | 'revoked';
  readonly revocationEpoch: number;
}

/** An h2a `H2AAuthority` record (`instance` or `quorum`), held by the trust root, never read from the envelope. */
export interface H2AMandateAuthority {
  readonly id: string;
  readonly authorityKind: 'instance' | 'quorum';
  readonly members: readonly string[];
  readonly threshold?: number;
}

type Awaitable<T> = T | Promise<T>;

export interface H2AMandateTrustRootPort {
  readonly trustDomain: string;
  /** Every key known for the SPIFFE id, revoked ones included with their status. */
  keys(spiffeId: string): Awaitable<readonly H2AMandateTrustKey[]>;
  authority(authorityId: string): Awaitable<H2AMandateAuthority | undefined>;
}

export interface H2AMandateRevocation {
  readonly spiffe_id: string;
  readonly kid: string;
  readonly revocation_epoch: number;
}

/** Structurally identical to `@sentropic/mcp-platform/memory` `VerifiedH2AMandateV1`. */
export interface VerifiedH2AMandateV1 {
  readonly mandateId: string;
  readonly instance: string;
  readonly role: 'PRINCIPAL' | 'EXECUTIF' | 'CONDUCTOR' | 'AGENTS' | 'CONTROL' | 'MANDATAIRE';
  readonly scope: string;
  readonly rights: readonly string[];
  readonly expiresAt?: string;
  readonly envelopeDigest: `sha256:${string}`;
  readonly signatures: readonly { readonly by: string; readonly alg: string; readonly value: string }[];
}

export type H2AMandateVerification =
  | {
    readonly ok: true;
    readonly mandate: VerifiedH2AMandateV1;
    readonly authorityKind: 'instance' | 'quorum';
    readonly signers: readonly string[];
  }
  | H2AMandateRefusal;

const refuse = (code: H2AMandateRefusalCode, reason: string): H2AMandateRefusal => ({ ok: false, code, reason });

/** Read the carrier; when both the header and `_meta` are present their bytes must be equal (`INVALID_DIGEST`). */
export function readH2AMandateCarrier(_input: { readonly meta?: unknown; readonly header?: string }):
  { readonly ok: true; readonly carrier: unknown } | H2AMandateRefusal {
  return refuse('INVALID_CARRIER', 'not implemented');
}

/** Checks 1 to 4 of S6A section 2.3: structure and digest, issuer role, signatures and authority, expiry. */
export async function verifyH2AMandateCarrier(
  _carrier: unknown, _trustRoot: H2AMandateTrustRootPort, _options: { readonly now: string },
): Promise<H2AMandateVerification> {
  return refuse('INVALID_ENVELOPE', 'not implemented');
}

/** Embedded-local trust root hydrated from `h2a nhi export` bundles, with immediate revocation. */
export function createInMemoryH2AMandateTrustRoot(input: {
  readonly trustDomain: string;
  readonly bundles: readonly H2ANhiTrustBundleV1[];
  readonly authorities?: readonly H2AMandateAuthority[];
  readonly revocations?: readonly H2AMandateRevocation[];
}): H2AMandateTrustRootPort & { revoke(spiffeId: string, kid: string, epoch: number): void } {
  const keys = new Map<string, H2AMandateTrustKey[]>();
  for (const raw of input.bundles) {
    const bundle = parseH2aNhiTrustBundle(raw);
    if (bundle.trust_domain !== input.trustDomain) throw new InvalidNhiTrustBundleError('bundle is outside the trust domain');
    const entries = keys.get(bundle.spiffe_id) ?? [];
    for (const key of bundle.keys) entries.push({ kid: key.kid, publicKeyPem: key.h2a_public_key_pem, status: 'active', revocationEpoch: 0 });
    keys.set(bundle.spiffe_id, entries);
  }
  const authorities = new Map((input.authorities ?? []).map((authority) => [authority.id, authority] as const));
  const revoke = (spiffeId: string, kid: string, epoch: number): void => {
    keys.set(spiffeId, (keys.get(spiffeId) ?? []).map((key) => (key.kid === kid ? { ...key, status: 'revoked', revocationEpoch: epoch } : key)));
  };
  for (const revocation of input.revocations ?? []) revoke(revocation.spiffe_id, revocation.kid, revocation.revocation_epoch);
  return {
    trustDomain: input.trustDomain,
    keys: (spiffeId) => [...(keys.get(spiffeId) ?? [])],
    authority: (authorityId) => authorities.get(authorityId),
    revoke,
  };
}
