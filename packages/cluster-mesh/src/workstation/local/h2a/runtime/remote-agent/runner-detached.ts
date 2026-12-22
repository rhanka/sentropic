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
 * Every path returns a named result; none of them throws.
 */

import { invalidateRunnerAuthority } from "./runner-authority-store.js";
import {
  killRunnerWorkerProcessGroup,
  readRemoteRunnerRecord,
  refuseSelfSignal,
  sendRemoteRunnerControl,
  type RemoteRunnerControlResponse,
  type RemoteRunnerRecordOptions,
  type RunnerSelfSignalRefusal
} from "./runner-control.js";
import { isRunnerLockOwnerDead, readRunnerLockOwner } from "./runner-lock.js";
import { disableRemoteControlServing } from "./serving-state.js";
import { revokeAllShareOptIns } from "./share-allowlist.js";

/** §2.3: how long the socket gets to answer a `stop` before the fallback. */
export const REMOTE_RUNNER_STOP_TIMEOUT_MS = 2_000 as const;

export interface StopDetachedRunnerOptions extends RemoteRunnerRecordOptions {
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
  /** Did anything answer? `false` when no runner was reachable at all. */
  readonly stopped: boolean;
  /** Which path did it: the socket, the signal, or nothing to do. */
  readonly via: "socket" | "signal" | "none";
  /** The socket's own answer, when there was one. */
  readonly response?: RemoteRunnerControlResponse;
  /** Durable steps committed before any of the above. */
  readonly killFlagFile?: string;
  readonly revokedShares?: number;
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

/**
 * Stop the detached runner, in the §2.3 order. `durable` is invoked FIRST and is
 * the caller's chance to commit its own state (the kill flag) before anything
 * irreversible happens.
 */
export async function stopDetachedRunner(
  options: StopDetachedRunnerOptions,
  durable?: () => { readonly killFlagFile?: string }
): Promise<StopDetachedRunnerResult> {
  const outcome = await stopDetachedRunnerOrReport(options, durable);
  if (outcome.stopped) return outcome;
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
  try {
    disableRemoteControlServing(options.root);
  } catch {
    // The latch itself failed: `stopped: false` is still the answer, and the
    // authority is already gone.
  }
  return outcome;
}

async function stopDetachedRunnerOrReport(
  options: StopDetachedRunnerOptions,
  durable?: () => { readonly killFlagFile?: string }
): Promise<StopDetachedRunnerResult> {
  // STEP 1 -- durable state, before any side effect on the runner.
  const committed = durable?.() ?? {};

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
      });
  if (options.commitLocalStateOnly !== true) {
    invalidateRunnerAuthority({
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {})
    });
  }

  const base = {
    ...(committed.killFlagFile !== undefined ? { killFlagFile: committed.killFlagFile } : {}),
    ...(purged.ok ? { revokedShares: purged.revoked } : {})
  };

  // STEP 3 -- the socket.
  const record = readRemoteRunnerRecord(options);
  if (record === null) return { stopped: false, via: "none", ...base };
  const response = await sendRemoteRunnerControl(
    { ...options, timeoutMs: options.timeoutMs ?? REMOTE_RUNNER_STOP_TIMEOUT_MS },
    { op: "stop", reason: options.reason }
  );
  if (response.ok) return { stopped: true, via: "socket", response, ...base };

  // STEP 4 -- bounded fallback against the EXACT verified pid, and its group:
  // the worker is `detached`, so it leads a group of its own.
  const pid = resolveDetachedRunnerPid(options);
  if (pid === undefined) return { stopped: false, via: "none", response, ...base };
  // A record can name THIS process: a caller that hosts a runner itself, or an
  // `up` whose hand-off never spawned a separate worker, publishes its own pid.
  // Signalling it is the caller killing itself, so the refusal is NAMED here
  // rather than swallowed by a `kill` that returns `false`.
  const selfRefusal = refuseSelfSignal(pid);
  if (selfRefusal !== null) {
    return { stopped: false, via: "none", response, ...base, refusal: selfRefusal };
  }
  if (options.fallbackSignal === undefined) {
    killRunnerWorkerProcessGroup(pid);
    return { stopped: true, via: "signal", response, ...base };
  }
  try {
    process.kill(pid, options.fallbackSignal);
    return { stopped: true, via: "signal", response, ...base };
  } catch {
    return { stopped: false, via: "none", response, ...base };
  }
}
