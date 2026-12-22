/**
 * Remote-control enable flag — delegates directly to the R1 resolver in
 * `@sentropic/cluster-mesh/workstation/consent` (default-on: unset, empty, or
 * `1` => ON; explicit off values `0`, `false`, `off`, `no`, `disabled` or
 * unknown values => OFF; `H2A_REMOTE_OFF` always wins).
 */

import {
  REMOTE_CONTROL_DISABLED_MESSAGE,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_OFF_ENV,
  assertRemoteControlEnabled as assertRemoteControlEnabledCore,
  isRemoteControlKilledByEnv as isRemoteControlKilledByEnvCore,
  resolveRemoteControlEnabled
} from "../../../../consent/index.js";

export {
  REMOTE_CONTROL_ENV,
  REMOTE_CONTROL_OFF_ENV,
  REMOTE_CONTROL_DISABLED_REASON,
  REMOTE_CONTROL_DISABLED_MESSAGE,
  resolveRemoteControlEnabled
};

export function isRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return resolveRemoteControlEnabled(env);
}

export function isRemoteControlKilledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env
): boolean {
  return isRemoteControlKilledByEnvCore(env);
}

export function assertRemoteControlEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  assertRemoteControlEnabledCore(env);
}
