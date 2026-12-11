// Trunk protocol v1 handshake and signed bindings (SPEC_EVOL_REMOTE_FASTLANE
// .md §5.5, §7.2; WET-2.2 clauses 17 and 24): the transport-independent
// link verifier port — a challenge with a single-use 128-bit nonce expiring
// 60 s after issue, an Ed25519 signature over the JCS form of the full
// challenge plus { nodeId, enrolmentRef, protocolVersions, clientMeta,
// clientTime } (clientTime is a diagnostic and is never checked: zero
// auth-clock-skew), the clause-24 fingerprint encoding over the raw
// Ed25519 public key, the bounded `ready` lifecycle record, the §5.5 upgrade
// connection limits, and the instance-bind signature rule (a signature by
// the node key alone, or over another tenant/endpoint/record, never binds).
import { Buffer } from 'node:buffer';
import { createHash, createPublicKey, randomBytes, sign as edSign, verify as edVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import { validateTrunkRecord } from './records.js';
import { takeTrunkS, type TrunkLinkSequencer, type TrunkSInput } from './seq.js';

export const TRUNK_UPGRADE_MIN_MESSAGE_BYTES = 32_772;
export const TRUNK_CHALLENGE_TTL_MS = 60_000;
export const TRUNK_PROTOCOL_VERSION = 'trunk/1';

// §7.7: hello lists the versions each side speaks; the highest common one
// is used. Versions rank by their trailing integer when present.
export function negotiateTrunkProtocolVersion(
  local: readonly string[],
  remote: readonly string[],
): string | null {
  const rank = (version: string): number => {
    const match = /(\d+)$/.exec(version);
    return match ? Number.parseInt(match[1] as string, 10) : -1;
  };
  let best: string | null = null;
  for (const version of local) {
    if (!remote.includes(version)) continue;
    if (best === null || rank(version) > rank(best) || (rank(version) === rank(best) && version > best)) {
      best = version;
    }
  }
  return best;
}

const NONCE_22 = /^[A-Za-z0-9_-]{22}$/;

const isoOf = (date: Date): string => date.toISOString();

const jcsBytesOf = (value: unknown): Buffer => Buffer.from(jcsCanonicalize(value), 'utf8');

/** §5.5: the full route must permit messages of at least 32 772 bytes with compression disabled. */
export interface TrunkUpgradeLimits {
  readonly maxMessageBytes: number;
  readonly perMessageDeflate: boolean;
}

export function checkTrunkUpgradeLimits(
  limits: TrunkUpgradeLimits,
): { ok: true } | { ok: false; code: 'upgrade-limits-violation' } {
  if (limits.maxMessageBytes >= TRUNK_UPGRADE_MIN_MESSAGE_BYTES && limits.perMessageDeflate === false) {
    return { ok: true };
  }
  return { ok: false, code: 'upgrade-limits-violation' };
}

/** Raw 32-byte Ed25519 public key material of a Node.js KeyObject. */
export function rawEd25519PublicKey(publicKey: KeyObject): Uint8Array {
  const spki = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return new Uint8Array(spki.subarray(spki.length - 32));
}

const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

const keyFromRaw = (raw: Uint8Array): KeyObject =>
  createPublicKey({ key: Buffer.concat([SPKI_ED25519_PREFIX, Buffer.from(raw)]), format: 'der', type: 'spki' });

/** WET-2.2 clause 24: first 10 SHA-256 bytes of the raw key, RFC 4648 base-32, grouped. */
export function trunkEd25519Fingerprint(rawPublicKey: Uint8Array): string {
  if (!(rawPublicKey instanceof Uint8Array) || rawPublicKey.length !== 32) {
    throw new TypeError('trunk fingerprint expects the raw 32-byte Ed25519 public key');
  }
  const digest = createHash('sha256').update(Buffer.from(rawPublicKey)).digest().subarray(0, 10);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  // MSB-first RFC 4648 base-32 of exactly 80 bits, no padding.
  const bits = [...digest].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  let base = '';
  for (let i = 0; i < 16; i += 1) base += alphabet[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return `${base.slice(0, 4)}-${base.slice(4, 8)}-${base.slice(8, 12)}-${base.slice(12, 16)}`;
}

/** Clause 17 signed content: the full challenge plus the node tuple. */
export interface TrunkAuthCore {
  readonly nonce: string;
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly serverTime: string;
  readonly nodeId: string;
  readonly enrolmentRef: string;
  readonly protocolVersions: readonly string[];
  readonly clientMeta: { readonly clientVersion: string; readonly platform: string; readonly arch: string };
  readonly clientTime: string;
}

export function signTrunkAuth(privateKey: KeyObject, core: TrunkAuthCore): string {
  return edSign(null, jcsBytesOf(core), privateKey).toString('base64');
}

export function verifyTrunkAuthSignature(publicKey: KeyObject, core: TrunkAuthCore, sig: string): boolean {
  try {
    return edVerify(null, jcsBytesOf(core), publicKey, Buffer.from(sig, 'base64'));
  } catch {
    return false;
  }
}

export interface TrunkLinkVerifierOptions {
  readonly publicKey: KeyObject;
  readonly now?: () => Date;
  readonly challengeTtlMs?: number;
  /** Shared link-wide `s` sequencer for this direction (§7.1). */
  readonly sSequencer: TrunkLinkSequencer;
  /** Versions advertised in hello and negotiated in verifyAuth; defaults to [TRUNK_PROTOCOL_VERSION]. */
  readonly protocolVersions?: readonly string[];
}

export type TrunkVerifyAuthResult =
  | { ok: true; bindNonce: string; protocolVersion: string }
  | { ok: false; code: 'auth-bad-signature' | 'auth-bad-challenge' | 'auth-unsupported-protocol-version' };

export interface TrunkLinkVerifier {
  issueChallenge(binding: { meshId: string; endpoint: string; tenantId: string }): Record<string, unknown>;
  verifyAuth(record: unknown): TrunkVerifyAuthResult;
}

interface IssuedChallenge {
  readonly nonce: string;
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly serverTime: string;
  readonly issuedAt: number;
  consumed: boolean;
}

export function createTrunkLinkVerifier(options: TrunkLinkVerifierOptions): TrunkLinkVerifier {
  if (!options?.sSequencer) {
    throw new TypeError('trunk link verifier requires the shared link sSequencer (§7.1)');
  }
  const sequencer = options.sSequencer;
  const supportedVersions = options.protocolVersions ?? [TRUNK_PROTOCOL_VERSION];
  const ttlMs = options.challengeTtlMs ?? TRUNK_CHALLENGE_TTL_MS;
  const now = options.now ?? (() => new Date());
  const issued = new Map<string, IssuedChallenge>();

  const issueChallenge = (binding: { meshId: string; endpoint: string; tenantId: string }): Record<string, unknown> => {
    const serverTime = isoOf(now());
    const nonce = randomBytes(16).toString('base64url');
    issued.set(nonce, { ...binding, nonce, serverTime, issuedAt: now().getTime(), consumed: false });
    if (issued.size > 1024) {
      const oldest = issued.keys().next().value;
      if (oldest !== undefined) issued.delete(oldest);
    }
    return {
      v: 1,
      t: 'hello',
      ch: 0,
      s: sequencer.next(),
      nonce,
      meshId: binding.meshId,
      endpoint: binding.endpoint,
      tenantId: binding.tenantId,
      serverTime,
      protocolVersions: [...supportedVersions],
    };
  };

  const verifyAuth = (record: unknown): TrunkVerifyAuthResult => {
    // Malformed records are refused before application (§7.1).
    if (typeof record !== 'object' || record === null || !validateTrunkRecord(record).ok) {
      return { ok: false, code: 'auth-bad-signature' };
    }
    const { v, t, ch, s, sig, ...core } = record as Record<string, unknown>;
    void v; void t; void ch; void s;
    // Clause 17 verification order: the Ed25519 signature verifies first;
    // an invalid signature never mutates state or locks out a later valid
    // proof (failure isolation).
    if (typeof sig !== 'string' || !verifyTrunkAuthSignature(options.publicKey, core as unknown as TrunkAuthCore, sig)) {
      return { ok: false, code: 'auth-bad-signature' };
    }
    const challenge = typeof core.nonce === 'string' ? issued.get(core.nonce) : undefined;
    const wasConsumed = challenge ? challenge.consumed : false;
    // One auth attempt per challenge: consumed on any outcome (§7.2 link row,
    // clause 23 "at most 1 auth attempt per pre-auth socket").
    if (challenge) challenge.consumed = true;
    if (!challenge || wasConsumed) {
      return { ok: false, code: 'auth-bad-challenge' };
    }
    if (
      core.meshId !== challenge.meshId
      || core.endpoint !== challenge.endpoint
      || core.tenantId !== challenge.tenantId
      || core.serverTime !== challenge.serverTime
      || now().getTime() - challenge.issuedAt > ttlMs
    ) {
      return { ok: false, code: 'auth-bad-challenge' };
    }
    if (typeof sig !== 'string' || !verifyTrunkAuthSignature(options.publicKey, core as unknown as TrunkAuthCore, sig)) {
      return { ok: false, code: 'auth-bad-signature' };
    }
    // §7.7: the highest common protocol version is used; no common version
    // refuses the handshake explicitly after the signature has verified.
    const offered = Array.isArray(core.protocolVersions) ? (core.protocolVersions as string[]) : [];
    const protocolVersion = negotiateTrunkProtocolVersion(supportedVersions, offered);
    if (protocolVersion === null) {
      return { ok: false, code: 'auth-unsupported-protocol-version' };
    }
    return { ok: true, bindNonce: randomBytes(16).toString('base64url'), protocolVersion };
  };

  return { issueChallenge, verifyAuth };
}

export interface TrunkReadyInput {
  readonly linkGeneration: number;
  readonly serverTime: string;
  readonly bindNonce: string;
  readonly syncGeneration: number;
  readonly linkAuthExpiresAt: string;
  readonly refreshExpiresAt: string;
  readonly hardExpiresAt: string;
  readonly stepUpRequired: boolean;
  readonly expiryWarningDays?: number;
}

export function buildTrunkReady(
  input: TrunkReadyInput,
  s: TrunkSInput,
): { ok: true; record: Record<string, unknown> } | { ok: false; code: string } {
  // The whole input is spread so any unknown key (zero refreshGeneration)
  // is refused by the closed schema instead of being silently dropped.
  const record: Record<string, unknown> = {
    v: 1,
    t: 'ready',
    ch: 0,
    s: takeTrunkS(s),
    stateSync: 'full',
    ...input,
  };
  const check = validateTrunkRecord(record);
  return check.ok ? { ok: true, record } : { ok: false, code: check.code };
}

/** Clause 4 / §7.2 instance.bind: signed by the instance key over the full link tuple. */
export interface TrunkInstanceBindContext {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

export function verifyTrunkInstanceBind(
  bindRecord: unknown,
  context: TrunkInstanceBindContext,
  instancePublicKeyRaw: Uint8Array,
): boolean {
  if (typeof bindRecord !== 'object' || bindRecord === null) return false;
  const record = bindRecord as Record<string, unknown>;
  if (typeof record.instanceId !== 'string' || typeof record.instancePublicKey !== 'string') return false;
  if (typeof record.bindNonce !== 'string' || !NONCE_22.test(record.bindNonce)) return false;
  if (typeof record.sig !== 'string') return false;
  // The asserted key must be the enrolled instance key, and the asserted
  // fingerprint must be its clause-24 encoding (never a stale value).
  const assertedRaw = Buffer.from(record.instancePublicKey, 'base64');
  if (assertedRaw.length !== 32 || !assertedRaw.equals(Buffer.from(instancePublicKeyRaw))) return false;
  if (record.instanceFingerprint !== trunkEd25519Fingerprint(instancePublicKeyRaw)) return false;
  const core = {
    meshId: context.meshId,
    endpoint: context.endpoint,
    tenantId: context.tenantId,
    enrolmentRef: context.enrolmentRef,
    nodeId: context.nodeId,
    instanceId: record.instanceId,
    instancePublicKey: record.instancePublicKey,
    bindNonce: record.bindNonce,
  };
  try {
    return edVerify(null, jcsBytesOf(core), keyFromRaw(instancePublicKeyRaw), Buffer.from(record.sig, 'base64'));
  } catch {
    return false;
  }
}
