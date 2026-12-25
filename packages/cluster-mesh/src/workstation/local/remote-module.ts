import { findProgram, STOP_GRACE_MS, type ModuleSpec } from './module-process.js';
import { automaticStopReason, beginRemoteStop, readRemoteSetting, type RemoteEnvironment, type StopCheck } from './remote-setting.js';
import { LocalRefusal } from './server.js';

export const REMOTE_PAUSED = 20;
export const REMOTE_STANDBY = 21;

const FORWARD = /^(?:HOME|USER|LOGNAME|PATH|SHELL|TZ|TMPDIR|LANG|LC_[A-Z]+|XDG_[A-Z_]+|H2A_REMOTE_(CONTROL|OFF)|SENTROPIC_WORKSTATION_NAME)$/;

/** Also reach an interactive worker that was already serving when the owner opted in. */
export async function disableRemoteModule(env: RemoteEnvironment, stopOwned?: () => Promise<void>): Promise<void> {
  const { runnerMayBeRunning, readRemoteRunnerRecord, runnerSlot } = await import('./h2a/runtime/remote-agent/runner-control.js');
  let original: ReturnType<typeof readRemoteRunnerRecord> = null;
  let choice;
  try {
    choice = beginRemoteStop(env, configDir => {
      const slot = runnerSlot({ env, configDir });
      original = readRemoteRunnerRecord({ env, configDir });
      return { runnerId: original?.runnerId ?? null, slot };
    });
  } finally { await stopOwned?.(); }
  if (!choice) {
    if (runnerMayBeRunning({ env })) throw new LocalRefusal('remote-stop-unconfirmed');
    return;
  }
  const { stopDetachedRunner } = await import('./h2a/runtime/remote-agent/runner-detached.js');
  const address = { root: choice.root, configDir: choice.configDir, env };
  const { readRemoteControlServingState } = await import('./h2a/runtime/remote-agent/serving-state.js');
  // Only the live address may supply a pid on retry. Before publication the
  // initial slot token is the only proof that this listener was already here.
  if (!original) original = readRemoteRunnerRecord(address);
  const target = choice.target;
  if (original && original.runnerId !== target?.runnerId &&
      (target?.runnerId !== null || !target.slot || runnerSlot(address) !== target.slot)) {
    throw new LocalRefusal('remote-stop-unconfirmed');
  }
  const result = await stopDetachedRunner({ ...address, reason: 'down', expectedRunner: original,
    expectedSlot: target?.slot ?? null, current: choice.current });
  const pending: StopCheck[] = [];
  if (!result.latched || readRemoteControlServingState(choice.root).serving) pending.push('latch');
  if (!result.retired) pending.push('authority');
  if (result.purgeFailed) pending.push('purge');
  if (result.handoffsPending) pending.push('handoffs');
  if ((result.response?.ok === false && ['handler-failed', 'runner-changed'].includes(result.response.reason)) ||
      (!result.stopped && runnerMayBeRunning(address)) || (choice.retry && runnerMayBeRunning({ env }))) pending.push('worker');
  choice.finish(pending);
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
