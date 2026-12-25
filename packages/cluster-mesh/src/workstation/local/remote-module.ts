import { findProgram, STOP_GRACE_MS, type ModuleSpec } from './module-process.js';
import { automaticStopReason, disarmRemote, previousRemoteConfigDir, readRemoteSetting, stopCleanup, type RemoteEnvironment } from './remote-setting.js';
import { LocalRefusal } from './server.js';

export const REMOTE_PAUSED = 20;
export const REMOTE_STANDBY = 21;

const FORWARD = /^(?:HOME|USER|LOGNAME|PATH|SHELL|TZ|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+|H2A_REMOTE_(CONTROL|OFF)|SENTROPIC_WORKSTATION_NAME)$/;

/** Also reach an interactive worker that was already serving when the owner opted in. */
export async function disableRemoteModule(env: RemoteEnvironment, stopOwned?: () => Promise<void>): Promise<void> {
  const { runnerMayBeRunning, readRemoteRunnerRecord } = await import('./h2a/runtime/remote-agent/runner-control.js');
  let original;
  let choice;
  let cleanup;
  try {
    choice = disarmRemote(env);
    cleanup = stopCleanup(env);
    if (choice) original = readRemoteRunnerRecord({ env, configDir: choice.configDir });
  } finally { await stopOwned?.(); }
  if (!choice) {
    const configDir = previousRemoteConfigDir(env);
    if (runnerMayBeRunning({ env }) || (configDir && runnerMayBeRunning({ env, configDir }))) {
      throw new LocalRefusal('remote-stop-unconfirmed');
    }
    cleanup();
    return;
  }
  const { stopDetachedRunner } = await import('./h2a/runtime/remote-agent/runner-detached.js');
  const address = { root: choice.root, configDir: choice.configDir, env };
  const { disableRemoteControlServing } = await import('./h2a/runtime/remote-agent/serving-state.js');
  const current = readRemoteRunnerRecord(address);
  if (current && (current.runnerId !== original?.runnerId || current.pid !== original.pid)) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  let latched = false;
  try { disableRemoteControlServing(choice.root, Date.now(), 'down'); latched = true; }
  catch { /* A storage fault must not prevent the live stop. */ }
  const result = await stopDetachedRunner({ ...address, reason: 'down', expectedRunner: original ?? null });
  if (choice.unconfirmed || !latched || result.revokedShares === undefined ||
      (result.response?.ok === false && result.response.reason === 'handler-failed') ||
      (!result.stopped && runnerMayBeRunning(address))) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  cleanup();
}

/** The user service owns the actual worker, including its IPC pipe and stop signal. */
export function remoteModule(env: RemoteEnvironment): ModuleSpec {
  function pauseReason(): string | undefined {
    try {
      const choice = readRemoteSetting(env);
      return choice ? automaticStopReason(choice.root, env) : 'remote-disabled';
    } catch { return 'remote-setting-invalid'; }
  }
  return {
    name: 'remote', serving: 'signal', stopGraceMs: STOP_GRACE_MS, openingGraceMs: STOP_GRACE_MS,
    pauseReason,
    launch() {
      const choice = readRemoteSetting(env);
      if (!choice) throw new LocalRefusal('remote-disabled');
      // A distinct entry ensures an older installation cannot fall through to interactive up.
      const host = findProgram('h2a', env.PATH);
      if (!host) throw new LocalRefusal('remote-host-missing');
      return {
        command: process.execPath, args: [host, 'remote', '__auto-start'],
        env: {
          ...Object.fromEntries(Object.entries(env).filter(([key]) => FORWARD.test(key))),
          H2A_REMOTE_RUNNER_WORKER: '1', SENTROPIC_REMOTE_START: choice.id,
        },
      };
    },
    async afterExit(_signal, reason) {
      if (pauseReason() || reason === `exit-${REMOTE_PAUSED}`) return 'paused';
      return reason === `exit-${REMOTE_STANDBY}` ? 'standby' : 'restart';
    },
  };
}
