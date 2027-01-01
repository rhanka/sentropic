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
 * 4. Signal the verified worker and, only if it leads a separate group, its group.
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
import { endedInThisBoot, type LockIdent } from "../local-files/succession-lock.js";
import { resolveExclusionsLockPath } from "./exclusions.js";
import { clearIdleTrunkPongAnchor, retireRunnerAuthority } from "./service.js";
import {
  clearRemoteRunnerRecord,
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  runnerMayBeRunning,
  refuseSelfSignal,
  sendRemoteRunnerControl,
  type RemoteRunnerControlResponse,
  type RemoteRunnerRecordOptions,
  type RunnerSelfSignalRefusal
} from "./runner-control.js";
import type { ManualAgent } from "./legacy-pairing.js";
import { liveRunnerIdentity, removeDeadRunnerLock } from "./runner-lock.js";
import { disableRemoteControlServing, readRemoteControlServingState } from "./serving-state.js";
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
const UNANSWERED_STOP_REASONS = new Set([
  "no-runner", "runner-gone", "socket-error", "timeout", "closed-without-answer",
  "malformed-response", "response-too-large"
]);

export interface StopDetachedRunnerOptions extends RemoteRunnerRecordOptions {
  /** Disable already handled the switch, including any failure to save the address. */
  readonly disarmed?: boolean;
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
  /** Down durably closed serving, retired authority and withdrew every grant and handoff. */
  readonly withdrawn?: boolean;
  /**
   * Why the fallback signal was withheld. `own-pid` / `own-process-group` mean
   * the record named THIS process, so nothing was signalled and nothing died.
   */
  readonly refusal?: RunnerSelfSignalRefusal;
}

/** The address alone cannot identify a process after PID reuse. */
export function resolveDetachedRunnerIdentity(options: RemoteRunnerRecordOptions, record = readRemoteRunnerRecord(options)) {
  if (!record) return;
  const owner = liveRunnerIdentity(options, record.pid);
  if (!owner) return;
  const seen = record.provenance;
  if (seen && (seen.token !== owner.token || seen.boot !== owner.boot || seen.start !== owner.start)) return;
  return owner;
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
  if (options.commitLocalStateOnly === true) return;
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
  const before = readRemoteRunnerRecord(options);
  const worker = resolveDetachedRunnerIdentity(options, before);
  const committed = durable?.() ?? {};
  const down = options.reason === "down";
  let revoked = 0;
  // STEP 2 -- shares and authority. Fail-closed either way: both functions
  // return their failures rather than throwing, and the authority removal is the
  // native invalidation the host re-reads per effect.
  //
  // A caller that owns only its own state skips this entirely, for the reason
  // written on `commitLocalStateOnly`: it did not own the store, and retiring
  // it from a parent that is waiting on its own child is how the session the
  // child serves disappears between the spawn and the socket.
  function withdraw() {
    const shares = revokeAllShareOptIns(options, "immediate");
    if (shares.ok) revoked += shares.revoked;
    return retireRunnerAuthority(options.root, options) && shares.ok;
  }
  function closeServing() {
    try { disableRemoteControlServing(options.root, Date.now(), down ? "down" : undefined); return true; }
    catch { return false; }
  }
  let latched = false;
  if (!options.commitLocalStateOnly) {
    if (down) latched = closeServing();
    // Disable already removed its own switch. It must never remove a later one.
    if (!options.disarmed && (down || options.reason === "kill")) {
      cancelAutomaticStart(options.root, options.env ?? process.env);
    }
    withdraw();
  }
  const outcome = await stopWorker(options, worker, before?.runnerId);
  // The detached worker's stderr does not reach the person who typed down.
  const { response } = outcome;
  if (response?.ok === false && response.op === "stop" && response.reason === "handler-failed") {
    process.stderr.write("Remote stop-unconfirmed. Remote may restart. Retry remote down.\n");
  }
  if (response?.ok && response.op === "stop" &&
      Array.isArray(response.timedOut) && response.timedOut.includes("conversation")) {
    process.stderr.write(
      "Sharing stopped. We could not confirm removal of private conversation files before the deadline. " +
      "Files ending in .want, .lease, .live, .ask or .part may remain in ~/.config/sentropic/live-text " +
      "(or $XDG_CONFIG_HOME/sentropic/live-text if configured). They can contain live text or approval requests.\n"
    );
  }
  if (options.commitLocalStateOnly) return { ...outcome, ...committed, revokedShares: 0 };
  if (down || options.reason === "kill") {
    const pending = runnerMayBeRunning(options, committed.killFlagFile ? "kill" : "down");
    if (!outcome.stopped && pending && response?.ok === false && response.reason !== "handler-failed") {
      const hint = down && before && !before.provenance ? " For an old address without a lock, run h2a remote kill." : "";
      process.stderr.write(`Remote stop unconfirmed.${hint}\n`);
    }
  }
  if (down && !outcome.stopped) clearIdleTrunkPongAnchor(options.root, options);
  // Startup can publish grants while the stop is in flight, even if the reply is lost.
  if (down ? !latched || readRemoteControlServingState(options.root).reason !== "down" : !outcome.stopped) latched = closeServing();
  const withdrawn = withdraw();
  return {
    ...outcome, ...committed,
    ...(withdrawn && { revokedShares: revoked }),
    withdrawn: latched && withdrawn && drainHandoffs(options.root, "check")
  };
}

