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
import { liveRunnerProcess, me, type LockRec } from "../local-files/succession-lock.js";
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
  type RemoteRunnerRecord,
  type RemoteRunnerRecordOptions,
  type RunnerSelfSignalRefusal
} from "./runner-control.js";
import { liveRunnerIdentity, readRunnerLockOwner, removeDeadRunnerLock, runnerIdentityEnded } from "./runner-lock.js";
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
  /** Was the stop acknowledged or the original worker's exit proved? Read reason when false. */
  readonly stopped: boolean;
  /** How the stop was confirmed or attempted. Check evidence for observed exits. */
  readonly via: "socket" | "signal" | "none";
  /** The socket's own answer, when there was one. */
  readonly response?: RemoteRunnerControlResponse;
  readonly reason?: "no-runner" | "runner-still-running" | "unconfirmed";
  readonly evidence?: "process-exited";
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

export function captureDetachedRunnerStopTarget(options: RemoteRunnerRecordOptions) {
  const record = readRemoteRunnerRecord(options);
  const owner = record ? undefined : readRunnerLockOwner(options);
  const worker = record ? resolveDetachedRunnerIdentity(options, record)
    : owner ? liveRunnerIdentity(options, owner.pid) : undefined;
  const hadRunner = !!record || !!owner || runnerMayBeRunning(options);
  return { record, worker, identity: record?.provenance ?? worker, hadRunner };
}

type StopTarget = ReturnType<typeof captureDetachedRunnerStopTarget>;

function sameRunnerRecord(expected: RemoteRunnerRecord | null, actual: RemoteRunnerRecord | null): boolean {
  return expected?.runnerId === actual?.runnerId && expected?.pid === actual?.pid &&
    expected?.socketPath === actual?.socketPath &&
    expected?.provenance?.token === actual?.provenance?.token &&
    expected?.provenance?.start === actual?.provenance?.start &&
    expected?.provenance?.boot === actual?.provenance?.boot &&
    expected?.provenance?.ns === actual?.provenance?.ns &&
    expected?.provenance?.timeNs === actual?.provenance?.timeNs;
}

function hasExited(target: LockRec | undefined): boolean {
  return !!target?.start && /^proc:\d+$/.test(target.start) && target.boot !== null && runnerIdentityEnded(target);
}

async function observeStop(
  target: LockRec | undefined, waitMs: number, response?: RemoteRunnerControlResponse,
  via: StopDetachedRunnerResult["via"] = "none"
): Promise<StopDetachedRunnerResult> {
  const deadline = performance.now() + waitMs;
  const detail = response ? { response } : {};
  if (target?.start && target.boot !== null) {
    for (;;) {
      if (hasExited(target)) return { stopped: true, via, evidence: "process-exited", ...detail };
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(REMOTE_RUNNER_POLL_MS, remaining)));
    }
    if (liveRunnerProcess(target, me())) return { stopped: false, via, reason: "runner-still-running", ...detail };
  }
  return { stopped: false, via, reason: "unconfirmed", ...detail };
}

/**
 * Send the signal while holding the locks the worker writes under. `null` means
 * the worker had already ended, so nothing was signalled.
 */
