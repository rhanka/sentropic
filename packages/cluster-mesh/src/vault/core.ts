// CM-VAULT V1a core human vault, first slice (design r3 sections 3.4, 5.1
// and 5.3; erratum r4 sections 3-4). Pure fail-closed predicates and
// count/length state transitions only: no daemon endpoint, no storage, no
// encryption envelope, no witness (V1b) and no trusted UI or key release
// (V1c) live here. Secret values never appear in this module; secrets are
// referenced by name or size fact only.
import { resolveVaultQualificationPolicy } from './policy.js';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
