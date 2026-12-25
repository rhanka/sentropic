/**
 * RULING H2A-RA §2.3 + addendum Q2: reaching a DETACHED runner from a verb typed
 * in another terminal.
 *
 * The runner lives in a process that is not this one, so `down` and `kill`
 * cannot stop it by clearing module state. §2.3 fixes the ORDER, and the order
 * is the whole point:
 *
 * 1. Commit durable local state FIRST (the kill flag for `kill`), so a crash
 *    between the steps leaves the workstation switched OFF rather than serving.
 * 2. Purge the shares and invalidate the runner authority durably. The native
 *    host re-reads `runner-authority.json` fail-closed per effect, so this IS
 *    the native invalidation (addendum Q2: no new IPC fence).
 * 3. THEN ask the runner to stop over its control socket.
 * 4. If it does not answer within the §2.3 bound, signal the EXACT verified pid,
 *    never a pattern: a pattern kill is what turns one runner into a stray
 *    `pkill` of somebody else's process.
 *
 * STEP 4 NEVER INTERRUPTS A STATE WRITE. A slow worker is often inside its last
 * status write when the bound expires. Killed there, it left the state lock for
 * the next command to quarantine and `.runner.lock` for the next `up` to be
 * refused by. So `down` first lets it finish (bounded), and the signal is sent
 * while THIS process holds the state locks: the worker cannot be in a write.
 * Every wait is bounded, and a worker that outlasts them is signalled anyway.
 *
 * Every path returns a named result; none of them throws.
 */

import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";

import { removeLockOfEndedProcess, withLocksAsync } from "../local-files/locks.js";
import { endedInThisBoot, me, procStartInfo, type LockIdent } from "../local-files/succession-lock.js";
import { resolveExclusionsLockPath } from "./exclusions.js";
import { clearIdleTrunkPongAnchor, retireRunnerAuthority } from "./service.js";
import {
  clearRemoteRunnerRecord,
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  refuseSelfSignal,
  runnerChanged,
  runnerMayBeRunning,
  sendRemoteRunnerControl,
  type RemoteRunnerControlResponse,
  type RemoteRunnerRecordOptions,
  type RunnerTarget,
  type RunnerSelfSignalRefusal
} from "./runner-control.js";
import { isRunnerLockOwnerDead, liveRunnerIdentity, readRunnerLockOwner, removeDeadRunnerLock } from "./runner-lock.js";
import { disableRemoteControlServing, withServingStop } from "./serving-state.js";
import { drainHandoffs } from "../../../../conversation/handoff.js";
import { cancelAutomaticStart } from "../../../remote-setting.js";
import { revokeAllShareOptIns } from "./share-allowlist.js";
import { inputLogDir } from "./terminal-input-log.js";
import { linkStatusFilePath, readLinkStatusFile, writeLinkStatusFile } from "./trunk-client.js";
import { remoteControlLockPath } from "./trunk-instance.js";

/** §2.3: how long the socket gets to answer a `stop` before the fallback. */
export const REMOTE_RUNNER_STOP_TIMEOUT_MS = 2_000 as const;

/**
 * After an unanswered `down`: how long the worker may still take to finish its
 * last write and leave by itself. `kill` and an unacknowledged revoke get none:
 * they are the urgent stops.
 */
export const REMOTE_RUNNER_LAST_WRITE_WAIT_MS = 3_000 as const;
/** How long the signal waits for the state locks before it is sent anyway. */
export const REMOTE_RUNNER_SIGNAL_LOCK_WAIT_MS = 1_000 as const;
/** How long a signalled worker is given to disappear before the clean-up. */
const REMOTE_RUNNER_DEATH_WAIT_MS = 1_000;
const REMOTE_RUNNER_POLL_MS = 25;

export interface StopDetachedRunnerOptions extends RunnerTarget {
  /** Disable may wait for an owned worker. Never stop a successor. */
  readonly current?: () => boolean;
  readonly root: string;
  readonly reason: string;
  /** `SIGTERM` first; the caller escalates nothing -- the worker owns its exit. */
  readonly timeoutMs?: number;
  /** The signal the bounded fallback sends. */
  readonly fallbackSignal?: NodeJS.Signals;
  /**
   * Commit ONLY this caller's own durable state, then ask the runner to stop.
   *
   * `down` and `kill` typed in another terminal own the store and must retire it
   * here: they purge the shares AND close the serving latch. The in-process path
   * is not that caller. The CLI spawns its worker and waits for its verdict, so
   * the child owns the store while the parent is merely waiting: purging the
   * opt-ins from the parent strips the session the worker is about to serve,
   * and closing the latch in the parent makes the worker see a store nobody
   * opened. Measured on this branch: a worker spawned that way opened its socket
   * and refused every `term.opened`. The stop is still delivered over the
   * socket; the durable retirement stays where the operator actually typed it.
   */
  readonly commitLocalStateOnly?: boolean;
}

