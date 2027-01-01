import { findProgram, STOP_GRACE_MS, type ModuleSpec } from './module-process.js';
import { automaticStopReason, disarmRemote, readRemoteSetting, type RemoteEnvironment } from './remote-setting.js';
import { LocalRefusal } from './server.js';

export const REMOTE_PAUSED = 20;
export const REMOTE_STANDBY = 21;

const FORWARD = /^(?:HOME|USER|LOGNAME|PATH|SHELL|TZ|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+|H2A_REMOTE_(CONTROL|OFF)|SENTROPIC_WORKSTATION_NAME)$/;

/** Record the stop, disarm once, then repeat the same address-wide down on every attempt. */
export async function disableRemoteModule(env: RemoteEnvironment, stopOwned?: () => Promise<void>): Promise<void> {
  let choice;
  const { disableRemoteControlServing } = await import('./h2a/runtime/remote-agent/serving-state.js');
  try {
    const armed = readRemoteSetting(env);
    if (armed) disableRemoteControlServing(armed.root, Date.now(), 'down');
  } catch { /* The stop below writes it again and reports a failure. */ }
  try { choice = disarmRemote(env); }
  catch { throw new LocalRefusal('remote-stop-unconfirmed'); }
  finally { await stopOwned?.(); }
  const { runnerMayBeRunning } = await import('./h2a/runtime/remote-agent/runner-control.js');
  if (!choice) {
    if (runnerMayBeRunning({ env })) throw new LocalRefusal('remote-stop-unconfirmed');
    return;
  }
  const { stopDetachedRunner } = await import('./h2a/runtime/remote-agent/runner-detached.js');
  const address = { root: choice.root, configDir: choice.configDir, env };
  choice.check();
  const result = await stopDetachedRunner({ ...address, reason: 'down', disarmed: true });
  if (!result.withdrawn || runnerMayBeRunning(address) ||
      (result.response?.ok === false && result.response.reason === 'handler-failed')) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  choice.finish();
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
