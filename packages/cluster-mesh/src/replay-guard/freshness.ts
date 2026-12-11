import { createHash } from 'node:crypto';
import type { ResolvedReplayPolicy, VerifiedReplayProof } from './contract.js';

// Pure freshness and proof-shape rules (design §3.4), shared by the
// PostgreSQL guard and the RG3 boundary tests.

/** Fixed-size digest of an identifier; raw values are never stored. */
export const digestReplayIdentifier = (kind: 'principal' | 'nonce', value: string): string =>
  createHash('sha256').update(`${kind}:${value}`, 'utf8').digest('hex');

export type ReplayFreshness = 'fresh' | 'expired' | 'future';

/** Freshness against authoritative (database) time, ±window inclusive. */
export const evaluateReplayFreshness = (input: {
  readonly signedAtMs: number;
  readonly nowMs: number;
  readonly windowMs: number;
}): ReplayFreshness => {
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
  return typeof proof.signedAtIso === 'string' && Number.isFinite(Date.parse(proof.signedAtIso));
};
