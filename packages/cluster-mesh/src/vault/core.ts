// CM-VAULT V1a core human vault, first slice (design r3 sections 3.4, 5.1
// and 5.3; erratum r4 sections 3-4). Pure fail-closed predicates and
// count/length state transitions only: no daemon endpoint, no storage, no
// encryption envelope, no witness (V1b) and no trusted UI or key release
// (V1c) live here. Secret values never appear in this module; secrets are
// referenced by name or size fact only.
import { resolveVaultQualificationPolicy } from './policy.js';

/** Plain records only: an inherited prototype could smuggle keys past the
 * closed key sets, so any other prototype refuses as malformed. */
const isRecord = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

/** The same plain-record guard for the V1a container format, so a smuggled
 * prototype can never bypass a closed key set on either side. */
export const isVaultPlainRecord = isRecord;

/** Initial lock state of the single instance unlock domain. */
export interface VaultStartupState {
  readonly locked: boolean;
  readonly startupMode: 'locked' | 'unattended';
  readonly unlockDomain: 'instance';
}

export type VaultStartupResolution =
  | { readonly ok: true; readonly state: VaultStartupState }
  | { readonly ok: false; readonly code: 'STARTUP_INVALID' | 'STARTUP_AUTHORIZATION_REQUIRED'; readonly reason: string };

const STARTUP_KEYS = new Set(['policy', 'authorization', 'keyringPresent']);
const POLICY_KEYS = new Set(['startupMode', 'witnessMode']);

/** Resolve the startup lock state for one vault instance. Locking at
 * startup is configurable (owner ruling 5); the default is LOCKED, and a
 * desktop keyring present on the host never unlocks by itself. The
 * unattended alternative delegates to the V0 policy resolver, so it
 * requires ORK authorization plus fresh human 2FA and unknown modes
 * refuse instead of inventing one. */
export function resolveVaultStartupState(input?: unknown): VaultStartupResolution {
  if (input === undefined) {
    return { ok: true, state: { locked: true, startupMode: 'locked', unlockDomain: 'instance' } };
  }
  if (!isRecord(input) || !Object.keys(input).every((key) => STARTUP_KEYS.has(key))) {
    return { ok: false, code: 'STARTUP_INVALID', reason: 'startup input is not a closed record' };
  }
  if (input.keyringPresent !== undefined && typeof input.keyringPresent !== 'boolean') {
    return { ok: false, code: 'STARTUP_INVALID', reason: 'keyringPresent must be a boolean' };
  }
  let policyInput: Record<string, unknown> = {};
  if (input.policy !== undefined) {
    if (!isRecord(input.policy) || !Object.keys(input.policy).every((key) => POLICY_KEYS.has(key))) {
      return { ok: false, code: 'STARTUP_INVALID', reason: 'policy input is not a closed record' };
    }
    policyInput = input.policy;
  }
  const resolved = resolveVaultQualificationPolicy({
    startupMode: policyInput.startupMode, witnessMode: policyInput.witnessMode,
    authorization: input.authorization,
  });
  if (!resolved.ok) {
    return {
      ok: false,
      code: resolved.code === 'POLICY_AUTHORIZATION_REQUIRED' ? 'STARTUP_AUTHORIZATION_REQUIRED' : 'STARTUP_INVALID',
      reason: resolved.reason,
    };
  }
  return {
    ok: true,
    state: {
      locked: resolved.policy.startupMode !== 'unattended',
      startupMode: resolved.policy.startupMode, unlockDomain: 'instance',
    },
  };
}

/** The one cryptographic unlock configuration of a V1 vault instance. */
export interface VaultUnlockConfiguration {
  readonly unlockDomain: 'instance';
  readonly cryptographicIsolationByScope: false;
}

export type VaultUnlockConfigurationResolution =
  | { readonly ok: true; readonly configuration: VaultUnlockConfiguration }
  | { readonly ok: false; readonly code: 'SCOPE_UNLOCK_REFUSED' | 'UNLOCK_CONFIG_INVALID'; readonly reason: string };

const SCOPE_UNLOCK_KEYS = new Set([
  'scopeUnlock', 'scopes', 'perScopeUnlock', 'workspaceUnlock', 'projectUnlock',
  'secretUnlock', 'scopeStartupMode', 'unlockByScope',
]);
const SCOPE_DOMAINS = new Set(['scope', 'per-scope', 'scope-specific']);
const ESCALATION_MODES = new Set(['single-operation', 'bounded-lease', 'operation-set']);
const UNLOCK_CONFIG_KEYS = new Set(['unlockDomain', 'scopeEscalation']);
/** Closed key set of one scope escalation. Bounded-lease parameters are
 * deferred, so any other key refuses instead of riding along unvalidated. */
