// Minimal local trunk signing interface (WET-2.2 clauses 9, 17, 25).
// RM-C owns `./trunk` (handshake/refresh wire parity, Suites 1-7); this
// module declares only the JCS Ed25519 sign/verify surface RM-E depends on
// so the two lots join without touching src/trunk. Byte parity is anchored
// on the shared JCS canonicalizer in ../sessions/relay-wire.js, exactly as
// the RM-C lane does; the later join swaps these helpers for RM-C's.
import { Buffer } from 'node:buffer';
import { createPublicKey, sign as edSign, verify as edVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import type { ClientMetaTuple } from './types.js';

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const jcsBytes = (value: unknown): Buffer => Buffer.from(jcsCanonicalize(value), 'utf8');

/** Raw 32-byte Ed25519 public key of a KeyObject. */
export function rawPublicKeyBytes(publicKey: KeyObject): Uint8Array {
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return new Uint8Array(spki.subarray(spki.length - 32));
}

/** Canonical stored form: base64 of the raw 32-byte public key. */
export function rawPublicKeyBase64(publicKey: KeyObject): string {
  return Buffer.from(rawPublicKeyBytes(publicKey)).toString('base64');
}

/**
 * Decodes a stored public key. Accepts the canonical raw-32 base64 form and,
 * defensively, an SPKI DER base64 form. Returns null on any other shape.
 */
export function decodePublicKey(stored: string): Uint8Array | null {
  if (typeof stored !== 'string') {
    return null;
  }
  let bytes: Buffer;
  try {
    bytes = Buffer.from(stored, 'base64');
  } catch {
    return null;
  }
  if (bytes.length === 32) {
    return new Uint8Array(bytes);
  }
  if (bytes.length === SPKI_ED25519_PREFIX.length + 32 && bytes.subarray(0, 12).equals(SPKI_ED25519_PREFIX)) {
    return new Uint8Array(bytes.subarray(12));
  }
  return null;
}

/**
 * Canonical stored encoding of any accepted public-key form: base64 of
 * the raw 32-byte key. Every persisted key and every blacklist lookup
 * uses this form so the SPKI encoding of the same key cannot bypass a
 * clause 18 revocation. Returns null on an undecodable value.
 */
export function canonicalPublicKeyBase64(stored: string): string | null {
  const raw = decodePublicKey(stored);
  return raw === null ? null : Buffer.from(raw).toString('base64');
}

export function publicKeyObject(raw: Uint8Array): KeyObject {
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]),
    format: 'der',
    type: 'spki',
  });
}

/** Signs the JCS form of `payload`; returns base64 Ed25519 signature. */
export function signEnrolmentPayload(privateKey: KeyObject, payload: unknown): string {
  return edSign(null, jcsBytes(payload), privateKey).toString('base64');
}

/** Verifies a base64 Ed25519 signature over the JCS form of `payload`. */
export function verifyEnrolmentPayload(
  storedPublicKey: string,
  payload: unknown,
  signatureBase64: string,
): boolean {
  const raw = decodePublicKey(storedPublicKey);
  if (!raw || typeof signatureBase64 !== 'string') {
    return false;
  }
  try {
    return edVerify(null, jcsBytes(payload), publicKeyObject(raw), Buffer.from(signatureBase64, 'base64'));
  } catch {
    return false;
  }
}

const UNESCAPED_ASCII = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;

/**
 * Clause 17 bounded client tuple: each field is at most 32 unescaped ASCII
 * bytes (printable ASCII with no quote, backslash or control characters).
 */
export function isBoundedClientMeta(meta: unknown): meta is ClientMetaTuple {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) {
    return false;
  }
  const record = meta as Record<string, unknown>;
  if (Object.keys(record).length !== 3) {
    return false;
  }
  return (['clientVersion', 'platform', 'arch'] as const).every((field) => {
    const value = record[field];
    return (
      typeof value === 'string'
      && value.length > 0
      && value.length <= 32
      && UNESCAPED_ASCII.test(value)
    );
  });
}

/** Wired effective hard expiry (clauses 4/26): min(stored, approved+age). */
export function effectiveHardExpiresAt(
  record: { readonly approvedAt: string; readonly hardExpiresAt: string },
  maxEnrolmentAgeDays: number,
): string {
  const cap = new Date(Date.parse(record.approvedAt) + maxEnrolmentAgeDays * 86_400_000).toISOString();
  return Date.parse(cap) < Date.parse(record.hardExpiresAt) ? cap : record.hardExpiresAt;
}

export const isoAddMs = (iso: string, ms: number): string =>
  new Date(Date.parse(iso) + ms).toISOString();

export const isoMin = (a: string, b: string): string =>
  (Date.parse(a) <= Date.parse(b) ? a : b);