export interface StopDetachedRunnerResult {
  /** Was the stop acknowledged or the original worker's exit proved? */
  readonly stopped: boolean;
  /** Which path did it: the socket, the signal, or nothing to do. */
  readonly via: "socket" | "signal" | "none";
  /** The socket's own answer, when there was one. */
  readonly response?: RemoteRunnerControlResponse;
  /** Durable steps committed before any of the above. */
  readonly killFlagFile?: string;
  readonly revokedShares?: number;
  readonly latched?: boolean;
  readonly retired?: boolean;
  readonly purgeFailed?: boolean;
  readonly handoffsPending?: boolean;
  /**
   * Why the fallback signal was withheld. `own-pid` / `own-process-group` mean
   * the record named THIS process, so nothing was signalled and nothing died.
   */
  readonly refusal?: RunnerSelfSignalRefusal;
}

/**
 * The pid to signal, and only if the SLOT confirms it.
 *
 * `remote-runner.json` is the address book and `.runner.lock` is the identity:
 * the record alone is not enough to justify a kill, because a pid can be
 * recycled by an unrelated process. An absent owner therefore means "not
 * confirmed" and yields no target -- the stale record stays on disk for the
 * operator to read, and `killRunnerWorkerProcessGroup` is never called on a
 * guess.
 */
export function resolveDetachedRunnerPid(
  options: RemoteRunnerRecordOptions
): number | undefined {
  const record = readRemoteRunnerRecord(options);
  if (record === null) return undefined;
  const owner = readRunnerLockOwner(options);
  if (owner === null) return undefined;
  if (owner.pid !== record.pid) return undefined;
  // Both files outlive a killed worker, so they can agree on a pid that belongs
  // to another process by now.
  if (isRunnerLockOwnerDead(options)) return undefined;
  return record.pid;
}

async function endedWithin(target: LockIdent, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (!endedInThisBoot(target)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, REMOTE_RUNNER_POLL_MS));
  }
  return true;
}

/**
 * Send the signal while holding the locks the worker writes under. `null` means
 * the worker had already ended, so nothing was signalled.
 */
async function signalBetweenWrites(
  target: LockIdent,
  locks: readonly string[],
  signal: () => boolean
): Promise<boolean | null> {
  let sent: boolean | null | undefined;
  const send = (): void => {
    sent = endedInThisBoot(target) ? null : signal();
  };
  try {
    await withLocksAsync(locks, send, { timeoutMs: REMOTE_RUNNER_SIGNAL_LOCK_WAIT_MS, pollMs: REMOTE_RUNNER_POLL_MS });
  } catch {
    // A worker frozen inside a write, or a store that cannot be locked: the
    // stop still has to happen.
  }
  if (sent === undefined) send();
  return sent ?? null;
}

/** What a worker that was ended, and did not end itself, leaves behind. */
function cleanUpEndedRunner(options: StopDetachedRunnerOptions, pid: number, runnerId: string, locks: readonly string[]): void {
  let inputLocks: string[] = [];
  try {
    const dir = inputLogDir(options.root);
    inputLocks = readdirSync(dir).filter((name) => name.endsWith(".lock")).map((name) => join(dir, name));
  } catch {
    // no input log on this root
  }
  for (const lock of [...locks, ...inputLocks]) removeLockOfEndedProcess(lock, pid);
  removeDeadRunnerLock(options);
  clearRemoteRunnerRecord(options, runnerId);
  if (options.commitLocalStateOnly === true || runnerChanged(options)) return;
  // The write the worker did not get to.
  const state = readLinkStatusFile(options.root)?.state;
  if (state !== "stopped" && state !== "killed") {
    writeLinkStatusFile(options.root, { state: "stopped", reason: options.reason, updatedAt: Date.now() });
  }
}

/**
 * Stop the detached runner, in the §2.3 order. `durable` is invoked FIRST and is
 * the caller's chance to commit its own state (the kill flag) before anything
 * irreversible happens.
 */