async function signalBetweenWrites(
  target: LockRec,
  locks: readonly string[],
  signal: () => boolean
): Promise<boolean | null> {
  let sent: boolean | null | undefined;
  const send = (): void => {
    sent = hasExited(target) ? null : signal();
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
function cleanUpEndedRunner(options: StopDetachedRunnerOptions, target: LockRec, runnerId: string, locks: readonly string[]): void {
  const record = readRemoteRunnerRecord(options);
  const owner = readRunnerLockOwner(options);
  if ((record && record.runnerId !== runnerId) || (owner && owner.token !== target.token)) return;
  let inputLocks: string[] = [];
  try {
    const dir = inputLogDir(options.root);
    inputLocks = readdirSync(dir).filter((name) => name.endsWith(".lock")).map((name) => join(dir, name));
  } catch {
    // no input log on this root
  }
  for (const lock of [...locks, ...inputLocks]) removeLockOfEndedProcess(lock, target.pid);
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
  durable?: () => { readonly killFlagFile?: string },
  target = captureDetachedRunnerStopTarget(options)
): Promise<StopDetachedRunnerResult> {
  const before = target.record;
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
  const outcome = await stopWorker(options, target);
  // The detached worker's stderr does not reach the person who typed down.
  const { response } = outcome;
  const code = response?.ok === false ? response.code : undefined;
  if (code && /^[A-Z][A-Z0-9_]*$/.test(code)) {
    const verdict = outcome.evidence ?? outcome.reason ?? outcome.via;
    process.stderr.write(`Remote stop ${verdict} (${code}).\n`);
  } else if (outcome.reason === "runner-still-running") {
    process.stderr.write("Remote runner is still running.\n");
  }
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
  if (options.commitLocalStateOnly) return { ...outcome, ...committed, revokedShares: 0 };
  if (down || options.reason === "kill") {
    const unchanged = sameRunnerRecord(before, readRemoteRunnerRecord(options));
    const pending = runnerMayBeRunning(options, unchanged ? (committed.killFlagFile ? "kill" : "down") : undefined);
    if (outcome.reason === "unconfirmed" && pending && response?.ok === false && response.reason !== "handler-failed") {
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

async function stopWorker(
  options: StopDetachedRunnerOptions, { record, worker, identity, hadRunner }: StopTarget
): Promise<StopDetachedRunnerResult> {
  if (hasExited(identity)) return { stopped: true, via: "none", evidence: "process-exited" };
  const proofWait = options.reason === "down" ? REMOTE_RUNNER_LAST_WRITE_WAIT_MS : REMOTE_RUNNER_DEATH_WAIT_MS;
  const canSendStop = (): boolean => {
    if (record && !sameRunnerRecord(record, readRemoteRunnerRecord(options))) return false;
    if (!identity) return true;
    const owner = readRunnerLockOwner(options);
    return owner ? owner.token === identity.token && owner.pid === identity.pid : !worker;
  };
  if (!canSendStop()) return observeStop(identity, proofWait);
  // The listener can already be bound while the address book is absent or stale.
  const response = await sendRemoteRunnerControl(
    { ...options, timeoutMs: options.timeoutMs ?? REMOTE_RUNNER_STOP_TIMEOUT_MS, canSendStop },
    { op: "stop", reason: options.reason }
  );
  if (response.ok && response.op === "stop" && response.running === false) {
    return { stopped: true, via: "socket", response };
  }

  // A connection can end before its reply reaches us. Observe the original
  // identity even if its record disappeared, survived, or now names a successor.
  if (response.ok) return observeStop(identity, proofWait, response);
  // No published address or slot to check and no socket at the address.
  if (!hadRunner && !response.ok && response.reason === "no-runner" && !runnerMayBeRunning(options)) {
    return { stopped: false, via: "none", reason: "no-runner", response };
  }
  // Only the live identity captured before durable retirement is eligible
  // for escalation. A later read may be used to revalidate, never retarget.
  if (!record || !worker || !sameRunnerRecord(record, readRemoteRunnerRecord(options))) {
    return observeStop(identity, proofWait, response);
  }
  const target = worker;
  // A record can name THIS process: a caller that hosts a runner itself, or an
  // `up` whose hand-off never spawned a separate worker, publishes its own pid.
  // Signalling it is the caller killing itself, so the refusal is NAMED here
  // rather than swallowed by a `kill` that returns `false`.
  const { pid } = target;
  const selfRefusal = refuseSelfSignal(pid);
  if (selfRefusal !== null) {
    return { ...await observeStop(target, 0, response), refusal: selfRefusal };
  }
  // Down leaves time for a last write. A connection cut during kill often means
  // the worker is already leaving. A silent worker gets the signal at once.
  if (options.reason === "down" || ["closed-without-answer", "socket-error"].includes(response.reason)) {
    const result = await observeStop(target, proofWait, response);
    if (result.stopped) {
      cleanUpEndedRunner(options, target, record.runnerId, []);
      return result;
    }
  }
  const { fallbackSignal } = options;
  const locks = [
    resolveExclusionsLockPath(options),
    remoteControlLockPath(options.root),
    join(dirname(linkStatusFilePath(options.root)), ".lock")
  ];
  const sameLiveWorker = () => {
    const latest = readRemoteRunnerRecord(options);
    if (!sameRunnerRecord(record, latest)) return false;
    const current = resolveDetachedRunnerIdentity(options, latest);
    return !!current && current.token === target.token && current.start === target.start && current.boot === target.boot &&
      current.ns === target.ns && current.timeNs === target.timeNs;
  };
  const signalled = await signalBetweenWrites(target, locks,
    () => killRunnerWorkerProcessGroup(pid, fallbackSignal, sameLiveWorker));
  const result = await observeStop(target, REMOTE_RUNNER_DEATH_WAIT_MS, response, signalled ? "signal" : "none");
  if (result.stopped) cleanUpEndedRunner(options, target, record.runnerId, locks);
  return result;
}