/** The locks a worker writes its state under. */
const stateLocks = (options: RemoteRunnerRecordOptions & { readonly root: string }): string[] => [
  resolveExclusionsLockPath(options),
  remoteControlLockPath(options.root),
  join(dirname(linkStatusFilePath(options.root)), ".lock")
];

/**
 * End a worker started by hand so that the service can take its place. A stop would withdraw the
 * shares, so this ends it between two writes, as a crash would: its grants stay as they are.
 */
export async function endManualAgent(
  options: RemoteRunnerRecordOptions & { readonly root: string }, agent: ManualAgent
): Promise<boolean> {
  const record = readRemoteRunnerRecord(options);
  const target = resolveDetachedRunnerIdentity(options, record);
  if (!record || target?.token !== agent.token || refuseSelfSignal(agent.pid) !== null) return false;
  const locks = stateLocks(options);
  const sent = await signalBetweenWrites(target, locks, () => agent.current() && killRunnerWorkerProcessGroup(agent.pid));
  if (sent === false || !await endedWithin(target, REMOTE_RUNNER_DEATH_WAIT_MS)) return false;
  cleanUpEndedRunner({ ...options, reason: "replaced", commitLocalStateOnly: true }, agent.pid, record.runnerId, locks);
  return true;
}

async function stopWorker(
  options: StopDetachedRunnerOptions, worker: LockIdent | null | undefined, originalRunnerId: string | undefined
): Promise<StopDetachedRunnerResult> {
  // The listener can already be bound while the address book is absent or stale.
  const response = await sendRemoteRunnerControl(
    { ...options, timeoutMs: options.timeoutMs ?? REMOTE_RUNNER_STOP_TIMEOUT_MS },
    { op: "stop", reason: options.reason }
  );
  if (response.ok && response.op === "stop" && response.running === false) {
    return { stopped: true, via: "socket", response };
  }

  async function confirmOriginalExit(): Promise<StopDetachedRunnerResult> {
    if (worker && !response.ok && UNANSWERED_STOP_REASONS.has(response.reason) &&
        await endedWithin(worker, REMOTE_RUNNER_DEATH_WAIT_MS)) {
      // A replacement may be serving: its presence never confirms a stop.
      const latest = readRemoteRunnerRecord(options);
      if (!latest || latest.runnerId === originalRunnerId) return { stopped: true, via: "socket", response };
    }
    return { stopped: false, via: "none", response };
  }

  // Only fallback signals need a verified process. A new address may name a replacement.
  const record = readRemoteRunnerRecord(options);
  if (!record || (originalRunnerId !== undefined && record.runnerId !== originalRunnerId)) return confirmOriginalExit();
  const target = resolveDetachedRunnerIdentity(options, record);
  if (!target) return confirmOriginalExit();
  // A record can name THIS process: a caller that hosts a runner itself, or an
  // `up` whose hand-off never spawned a separate worker, publishes its own pid.
  // Signalling it is the caller killing itself, so the refusal is NAMED here
  // rather than swallowed by a `kill` that returns `false`.
  const { pid } = target;
  const selfRefusal = refuseSelfSignal(pid);
  if (selfRefusal !== null) {
    return { stopped: false, via: "none", response, refusal: selfRefusal };
  }
  if (options.reason === "down" && (await endedWithin(target, REMOTE_RUNNER_LAST_WRITE_WAIT_MS))) {
    // The stop was delivered over the socket; only its answer came too late.
    cleanUpEndedRunner(options, pid, record.runnerId, []);
    return { stopped: true, via: "socket", response };
  }
  const { fallbackSignal } = options;
  const locks = stateLocks(options);
  const signalled = await signalBetweenWrites(target, locks, () => {
    const latest = readRemoteRunnerRecord(options);
    if (latest?.runnerId !== record.runnerId || latest.pid !== pid) return false;
    const current = resolveDetachedRunnerIdentity(options, latest);
    if (!current || current.token !== target.token || current.start !== target.start || current.boot !== target.boot) return false;
    return killRunnerWorkerProcessGroup(pid, fallbackSignal);
  });
  if (signalled === false) return confirmOriginalExit();
  if (!await endedWithin(target, REMOTE_RUNNER_DEATH_WAIT_MS)) {
    return { stopped: false, via: "signal", response };
  }
  cleanUpEndedRunner(options, pid, record.runnerId, locks);
  return { stopped: true, via: signalled === null ? "socket" : "signal", response };
}