export async function stopDetachedRunner(
  options: StopDetachedRunnerOptions,
  durable?: () => { readonly killFlagFile?: string }
): Promise<StopDetachedRunnerResult> {
  let confirm: (() => number | undefined) | undefined;
  const outcome = await stopDetachedRunnerOrReport(options, durable, check => { confirm = check; });
  // The detached worker's stderr does not reach the person who typed down.
  const { response } = outcome;
  if (response?.ok === false && response.op === "stop" && response.reason === "handler-failed") {
    process.stderr.write("Remote stop-unconfirmed. Remote may restart. Retry remote down.\n");
  }
  if (response?.ok && response.op === "stop" &&
      Array.isArray(response.timedOut) && response.timedOut.includes("conversation")) {
    process.stderr.write(
      "Sharing stopped. We could not confirm removal of private conversation files before the deadline. " +
      "Files ending in .want, .live, .ask or .part may remain in ~/.config/sentropic/live-text " +
      "(or $XDG_CONFIG_HOME/sentropic/live-text if configured). They can contain live text or approval requests.\n"
    );
  }
  // Targeted disable has already closed the latch under the serving lock.
  // Never write it again after waiting for a reply on the shared socket.
  if (options.expectedRunner !== undefined) {
    const revokedShares = outcome.revokedShares ?? confirm?.();
    const handoffsPending = (!!confirm && revokedShares === undefined) || !drainHandoffs(options.root, "check");
    return { ...outcome, revokedShares, handoffsPending, purgeFailed: !confirm && revokedShares === undefined };
  }
  if (outcome.stopped) {
    const revokedShares = confirm?.();
    return revokedShares === undefined ? outcome : { ...outcome, revokedShares };
  }
  // A stop nobody confirmed still must not leave the workstation serving. The
  // authority is already retired durably (STEP 2), so the effect gate is
  // closed; this closes the LATCH as well, exactly as `off` does on an
  // unacknowledged revoke. Without it, a socket bound somewhere this client
  // does not look made `down` answer `stopped: false` while the runner kept
  // serving -- the one hole a verb named `down` may not have.
  //
  // A caller that asked for its OWN state only is not the store's owner: it
  // never retired the authority in STEP 2 either, so it must not close a latch
  // the real `down` did not close (see `commitLocalStateOnly`).
  if (options.commitLocalStateOnly === true) return outcome;
  if (options.reason === "down") clearIdleTrunkPongAnchor(options.root, options);
  try {
    const idle = options.reason === "down" && !runnerMayBeRunning(options);
    disableRemoteControlServing(options.root, Date.now(), idle ? "down" : undefined);
  } catch {
    // The latch itself failed: `stopped: false` is still the answer, and the
    // authority is already gone.
  }
  return outcome;
}

function withdrawAccess(
  options: StopDetachedRunnerOptions,
  pending?: (confirm: () => number | undefined) => void,
  close?: () => void
) {
  if (options.current?.() === false || runnerChanged(options)) return;
  let latched = false;
  if (!options.commitLocalStateOnly && (options.reason === "kill" || options.reason === "down")) {
    if (options.reason === "down") {
      try {
        if (close) { close(); latched = true; }
        else if (options.expectedRunner === undefined) disableRemoteControlServing(options.root, Date.now(), "down");
      } catch { /* The worker retries. Still withdraw the switch and grants. */ }
    }
    let cancelled = false;
    try {
      cancelled = cancelAutomaticStart(options.root, options.env ?? process.env,
        options.expectedRunner === undefined ? undefined : null);
    } catch { /* Keep stopping. */ }
    if (!cancelled) {
      try { disableRemoteControlServing(options.root); } catch { /* Still try to stop the process. */ }
    }
  }

  // STEP 2 -- shares and authority. Fail-closed either way: both functions
  // return their failures rather than throwing, and the authority removal is the
  // native invalidation the host re-reads per effect.
  //
  // A caller that owns only its own state skips this entirely, for the reason
  // written on `commitLocalStateOnly`: it did not own the store, and retiring
  // it from a parent that is waiting on its own child is how the session the
  // child serves disappears between the spawn and the socket.
  const purged = options.commitLocalStateOnly === true
    ? { ok: true as const, revoked: 0 }
    : revokeAllShareOptIns({
        ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
        ...(options.env !== undefined ? { env: options.env } : {})
      }, "immediate", pending);
  const retired = options.commitLocalStateOnly === true || retireRunnerAuthority(options.root, options);
  return {
    ...(options.expectedRunner !== undefined ? { latched, retired } : {}),
    ...(purged.ok ? { revokedShares: purged.revoked } : {})
  };
}

