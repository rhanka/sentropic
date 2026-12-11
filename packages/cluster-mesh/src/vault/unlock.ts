// CM-VAULT V0 unlock proof qualification (design r3 section 5.3, r4
// section 2): a silent authentication (step-up) assertion is never an
// encryption-key release. Only a release bound to vault, host generation,
// daemon identity, fresh challenge, purpose and expiry, carrying released
// key material delivered directly to the authenticated daemon, can unlock.
// The `auth-hono` extension that must produce such a release does not exist
// yet; no endpoint is assumed here, its contract is specified in the V0
// qualification report instead.
import type { VaultQualificationPolicy } from './policy.js';

/** Unlock proof kinds. Authentication assertions unlock nothing. */
export type VaultUnlockProof =
  | { readonly kind: 'step-up-assertion'; readonly subjectId: string; readonly challenge: string; readonly purpose: string; readonly expiresAt: string }
  | { readonly kind: 'online-release'; readonly vaultId: string; readonly hostGeneration: number; readonly daemonIdentity: string; readonly challenge: string; readonly purpose: string; readonly authorizationDigest: string; readonly expiresAt: string; readonly releaseKeyPresent: boolean }
  | { readonly kind: 'unattended-grant'; readonly vaultId: string; readonly hostGeneration: number; readonly daemonIdentity: string; readonly orkAuthorized: boolean; readonly expiresAt: string };

export interface VaultUnlockContext {
  readonly policy: VaultQualificationPolicy;
  readonly vaultId: string;
  readonly hostGeneration: number;
  readonly daemonIdentity: string;
  readonly challenge: string;
  readonly purpose: string;
  readonly now: string;
}

export type VaultUnlockVerdict =
  | { readonly ok: true; readonly method: 'online-release' | 'unattended' }
  | { readonly ok: false; readonly code: 'SILENT_PROOF_CANNOT_UNLOCK' | 'RELEASE_KEY_ABSENT' | 'UNLOCK_BINDING_MISMATCH' | 'UNLOCK_EXPIRED' | 'UNATTENDED_NOT_AUTHORIZED' | 'UNLOCK_PROOF_INVALID'; readonly reason: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const unexpired = (expiresAt: unknown, now: string): boolean =>
  isNonEmptyString(expiresAt) && Date.parse(expiresAt) > Date.parse(now);

/** Evaluate one unlock proof against the exact binding of this challenge. */
export function evaluateVaultUnlockProof(proof: unknown, context: VaultUnlockContext): VaultUnlockVerdict {
  if (!isRecord(proof) || !isNonEmptyString(proof.kind)) {
    return { ok: false, code: 'UNLOCK_PROOF_INVALID', reason: 'unlock proof is missing or malformed' };
  }
  if (proof.kind === 'step-up-assertion') {
    return { ok: false, code: 'SILENT_PROOF_CANNOT_UNLOCK', reason: 'an authentication assertion is not a key release' };
  }
  if (proof.kind === 'online-release') {
    if (!isNonEmptyString(proof.vaultId) || !isNonEmptyString(proof.daemonIdentity) ||
      !isNonEmptyString(proof.challenge) || !isNonEmptyString(proof.purpose) ||
      typeof proof.hostGeneration !== 'number' || !Number.isInteger(proof.hostGeneration) ||
      typeof proof.authorizationDigest !== 'string' || !DIGEST.test(proof.authorizationDigest) ||
      !isBoolean(proof.releaseKeyPresent)) {
      return { ok: false, code: 'UNLOCK_PROOF_INVALID', reason: 'online-release proof is malformed' };
    }
    if (proof.releaseKeyPresent !== true) {
      return { ok: false, code: 'RELEASE_KEY_ABSENT', reason: 'no release key material was released to the daemon' };
    }
    if (proof.vaultId !== context.vaultId || proof.hostGeneration !== context.hostGeneration ||
      proof.daemonIdentity !== context.daemonIdentity || proof.challenge !== context.challenge ||
      proof.purpose !== context.purpose) {
      return { ok: false, code: 'UNLOCK_BINDING_MISMATCH', reason: 'release is not bound to this vault, generation, daemon, challenge and purpose' };
    }
    if (!unexpired(proof.expiresAt, context.now)) {
      return { ok: false, code: 'UNLOCK_EXPIRED', reason: 'the release authorization has expired' };
    }
    return { ok: true, method: 'online-release' };
  }
  if (proof.kind === 'unattended-grant') {
    if (context.policy.startupMode !== 'unattended' || proof.orkAuthorized !== true) {
      return { ok: false, code: 'UNATTENDED_NOT_AUTHORIZED', reason: 'unattended unlock requires an unattended policy and an ORK-authorized grant' };
    }
    if (proof.vaultId !== context.vaultId || proof.hostGeneration !== context.hostGeneration ||
      proof.daemonIdentity !== context.daemonIdentity) {
      return { ok: false, code: 'UNLOCK_BINDING_MISMATCH', reason: 'grant is not bound to this vault, generation and daemon' };
    }
    if (!unexpired(proof.expiresAt, context.now)) {
      return { ok: false, code: 'UNLOCK_EXPIRED', reason: 'the unattended grant has expired' };
    }
    return { ok: true, method: 'unattended' };
  }
  return { ok: false, code: 'UNLOCK_PROOF_INVALID', reason: 'unknown unlock proof kind' };
}
