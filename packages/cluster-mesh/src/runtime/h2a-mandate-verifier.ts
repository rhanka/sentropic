// Row 20 (6A-S1b, S6A section 2.3 layer 2): the H2AMandateTrustRootPort and the
// fail-closed verifier of the signed H2AEnvelope<H2AMandate>. Ed25519 runs over
// the RFC 8785 + NFC bytes of the envelope without `signatures` (h2a
// envelope.ts signing view); the custody crypto is never reused for mandates.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import {
  InvalidNhiTrustBundleError, h2aNhiSpiffeId, parseH2aNhiTrustBundle, type H2ANhiTrustBundleV1,
} from '../nhi.js';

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

const H2A_ROLES = ['PRINCIPAL', 'EXECUTIF', 'CONDUCTOR', 'AGENTS', 'CONTROL', 'MANDATAIRE'];
/** h2a `H2A_AUTHORITY_MATRIX.MANDATE.roles` (DEC-021): no other role issues a mandate. */
const MANDATE_ISSUER_ROLES = ['PRINCIPAL', 'EXECUTIF'];
const H2A_ENVELOPE_TYPES = ['register', 'propose', 'accept', 'reject', 'counter', 'withdraw', 'event', 'escalate'];
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** The carrier is transported as UTF-8 bytes: invalid sequences are refused, never decoded with U+FFFD. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