async function stopDetachedRunnerOrReport(
  options: StopDetachedRunnerOptions,
  durable?: () => { readonly killFlagFile?: string },
  pending?: (confirm: () => number | undefined) => void
): Promise<StopDetachedRunnerResult> {
  const before = options.reason === "kill" ? readRemoteRunnerRecord(options) : null;
  const worker = before && liveRunnerIdentity(options, before.pid);
  const committed = durable?.() ?? {};
  const withdrawal = options.expectedRunner === undefined ? withdrawAccess(options, pending)
    : withServingStop(options.root, close => withdrawAccess(options, pending, close));
  if (!withdrawal) return { stopped: false, via: "none" };
  const base = {
    ...(committed.killFlagFile !== undefined ? { killFlagFile: committed.killFlagFile } : {}),
    ...withdrawal
  };

  // STEP 3 -- the socket.
  const record = readRemoteRunnerRecord(options);
  if (!record) return { stopped: !!worker && await endedWithin(worker, REMOTE_RUNNER_DEATH_WAIT_MS), via: "none", ...base };
  if (runnerChanged(options, record)) return { stopped: false, via: "none", ...base };
  if (before && (record.pid !== before.pid || record.runnerId !== before.runnerId)) return { stopped: false, via: "none", ...base };
  const response = await sendRemoteRunnerControl(
    { ...options, expectedRunner: record, timeoutMs: options.timeoutMs ?? REMOTE_RUNNER_STOP_TIMEOUT_MS },
    { op: "stop", reason: options.reason }
  );
  if (response.ok && response.op === "stop" && response.running === false &&
      (response.runnerId === undefined || response.runnerId === record.runnerId) &&
      (response.pid === undefined || response.pid === record.pid)) {
    return { stopped: true, via: "socket", response, ...base };
  }

  // STEP 4 -- bounded fallback against the EXACT verified pid, and its group:
  // the worker is `detached`, so it leads a group of its own.
  const current = readRemoteRunnerRecord(options);
  if ((!response.ok && response.reason === "runner-changed") || runnerChanged(options, current)) {
    return { stopped: false, via: "none", response, ...base };
  }
  if (current && (current.pid !== record.pid || current.runnerId !== record.runnerId)) {
    return { stopped: false, via: "none", response, ...base };
  }
  const pid = current && resolveDetachedRunnerPid(options);
  if (pid !== record.pid) {
    // The worker can remove both records and reset the socket on its way
    // out. Neither event proves exit. Check the original process itself.
    if (!pid && !response.ok && worker && await endedWithin(worker, REMOTE_RUNNER_DEATH_WAIT_MS)) {
      return { stopped: true, via: "socket", response, ...base };
    }
    return { stopped: false, via: "none", response, ...base };
  }
  // A record can name THIS process: a caller that hosts a runner itself, or an
  // `up` whose hand-off never spawned a separate worker, publishes its own pid.
  // Signalling it is the caller killing itself, so the refusal is NAMED here
  // rather than swallowed by a `kill` that returns `false`.
  const selfRefusal = refuseSelfSignal(pid);
  if (selfRefusal !== null) {
    return { stopped: false, via: "none", response, ...base, refusal: selfRefusal };
  }
  // From here the target is this process, not just this number: every later
  // look compares its start time.
  const target: LockIdent = worker ?? { ...me(), pid, start: procStartInfo(pid)?.start ?? null };
  if (options.reason === "down" && (await endedWithin(target, REMOTE_RUNNER_LAST_WRITE_WAIT_MS))) {
    // The stop was delivered over the socket; only its answer came too late.
    cleanUpEndedRunner(options, pid, record.runnerId, []);
    return { stopped: true, via: "socket", response, ...base };
  }
  const { fallbackSignal } = options;
  const locks = [
    resolveExclusionsLockPath({
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {})
    }),
    remoteControlLockPath(options.root),
    join(dirname(linkStatusFilePath(options.root)), ".lock")
  ];
  const signalled = await signalBetweenWrites(target, locks, () => {
    if (runnerChanged(options)) return false;
    if (fallbackSignal === undefined) {
      return killRunnerWorkerProcessGroup(pid);
    }
    try {
      process.kill(pid, fallbackSignal);
      return true;
    } catch {
      return false;
    }
  });
  if (signalled === false) return { stopped: false, via: "none", response, ...base };
  if (!await endedWithin(target, REMOTE_RUNNER_DEATH_WAIT_MS)) {
    return { stopped: false, via: "signal", response, ...base };
  }
  cleanUpEndedRunner(options, pid, record.runnerId, locks);
  return { stopped: true, via: signalled === null ? "socket" : "signal", response, ...base };
}
