// CM-VAULT V0 qualification policy (owner rulings 2026-12-10): security
// behaviours are configurable policies with safe defaults, never fixed
// rules and never fabrications. Locked startup and a required witness are
// the defaults; any downgrade needs ORK authorization plus fresh human 2FA.

export interface VaultQualificationPolicy {
  readonly startupMode: 'locked' | 'unattended';
  readonly witnessMode: 'required' | 'local-custody';
}

/** Safe defaults: locked at startup, witness required. */
export const DEFAULT_VAULT_QUALIFICATION_POLICY: VaultQualificationPolicy = Object.freeze({
  startupMode: 'locked', witnessMode: 'required',
});

/** Evidence required before a non-default mode is even configured. */
export interface VaultPolicyAuthorization {
  readonly orkAuthorized: boolean;
  readonly humanTwoFactor: boolean;
}

export type VaultPolicyResolution =
  | { readonly ok: true; readonly policy: VaultQualificationPolicy }
  | { readonly ok: false; readonly code: 'POLICY_INVALID' | 'POLICY_AUTHORIZATION_REQUIRED'; readonly reason: string };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const authorizedForDowngrade = (value: unknown): boolean =>
  isRecord(value) && value.orkAuthorized === true && value.humanTwoFactor === true;

/** Resolve a configurable policy over the safe defaults. Unknown values
 * refuse instead of inventing a mode. */
export function resolveVaultQualificationPolicy(input?: unknown): VaultPolicyResolution {
  if (input === undefined) return { ok: true, policy: DEFAULT_VAULT_QUALIFICATION_POLICY };
  if (!isRecord(input) || !Object.keys(input).every((key) =>
    key === 'startupMode' || key === 'witnessMode' || key === 'authorization')) {
    return { ok: false, code: 'POLICY_INVALID', reason: 'policy input is not a closed record' };
  }
  const startupMode = input.startupMode === undefined ? 'locked' : input.startupMode;
  const witnessMode = input.witnessMode === undefined ? 'required' : input.witnessMode;
  if ((startupMode !== 'locked' && startupMode !== 'unattended') ||
    (witnessMode !== 'required' && witnessMode !== 'local-custody')) {
    return { ok: false, code: 'POLICY_INVALID', reason: 'unknown startup or witness mode' };
  }
  if ((startupMode === 'unattended' || witnessMode === 'local-custody') &&
    !authorizedForDowngrade(input.authorization)) {
    return { ok: false, code: 'POLICY_AUTHORIZATION_REQUIRED', reason: 'non-default mode requires ORK authorization and human 2FA' };
  }
  return { ok: true, policy: { startupMode, witnessMode } };
}