type Json = Record<string, unknown>;
/** Does NFC normalization rewrite any string (or key) of this JSON value? */
const normalizes = (value: unknown): boolean => {
  if (typeof value === 'string') return value.normalize('NFC') !== value;
  if (Array.isArray(value)) return value.some(normalizes);
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Json).some(([key, item]) => key.normalize('NFC') !== key || normalizes(item));
  }
  return false;
};
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const optional = (value: unknown): boolean => value === undefined || isString(value);
const hasOnly = (value: Json, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const isRole = (value: unknown): value is VerifiedH2AMandateV1['role'] => H2A_ROLES.includes(value as string);
const isSignature = (value: unknown): value is { by: string; alg: string; value: string } =>
  isRecord(value) && hasOnly(value, ['by', 'alg', 'value']) && isString(value.by) && isString(value.alg) && isString(value.value);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Read the carrier; when both the header and `_meta` are present their bytes must be equal (`INVALID_DIGEST`).
 * A `_meta` carrier must already be the signed bytes: NFC normalization is applied by the verifier, so a
 * `_meta` whose unnormalized JCS differs from its canonical JCS carries bytes nobody signed. */
export function readH2AMandateCarrier(input: { readonly meta?: unknown; readonly header?: string }):
  { readonly ok: true; readonly carrier: unknown } | H2AMandateRefusal {
  const { meta, header } = input;
  if (header === undefined) {
    if (meta === undefined) return refuse('INVALID_CARRIER', 'no mandate carrier');
    return normalizes(meta) ? refuse('INVALID_CARRIER', '_meta is not the signed bytes') : { ok: true, carrier: meta };
  }
  if (header.length > H2A_MANDATE_HEADER_MAX_BYTES || !BASE64URL.test(header)) {
    return refuse('INVALID_CARRIER', 'header is not base64url within 8 KiB');
  }
  const bytes = Buffer.from(header, 'base64url');
  let parsed: unknown;
  let text: string;
  try {
    text = UTF8.decode(bytes);
    if (bytes.toString('base64url') !== header) throw new Error('non-canonical base64url');
    parsed = JSON.parse(text);
    if (canonicalizeMemoryJcs(parsed) !== text) throw new Error('header bytes are not JCS');
  } catch {
    return refuse('INVALID_CARRIER', 'header is not the base64url of JCS bytes');
  }
  if (meta === undefined) return { ok: true, carrier: parsed };
  let metaBytes: string;
  try {
    metaBytes = canonicalizeMemoryJcs(meta);
  } catch {
    return refuse('INVALID_CARRIER', '_meta carrier is not JSON');
  }
  if (metaBytes !== text) return refuse('INVALID_DIGEST', 'X-Sentropic-H2A-Mandate differs from _meta');
  return normalizes(meta) ? refuse('INVALID_CARRIER', '_meta is not the signed bytes') : { ok: true, carrier: meta };
}

const isMandateBody = (body: unknown): body is Json =>
  isRecord(body) && body.kind === 'MANDATE' && isString(body.id) && isString(body.instance) && isRole(body.role) &&
  isString(body.scope) && Array.isArray(body.rights) && body.rights.length > 0 && body.rights.every(isString) &&
  optional(body.authorityId) && optional(body.expiresAt) && (body.conditions === undefined || isRecord(body.conditions));

const isMandateEnvelope = (envelope: unknown): envelope is Json =>
  isRecord(envelope) && envelope.protocol === 'sentropic.h2a' && envelope.version === '0.1' && isString(envelope.id) &&
  H2A_ENVELOPE_TYPES.includes(envelope.type as string) && envelope.artifactKind === 'MANDATE' && isString(envelope.createdAt) &&
  isRecord(envelope.actor) && isString(envelope.actor.instance) && isRole(envelope.actor.role) && isString(envelope.actor.scope) &&
  optional(envelope.actor.mandate) && isMandateBody(envelope.body) &&
  Array.isArray(envelope.signatures) && envelope.signatures.length > 0 && envelope.signatures.every(isSignature);

const verifies = (message: Buffer, publicKeyPem: string, value: string): boolean => {
  try {
    return verify(null, message, createPublicKey({ key: publicKeyPem, format: 'pem' }), Buffer.from(value, 'base64'));
  } catch {
    return false;
  }
};

/** Checks 1 to 4 of S6A section 2.3: structure and digest, issuer role, signatures and authority, expiry. */
export async function verifyH2AMandateCarrier(
  carrier: unknown, trustRoot: H2AMandateTrustRootPort, options: { readonly now: string },
): Promise<H2AMandateVerification> {
  if (!isRecord(carrier) || !hasOnly(carrier, ['wireEnvelope', 'envelopeDigest']) || !isMandateEnvelope(carrier.wireEnvelope) ||
    typeof carrier.envelopeDigest !== 'string' || !DIGEST.test(carrier.envelopeDigest)) {
    return refuse('INVALID_ENVELOPE', 'not a signed H2AEnvelope<H2AMandate> carrier');
  }
  const { signatures, ...view } = carrier.wireEnvelope;
  let bytes: string;
  try {
    bytes = canonicalizeMemoryJcs(view);
  } catch {
    return refuse('INVALID_ENVELOPE', 'envelope is not canonical JSON');
  }
  if (`sha256:${sha256(bytes)}` !== carrier.envelopeDigest) return refuse('INVALID_DIGEST', 'envelopeDigest differs from the JCS digest');
  // Everything below reads the strictly parsed canonical bytes, never the caller's raw object.
  const signed = JSON.parse(bytes) as { readonly actor: Json; readonly body: Json };
  const { actor, body } = signed;
  if (!MANDATE_ISSUER_ROLES.includes(actor.role as string)) return refuse('ISSUER_ROLE_FORBIDDEN', `${String(actor.role)} cannot issue a mandate`);
  const authority: H2AMandateAuthority | undefined = body.authorityId === undefined
    ? { id: actor.instance as string, authorityKind: 'instance', members: [actor.instance as string] }
    : await trustRoot.authority(body.authorityId as string);
  const threshold = authority?.authorityKind === 'quorum' ? authority.threshold : 1;
  if (!authority || !authority.members.includes(actor.instance as string) || !Number.isInteger(threshold) ||
    (threshold as number) < 1 || (threshold as number) > authority.members.length) {
    return refuse('AUTHORITY_UNRESOLVED', 'the authority is unknown or does not include the issuer');
  }
  const message = Buffer.from(bytes, 'utf8');
  const signers = new Set<string>();
  for (const signature of signatures as { by: string; alg: string; value: string }[]) {
    if (signature.alg !== 'ed25519' || !authority.members.includes(signature.by)) {
      return refuse('SIGNATURE_INVALID', `signature by ${signature.by} is not an ed25519 signature of a member`);
    }
    let keys: readonly H2AMandateTrustKey[];
    try {
      keys = await trustRoot.keys(h2aNhiSpiffeId(trustRoot.trustDomain, signature.by));
    } catch {
      return refuse('SIGNATURE_INVALID', `no trust root entry for ${signature.by}`);
    }
    const matching = keys.filter((key) => verifies(message, key.publicKeyPem, signature.value));
    if (matching.some((key) => key.status !== 'active')) return refuse('KEY_REVOKED', `signature by ${signature.by} uses a revoked kid`);
    if (matching.length === 0) return refuse('SIGNATURE_INVALID', `signature by ${signature.by} does not verify`);
    signers.add(signature.by);
  }
  if (signers.size < (threshold as number)) return refuse('QUORUM_NOT_MET', `${signers.size} of ${String(threshold)} distinct signers`);
  if (body.expiresAt !== undefined && !(Date.parse(body.expiresAt as string) > Date.parse(options.now))) {
    return refuse('MANDATE_EXPIRED', 'the mandate has expired');
  }
  return {
    ok: true, authorityKind: authority.authorityKind, signers: [...signers],
    mandate: {
      mandateId: body.id as string, instance: body.instance as string, role: body.role as VerifiedH2AMandateV1['role'],
      scope: body.scope as string, rights: [...(body.rights as string[])],
      ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt as string }),
      envelopeDigest: carrier.envelopeDigest as `sha256:${string}`,
      signatures: (signatures as { by: string; alg: string; value: string }[]).map(({ by, alg, value }) => ({ by, alg, value })),
    },
  };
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
