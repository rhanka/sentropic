// Trunk protocol v1 enrolment lifecycle wire (SPEC_EVOL_REMOTE_FASTLANE.md
// §7.2, §7.7 Suite 7; WET-2.2 clauses 17, 23, 24 and 25): the channel-0
// enrol.lifecycle record (zero reenrol-required kind), the ping/pong probe
// at exactly 22 base64url characters, the deterministic clientFamily
// extraction of the auth clientMeta tuple, the non-browser header guard of
// the enrolment routes, and the clause-25 HTTPS refresh proof-of-possession:
// a single-use 60 s refreshNonce sealed with an HMAC over the canonical JCS
// array framing, plus the Ed25519 JCS signing/verification parity over
// { action: "enrol.refresh", ... } (clientTime is a signed diagnostic only:
// freshness is the single-use nonce, never a clock comparison — zero
// auth-clock-skew).
import { Buffer } from 'node:buffer';
import { createHmac, randomBytes, sign as edSign, verify as edVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import { validateTrunkRecord } from './records.js';
import { takeTrunkS, type TrunkSInput } from './seq.js';

export const TRUNK_REFRESH_NONCE_VERSION = 'wet-2.2/refresh-nonce/v1';
export const TRUNK_REFRESH_NONCE_TTL_MS = 60_000;

const UNESCAPED_ASCII = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const REFRESH_NONCE_SHAPE = /^([A-Za-z0-9_-]{22})\.(\d+)\.([A-Za-z0-9_-]{43})$/;

const jcsBytesOf = (value: unknown): Buffer => Buffer.from(jcsCanonicalize(value), 'utf8');

/** §6 WET-2.2: the family of a clientVersion is everything before its first dot (h2a/0.27.0 → h2a/0). */
export function trunkClientFamily(clientVersion: string): string {
  const dot = clientVersion.indexOf('.');
  return dot === -1 ? clientVersion : clientVersion.slice(0, dot);
}

/**
 * Clauses 23 and 25: the enrolment and refresh routes are non-browser. Any
 * Cookie or Origin header (present but empty included) refuses with 400
 * non-browser-header-forbidden.
 */
export function trunkNonBrowserHeaderViolation(
  headers: Record<string, string>,
): 'non-browser-header-forbidden' | null {
  for (const name of Object.keys(headers)) {
    const key = name.toLowerCase();
    if (key === 'cookie' || key === 'origin') return 'non-browser-header-forbidden';
  }
  return null;
}

export type TrunkRecordBuild =
  | { ok: true; record: Record<string, unknown> }
  | { ok: false; code: string };

const buildRecord = (record: Record<string, unknown>): TrunkRecordBuild => {
  const check = validateTrunkRecord(record);
  return check.ok ? { ok: true, record } : { ok: false, code: check.code };
};

/** §7.2 enrol.lifecycle: the four lifecycle kinds; zero reenrol-required kind exists. */
export type TrunkEnrolLifecycleKind =
  | 'expiry-warning'
  | 'step-up-required'
  | 'step-up-cleared'
  | 'hard-expired';

export interface TrunkEnrolLifecycleInput {
  readonly hardExpiresAt: string;
  readonly daysRemaining?: number;
  readonly reason?: string;
}

export function buildTrunkEnrolLifecycle(
  kind: TrunkEnrolLifecycleKind,
  input: TrunkEnrolLifecycleInput,
  s: TrunkSInput,
): TrunkRecordBuild {
  const record: Record<string, unknown> = {
    v: 1,
    t: 'enrol.lifecycle',
    ch: 0,
    s: takeTrunkS(s),
    kind,
    hardExpiresAt: input.hardExpiresAt,
  };
  if (input.daysRemaining !== undefined) record.daysRemaining = input.daysRemaining;
  if (input.reason !== undefined) record.reason = input.reason;
  return buildRecord(record);
}

/** §7.7 Suite 7 / §7.2 ping: optional 22-char probeId echoed verbatim by pong. */
export function buildTrunkPing(s: TrunkSInput, probeId?: string): TrunkRecordBuild {
  const record: Record<string, unknown> = { v: 1, t: 'ping', ch: 0, s: takeTrunkS(s) };
  if (probeId !== undefined) record.probeId = probeId;
  return buildRecord(record);
}

export function buildTrunkPong(s: TrunkSInput, probeId?: string): TrunkRecordBuild {
  const record: Record<string, unknown> = { v: 1, t: 'pong', ch: 0, s: takeTrunkS(s) };
  if (probeId !== undefined) record.probeId = probeId;
  return buildRecord(record);
}

/** The signed core of the clause-25 HTTPS enrolment refresh request. */
export interface TrunkEnrolRefreshCore {
  readonly action: 'enrol.refresh';
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly refreshNonce: string;
  readonly clientMeta: { readonly clientVersion: string; readonly platform: string; readonly arch: string };
  readonly clientTime: string;
}

export function signTrunkEnrolRefresh(privateKey: KeyObject, core: TrunkEnrolRefreshCore): string {
  return edSign(null, jcsBytesOf(core), privateKey).toString('base64');
}

/** The link tuple that seals and binds a refreshNonce. */
export interface TrunkRefreshTuple {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

export interface TrunkRefreshChallenge {
  readonly refreshNonce: string;
  readonly serverTime: string;
  readonly expiresAt: string;
}

export interface TrunkRefreshVerifyRequest extends TrunkRefreshTuple {
  readonly refreshNonce: string;
  readonly clientMeta: { readonly clientVersion: string; readonly platform: string; readonly arch: string };
  readonly clientTime: string;
  readonly sig: string;
}

export type TrunkRefreshVerify =
  | { ok: true; serverTime: string }
  | { ok: false; code: 'refresh-nonce-invalid' | 'refresh-bad-signature' };

export interface TrunkRefreshVerifierOptions {
  readonly refreshNonceKey: Uint8Array;
  readonly now?: () => Date;
  readonly ttlMs?: number;
}

export interface TrunkRefreshVerifier {
  issueChallenge(tuple: TrunkRefreshTuple): TrunkRefreshChallenge;
  verify(request: TrunkRefreshVerifyRequest, publicKey: KeyObject): TrunkRefreshVerify;
}

const isValidClientMeta = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const meta = value as Record<string, unknown>;
  return (
    Object.keys(meta).length === 3
    && typeof meta.clientVersion === 'string'
    && typeof meta.platform === 'string'
    && typeof meta.arch === 'string'
    && [meta.clientVersion, meta.platform, meta.arch].every(
      (part) => part.length <= 32 && UNESCAPED_ASCII.test(part),
    )
  );
};

const isIsoInstant = (value: unknown): boolean =>
  typeof value === 'string' && value.length <= 24 && ISO_INSTANT.test(value);

/**
 * Clause 25 verifier port: `issueChallenge` seals
 * `<id22>.<issuedAtSec>.<hmac43>` with HMAC-SHA256 over the UTF-8 bytes of
 * the JCS array [version, meshId, endpoint, tenantId, enrolmentRef, nodeId,
 * id, issuedAtSec]; `verify` recomputes the seal and the TTL first (zero
 * write), then the Ed25519 signature over the JCS core, and only then
 * commits the nonce to the single-use set — a replayed nonce fails with
 * refresh-nonce-invalid and a bad signature with refresh-bad-signature
 * (never a lockout: a later valid proof with a fresh challenge passes).
 */
export function createTrunkRefreshVerifier(options: TrunkRefreshVerifierOptions): TrunkRefreshVerifier {
  const ttlMs = options.ttlMs ?? TRUNK_REFRESH_NONCE_TTL_MS;
  const now = options.now ?? (() => new Date());
  const key = Buffer.from(options.refreshNonceKey);
  // Single-use nonce ids committed by verified proofs, swept past expiry.
  const consumed = new Map<string, number>();

  const sealTag = (tuple: TrunkRefreshTuple, id: string, issuedAtSec: number): string =>
    createHmac('sha256', key)
      .update(
        jcsBytesOf([
          TRUNK_REFRESH_NONCE_VERSION,
          tuple.meshId,
          tuple.endpoint,
          tuple.tenantId,
          tuple.enrolmentRef,
          tuple.nodeId,
          id,
          issuedAtSec,
        ]),
      )
      .digest('base64url');

  return {
    issueChallenge(tuple) {
      const issuedAtMs = now().getTime();
      const issuedAtSec = Math.floor(issuedAtMs / 1000);
      const id = randomBytes(16).toString('base64url');
      return {
        refreshNonce: `${id}.${issuedAtSec}.${sealTag(tuple, id, issuedAtSec)}`,
        serverTime: new Date(issuedAtMs).toISOString(),
        expiresAt: new Date(issuedAtMs + ttlMs).toISOString(),
      };
    },

    verify(request, publicKey) {
      // 1. Nonce seal, tuple binding and TTL, before any state change.
      const match = REFRESH_NONCE_SHAPE.exec(request.refreshNonce);
      if (match === null) return { ok: false, code: 'refresh-nonce-invalid' };
      const id = match[1] as string;
      const issuedAtSec = Number(match[2]);
      if (!Number.isSafeInteger(issuedAtSec)) return { ok: false, code: 'refresh-nonce-invalid' };
      if (sealTag(request, id, issuedAtSec) !== (match[3] as string)) {
        return { ok: false, code: 'refresh-nonce-invalid' };
      }
      const expiresAtMs = issuedAtSec * 1000 + ttlMs;
      if (now().getTime() > expiresAtMs) return { ok: false, code: 'refresh-nonce-invalid' };
      // 2. Signature over the JCS core. An out-of-bounds clientMeta tuple or
      // a non-instant clientTime is not a well-formed proof and is refused
      // with the proof-invalid class.
      if (!isValidClientMeta(request.clientMeta) || !isIsoInstant(request.clientTime)) {
        return { ok: false, code: 'refresh-bad-signature' };
      }
      const core: TrunkEnrolRefreshCore = {
        action: 'enrol.refresh',
        meshId: request.meshId,
        endpoint: request.endpoint,
        tenantId: request.tenantId,
        enrolmentRef: request.enrolmentRef,
        nodeId: request.nodeId,
        refreshNonce: request.refreshNonce,
        clientMeta: request.clientMeta,
        clientTime: request.clientTime,
      };
      let signatureValid = false;
      try {
        signatureValid = edVerify(
          null,
          jcsBytesOf(core),
          publicKey,
          Buffer.from(request.sig, 'base64'),
        );
      } catch {
        signatureValid = false;
      }
      if (!signatureValid) return { ok: false, code: 'refresh-bad-signature' };
      // 3. Single use inside the commit window: a nonce committed by an
      // earlier proof never verifies again.
      if (consumed.has(id)) return { ok: false, code: 'refresh-nonce-invalid' };
      const nowMs = now().getTime();
      consumed.set(id, expiresAtMs);
      for (const [nonceId, expiry] of consumed) {
        if (expiry < nowMs) consumed.delete(nonceId);
      }
      return { ok: true, serverTime: new Date(nowMs).toISOString() };
    },
  };
}