const ESCALATION_KEYS = new Set(['scope', 'mode']);
/** Escalation keys that would smuggle a per-scope unlock back in. */
const ESCALATION_UNLOCK_KEYS = new Set([...SCOPE_UNLOCK_KEYS, 'unlock', 'startupMode', 'unlockDomain']);

/** Validate unlock-domain configuration. V1 has exactly one cryptographic
 * unlock domain per vault instance, protected by one VMK (erratum r4
 * section 3): independent scope-specific unlocking is deferred until
 * separate domain keys exist, so any scope-specific unlock configuration
 * is refused rather than pretended. Scope-specific ESCALATION stays
 * supported and never implies cryptographic isolation inside the already
 * unlocked instance domain (`cryptographicIsolationByScope` is always
 * false). Unknown shapes refuse instead of inventing a domain. */
export function validateVaultUnlockConfiguration(input?: unknown): VaultUnlockConfigurationResolution {
  const accepted: VaultUnlockConfigurationResolution = {
    ok: true, configuration: { unlockDomain: 'instance', cryptographicIsolationByScope: false },
  };
  if (input === undefined) return accepted;
  if (!isRecord(input)) {
    return { ok: false, code: 'UNLOCK_CONFIG_INVALID', reason: 'unlock configuration is not a closed record' };
  }
  if (Object.keys(input).some((key) => SCOPE_UNLOCK_KEYS.has(key)) ||
    (typeof input.unlockDomain === 'string' && SCOPE_DOMAINS.has(input.unlockDomain))) {
    return {
      ok: false, code: 'SCOPE_UNLOCK_REFUSED',
      reason: 'V1 has one instance unlock domain; independent scope-specific unlocking is not implemented',
    };
  }
  if (!Object.keys(input).every((key) => UNLOCK_CONFIG_KEYS.has(key)) ||
    (input.unlockDomain !== undefined && input.unlockDomain !== 'instance')) {
    return { ok: false, code: 'UNLOCK_CONFIG_INVALID', reason: 'unknown unlock domain or configuration key' };
  }
  if (input.scopeEscalation !== undefined) {
    const escalation = input.scopeEscalation;
    if (!isRecord(escalation) || !Object.keys(escalation).every((key) => ESCALATION_KEYS.has(key))) {
      if (isRecord(escalation) && Object.keys(escalation).some((key) => ESCALATION_UNLOCK_KEYS.has(key))) {
        return {
          ok: false, code: 'SCOPE_UNLOCK_REFUSED',
          reason: 'scope escalation carries a per-scope unlock parameter; V1 has one instance unlock domain',
        };
      }
      return { ok: false, code: 'UNLOCK_CONFIG_INVALID', reason: 'scope escalation is not a closed record' };
    }
    if (typeof escalation.scope !== 'string' || escalation.scope.length === 0 ||
      typeof escalation.mode !== 'string' || !ESCALATION_MODES.has(escalation.mode)) {
      return { ok: false, code: 'UNLOCK_CONFIG_INVALID', reason: 'scope escalation must name a scope and a known mode' };
    }
  }
  return accepted;
}

/** V1 storage ceilings (erratum r4 section 3). */
export const VAULT_MAX_SECRET_VALUE_BYTES = 16 * 1024;
export const VAULT_MAX_WALLETS = 32;
export const VAULT_MAX_RETAINED_VERSIONS = 512;
export const VAULT_MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

/** Count-only vault state: wallet names and sizes, never secret values. */
export interface VaultCoreState {
  readonly wallets: readonly string[];
  readonly retainedVersions: number;
  readonly snapshotBytes: number;
}

export const EMPTY_VAULT_CORE_STATE: VaultCoreState = Object.freeze({
  wallets: Object.freeze([]), retainedVersions: 0, snapshotBytes: 0,
});

export type VaultMutationRefusalCode =
  | 'SECRET_VALUE_TOO_LARGE' | 'WALLET_LIMIT_EXCEEDED' | 'VERSION_LIMIT_EXCEEDED'
  | 'SNAPSHOT_TOO_LARGE' | 'MUTATION_INVALID';

export type VaultMutationApplication =
  | { readonly ok: true; readonly state: VaultCoreState }
  | { readonly ok: false; readonly code: VaultMutationRefusalCode; readonly reason: string; readonly state: VaultCoreState };

