import { createHash } from 'node:crypto';
import type { ResolvedReplayPolicy, VerifiedReplayProof } from './contract.js';

// Pure freshness and proof-shape rules (design §3.4), shared by the
// PostgreSQL guard and the RG3 boundary tests.

/** Fixed-size digest of an identifier; raw values are never stored. */
export const digestReplayIdentifier = (kind: 'principal' | 'nonce', value: string): string =>
  createHash('sha256').update(`${kind}:${value}`, 'utf8').digest('hex');

export type ReplayFreshness = 'fresh' | 'expired' | 'future';

const CANONICAL_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{3}))?Z$/;

/**
 * Strict canonical UTC parsing: `YYYY-MM-DDTHH:mm:ss(.sss)Z` only, with a
 * component round-trip so overflow dates cannot roll over. Returns the
 * epoch milliseconds, or undefined for any non-canonical representation.
 */
export const parseCanonicalReplayTimestampMs = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined;
  const match = CANONICAL_UTC_RE.exec(value);
  if (!match) return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return undefined;
  const date = new Date(ms);
  const components = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()];
  const expected = match.slice(1, 7).map((part) => Number(part));
  if (components.some((component, i) => component !== expected[i])) return undefined;
  return ms;
};

/** Freshness against authoritative (database) time, ±window inclusive. */
export const evaluateReplayFreshness = (input: {
  readonly signedAtMs: number;
  readonly nowMs: number;
  readonly windowMs: number;
}): ReplayFreshness => {
  if (!Number.isFinite(input.signedAtMs) || !Number.isFinite(input.nowMs) || !Number.isFinite(input.windowMs)) {
    return 'expired';
  }
  if (input.nowMs > input.signedAtMs + input.windowMs) return 'expired';
  if (input.nowMs < input.signedAtMs - input.windowMs) return 'future';
  return 'fresh';
};

/** Expiry from the signed acceptance deadline, never a fixed post-consume TTL. */
export const replayExpiresAtMs = (signedAtMs: number, policy: ResolvedReplayPolicy): number =>
  signedAtMs + policy.windowMs + policy.safetyMarginMs;

export const isValidVerifiedReplayProof = (
  proof: VerifiedReplayProof,
  policy: ResolvedReplayPolicy,
): boolean => {
  if (!proof || typeof proof !== 'object') return false;
  const fields = [proof.tenantId, proof.meshId, proof.domain, proof.principalId, proof.nonceId];
  if (fields.some((v) => typeof v !== 'string' || v.length === 0 || v.length > policy.maxIdentifierLength)) return false;
  if (proof.domain !== policy.domain) return false;
  return parseCanonicalReplayTimestampMs(proof.signedAtIso) !== undefined;
};
