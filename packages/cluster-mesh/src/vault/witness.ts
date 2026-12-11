// CM-VAULT V0 witness rollback qualification (design r3 section 5.5, r4
// section 1): classify local state against the independent witness
// checkpoint. Under the default `required` policy any rollback, divergence,
// stale generation or witness outage refuses protected operations, with no
// automatic downgrade. `local-custody` is an explicitly authorized degraded
// mode that never claims independent rollback protection.
import { authorizedForDowngrade, type VaultPolicyAuthorization, type VaultQualificationPolicy } from './policy.js';

/** One authenticated state checkpoint: epoch, state root and audit head,
 * bound to vault and host generation. */
export interface VaultStateCheckpoint {
  readonly vaultId: string;
  readonly hostGeneration: number;
  readonly epoch: number;
  readonly stateRootDigest: string;
  readonly auditHeadDigest: string;
}

export type VaultCheckpointVerdict =
  | { readonly ok: true; readonly disposition: 'agree' | 'local-custody-unverified' }
  | { readonly ok: false; readonly code: 'ROLLBACK_DETECTED' | 'STATE_DIVERGED' | 'STALE_GENERATION' | 'VAULT_MISMATCH' | 'WITNESS_UNAVAILABLE' | 'UNWITNESSED_COMMIT' | 'DOWNGRADE_UNAUTHORIZED' | 'CHECKPOINT_INVALID'; readonly reason: string };

const DIGEST = /^sha256:[0-9a-f]{64}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

const isCheckpoint = (value: unknown): value is VaultStateCheckpoint =>
  isRecord(value) && isNonEmptyString(value.vaultId) &&
  typeof value.hostGeneration === 'number' && Number.isInteger(value.hostGeneration) && value.hostGeneration >= 1 &&
  typeof value.epoch === 'number' && Number.isInteger(value.epoch) && value.epoch >= 0 &&
  typeof value.stateRootDigest === 'string' && DIGEST.test(value.stateRootDigest) &&
  typeof value.auditHeadDigest === 'string' && DIGEST.test(value.auditHeadDigest);

/** Classify local state against the witness checkpoint. */
export function classifyVaultCheckpoint(input: {
  readonly local: VaultStateCheckpoint;
  readonly witness: VaultStateCheckpoint | undefined;
  readonly policy: VaultQualificationPolicy;
  readonly authorization?: VaultPolicyAuthorization;
}): VaultCheckpointVerdict {
  const { local, witness, policy, authorization } = input;
  if (!isCheckpoint(local) || (witness !== undefined && !isCheckpoint(witness))) {
    return { ok: false, code: 'CHECKPOINT_INVALID', reason: 'checkpoint is malformed' };
  }
  if (policy.witnessMode === 'local-custody' && !authorizedForDowngrade(authorization)) {
    return { ok: false, code: 'DOWNGRADE_UNAUTHORIZED', reason: 'local-custody requires ORK authorization and fresh human 2FA, recorded independently' };
  }
  if (witness === undefined) {
    return policy.witnessMode === 'required'
      ? { ok: false, code: 'WITNESS_UNAVAILABLE', reason: 'witness unavailable: protected operations refuse, no automatic downgrade' }
      : { ok: true, disposition: 'local-custody-unverified' };
  }
  if (local.vaultId !== witness.vaultId) {
    return { ok: false, code: 'VAULT_MISMATCH', reason: 'witness checkpoint belongs to another vault' };
  }
  if (local.hostGeneration !== witness.hostGeneration) {
    return { ok: false, code: 'STALE_GENERATION', reason: 'witness checkpoint is for another host generation' };
  }
  if (local.epoch < witness.epoch) {
    return { ok: false, code: 'ROLLBACK_DETECTED', reason: 'local epoch is behind the witness epoch' };
  }
  if (local.epoch > witness.epoch) {
    return { ok: false, code: 'UNWITNESSED_COMMIT', reason: 'local commit has not been witnessed' };
  }
  if (local.stateRootDigest !== witness.stateRootDigest || local.auditHeadDigest !== witness.auditHeadDigest) {
    return { ok: false, code: 'STATE_DIVERGED', reason: 'local and witness digests diverge at the same epoch' };
  }
  return { ok: true, disposition: policy.witnessMode === 'required' ? 'agree' : 'local-custody-unverified' };
}