const MUTATION_KEYS = new Set(['addWallet', 'addRetainedVersions', 'addSnapshotBytes', 'secretValueBytes']);
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** A prior state is trusted only inside every V1 ceiling: a corrupt state
 * read back from unvalidated storage refuses as malformed instead of being
 * stamped valid by a mutation that omits the matching add. */
const isCoreState = (value: unknown): value is VaultCoreState =>
  isRecord(value) && Array.isArray(value.wallets) &&
  value.wallets.length <= VAULT_MAX_WALLETS &&
  value.wallets.every((wallet) => typeof wallet === 'string' && wallet.length > 0) &&
  new Set(value.wallets).size === value.wallets.length &&
  isCount(value.retainedVersions) && value.retainedVersions <= VAULT_MAX_RETAINED_VERSIONS &&
  isCount(value.snapshotBytes) && value.snapshotBytes <= VAULT_MAX_SNAPSHOT_BYTES;

/** Apply one mutation only if every V1 ceiling still holds afterwards.
 * Limits are enforced independently BEFORE committing (erratum section
 * 3): an oversized or malformed mutation is refused whole, the returned
 * state is the unchanged prior state, and no partial write is observable.
 * A valid mutation returns a new immutable state; the input is never
 * mutated. `secretValueBytes` is a size fact about the proposed value;
 * the value itself never enters this module. */
export function applyVaultMutationChecked(state: VaultCoreState, mutation: unknown): VaultMutationApplication {
  const refuse = (code: VaultMutationRefusalCode, reason: string): VaultMutationApplication =>
    ({ ok: false, code, reason, state });
  if (!isCoreState(state) || !isRecord(mutation) ||
    !Object.keys(mutation).every((key) => MUTATION_KEYS.has(key))) {
    return refuse('MUTATION_INVALID', 'state or mutation is not a closed record');
  }
  const addWallet = mutation.addWallet;
  const addRetainedVersions = mutation.addRetainedVersions === undefined ? 0 : mutation.addRetainedVersions;
  const addSnapshotBytes = mutation.addSnapshotBytes === undefined ? 0 : mutation.addSnapshotBytes;
  if ((addWallet !== undefined && (typeof addWallet !== 'string' || addWallet.length === 0 ||
      state.wallets.includes(addWallet))) ||
    !isCount(addRetainedVersions) || !isCount(addSnapshotBytes) ||
    (mutation.secretValueBytes !== undefined && !isCount(mutation.secretValueBytes))) {
    return refuse('MUTATION_INVALID', 'mutation counts, wallet name or secret size fact are malformed');
  }
  if (mutation.secretValueBytes !== undefined && mutation.secretValueBytes > VAULT_MAX_SECRET_VALUE_BYTES) {
    return refuse('SECRET_VALUE_TOO_LARGE', 'individual secret value exceeds the 16 KiB ceiling');
  }
  if (addWallet !== undefined && state.wallets.length + 1 > VAULT_MAX_WALLETS) {
    return refuse('WALLET_LIMIT_EXCEEDED', 'wallet count exceeds the per-vault ceiling');
  }
  if (addRetainedVersions > VAULT_MAX_RETAINED_VERSIONS - state.retainedVersions) {
    return refuse('VERSION_LIMIT_EXCEEDED', 'retained secret versions exceed the per-vault ceiling');
  }
  if (addSnapshotBytes > VAULT_MAX_SNAPSHOT_BYTES - state.snapshotBytes) {
    return refuse('SNAPSHOT_TOO_LARGE', 'complete encrypted state snapshot exceeds the 16 MiB ceiling');
  }
  return {
    ok: true,
    state: Object.freeze({
      wallets: Object.freeze(addWallet === undefined ? [...state.wallets] : [...state.wallets, addWallet]),
      retainedVersions: state.retainedVersions + addRetainedVersions,
      snapshotBytes: state.snapshotBytes + addSnapshotBytes,
    }),
  };
}

/** Fixed padding buckets in bytes (erratum r4 section 3). */
export const VAULT_PADDING_BUCKETS_BYTES = [1024, 4096, 16384, 32768] as const;
/** Authenticated internal length field: 4-byte big-endian payload length. */
export const VAULT_INTERNAL_LENGTH_BYTES = 4;

export type VaultPaddingClassification =
  | { readonly ok: true; readonly bucketBytes: number }
  | { readonly ok: false; readonly code: 'PADDING_LENGTH_INVALID' | 'PADDED_SIZE_EXCEEDED'; readonly reason: string };

