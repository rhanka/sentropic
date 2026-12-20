/**
 * Default-on remote control flag resolver (`H2A_REMOTE_CONTROL`, `H2A_REMOTE_OFF`).
 *
 * Owner rule (Remote V6): unset, empty, or `1` => ON.
 * Explicit disable (`0`, `false`, `off`, `no`, `disabled`) or unknown value => OFF.
 * `H2A_REMOTE_OFF` (truthy) and an active local kill flag ALWAYS win (OFF).
 */
export const REMOTE_CONTROL_ENV = 'H2A_REMOTE_CONTROL' as const;
export const REMOTE_CONTROL_OFF_ENV = 'H2A_REMOTE_OFF' as const;
export const REMOTE_CONTROL_DISABLED_REASON = 'remote-control-disabled' as const;
export const REMOTE_CONTROL_DISABLED_MESSAGE =
  'remote control is disabled; site-side passkey approval is the human boundary' as const;

const EXPLICIT_OFF = new Set(['0', 'false', 'off', 'no', 'disabled']);

export function isRemoteControlKilledByEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[REMOTE_CONTROL_OFF_ENV];
  if (raw === undefined) return false;
  const norm = raw.trim().toLowerCase();
  return norm !== '' && norm !== '0' && norm !== 'false';
}

export function resolveRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>>,
  killFlagActive = false,
): boolean {
  if (killFlagActive || isRemoteControlKilledByEnv(env)) return false;
  const raw = env[REMOTE_CONTROL_ENV];
  if (raw === undefined) return true;
  const norm = raw.trim().toLowerCase();
  if (norm === '' || norm === '1') return true;
  if (EXPLICIT_OFF.has(norm)) return false;
  return false;
}

export function assertRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>>,
  killFlagActive = false,
): void {
  if (!resolveRemoteControlEnabled(env, killFlagActive)) {
    throw new Error(REMOTE_CONTROL_DISABLED_MESSAGE);
  }
}