/** Classify one payload length against the fixed buckets. The internal
 * length field counts toward the bucket, so a payload of 16381..16384
 * bytes lands in the 32 KiB bucket and anything above the 16 KiB secret
 * ceiling is refused. The classification sizes reveal envelopes, so it
 * exposes the coarse bucket size only: frame and padding arithmetic stays
 * module-private and no exact plaintext length ever leaves this module. */
export function classifyVaultPadding(payloadBytes: unknown): VaultPaddingClassification {
  if (!isCount(payloadBytes)) {
    return { ok: false, code: 'PADDING_LENGTH_INVALID', reason: 'payload length must be a non-negative integer' };
  }
  if (payloadBytes > VAULT_MAX_SECRET_VALUE_BYTES) {
    return { ok: false, code: 'PADDED_SIZE_EXCEEDED', reason: 'payload exceeds the 16 KiB ceiling and the largest bucket' };
  }
  const framedBytes = payloadBytes + VAULT_INTERNAL_LENGTH_BYTES;
  const bucketBytes = VAULT_PADDING_BUCKETS_BYTES.find((bucket) => bucket >= framedBytes);
  if (bucketBytes === undefined) {
    return { ok: false, code: 'PADDED_SIZE_EXCEEDED', reason: 'framed payload exceeds the largest padding bucket' };
  }
  return { ok: true, bucketBytes };
}

export type VaultPaddedPlaintext =
  | { readonly ok: true; readonly padded: Uint8Array }
  | { readonly ok: false; readonly code: 'PADDING_LENGTH_INVALID' | 'PADDED_SIZE_EXCEEDED'; readonly reason: string };

/** Frame payload bytes with the internal length field and zero padding
 * to the classified bucket. Padding happens before encryption in the
 * caller; this module performs no envelope cryptography. */
export function padVaultPlaintext(payload: Uint8Array): VaultPaddedPlaintext {
  if (!(payload instanceof Uint8Array)) {
    return { ok: false, code: 'PADDING_LENGTH_INVALID', reason: 'payload must be bytes' };
  }
  const classified = classifyVaultPadding(payload.length);
  if (!classified.ok) return classified;
  const padded = new Uint8Array(classified.bucketBytes);
  new DataView(padded.buffer).setUint32(0, payload.length);
  padded.set(payload, VAULT_INTERNAL_LENGTH_BYTES);
  return { ok: true, padded };
}

export type VaultUnpaddedPlaintext =
  | { readonly ok: true; readonly payload: Uint8Array }
  | { readonly ok: false; readonly code: 'PADDING_INVALID'; readonly reason: string };

/** Reverse `padVaultPlaintext`: the input must be exactly one bucket, its
 * internal length must fit the frame and classify to that same bucket, and
 * every padding byte must be zero. Any deviation refuses instead of
 * guessing a plaintext; a larger-than-canonical bucket is refused so bucket
 * metadata can never be inflated over the real secret size. */
export function unpadVaultPlaintext(padded: Uint8Array): VaultUnpaddedPlaintext {
  const refuse = (reason: string): VaultUnpaddedPlaintext => ({ ok: false, code: 'PADDING_INVALID', reason });
  if (!(padded instanceof Uint8Array) ||
    !(VAULT_PADDING_BUCKETS_BYTES as readonly number[]).includes(padded.length) ||
    padded.length < VAULT_INTERNAL_LENGTH_BYTES) {
    return refuse('padded input is not exactly one padding bucket');
  }
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  const payloadBytes = view.getUint32(0);
  if (payloadBytes > VAULT_MAX_SECRET_VALUE_BYTES ||
    VAULT_INTERNAL_LENGTH_BYTES + payloadBytes > padded.length) {
    return refuse('internal length field does not fit the bucket');
  }
  const classified = classifyVaultPadding(payloadBytes);
  if (!classified.ok || classified.bucketBytes !== padded.length) {
    return refuse('padded input is not the canonical smallest bucket for its payload');
  }
  // Constant-time padding proof: every byte of the bucket is inspected, so
  // execution time depends on the public bucket size only and never on the
  // payload length or on where a non-zero byte sits.
  let nonZeroPadding = 0;
  for (let index = 0; index < padded.length; index += 1) {
    const paddingMask = index >= VAULT_INTERNAL_LENGTH_BYTES + payloadBytes ? 0xff : 0x00;
    nonZeroPadding |= padded[index] & paddingMask;
  }
  if (nonZeroPadding !== 0) {
    return refuse('padding bytes are not all zero');
  }
  return { ok: true, payload: padded.slice(VAULT_INTERNAL_LENGTH_BYTES, VAULT_INTERNAL_LENGTH_BYTES + payloadBytes) };
}
