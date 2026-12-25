/**
 * Runner serving state — the fail-closed latch of BRIEF r4 §6.3.
 *
 * A revoking `off` commits the deny in the opt-in store. The COMMIT is what
 * makes the revocation effective; the local cleanup acknowledgement is only
 * evidence that the agent released what it was serving. When that evidence
 * never arrives inside `SHARE_REVOCATION_ACK_TIMEOUT_MS`, the workstation must
 * not keep serving the rest of the runner either: a stale channel it failed to
 * close is exactly what the acknowledgement would have proven closed.
 *
 * So the verb writes this marker (`<root>/remote-control/serving.json`, 0600):
 *
 * - `serving: true`  — the runner may serve; `up` restores it explicitly.
 * - `serving: false` — the runner serves NOTHING, `on` is refused, and no
 *   reconnect or automatic re-enable clears it. Only a fresh interactive `up`
 *   does, and only after verified native denial.
 *
 * The marker carries no `sid`, no share revision and no key material: it is a
 * runner-wide latch, not a per-session record.
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, lstatSync, openSync } from "node:fs";
import { resolveMutationFlock } from "../handover/mutation.js";
import { privateJson } from "../../../remote-setting.js";
import { ensureDurableDirectory, replaceDurably, syncDirectory } from "../identity/durable.js";
import { join } from "node:path";
import { remoteControlKillFlagFile, resolveShareServingStatePath, type ServingDisabledReason } from "../../../../consent/stop-state.js";
import { drainHandoffs } from "../../../../conversation/handoff.js";

export {
  readRemoteControlServingState, resolveShareServingStatePath, SERVING_STATE_FILENAME,
  type ServingDisabledReason, type ServingStateRead
} from "../../../../consent/stop-state.js";

export interface StoredServingState {
  readonly pairing?: string;
  readonly version: 1;
  readonly serving: boolean;
  readonly reason?: ServingDisabledReason;
  readonly updatedAt: string;
  /** A latched state can only be cleared by a fresh interactive `up`. */
  readonly requiresFreshUp?: boolean;
}

// The directory survives rename. Its fd shares the flock on child fd 3 until close.
export function withServingLock<T>(dir: string, change: () => T): T {
  ensureDurableDirectory(dir);
  const fd = openSync(dir, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const lock = spawnSync(resolveMutationFlock(), ["-x", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd], env: {}, timeout: 1_500, killSignal: "SIGKILL"
    });
    if (lock.status !== 0) throw new Error("serving-lock-unavailable");
    return change();
  } finally { closeSync(fd); }
}

function writeAtomic(dir: string, file: string, payload: unknown): void {
  ensureDurableDirectory(dir);
  replaceDurably(join(dir, `.tmp-serving-${randomUUID()}.json`), file, `${JSON.stringify(payload)}\n`);
}

/** Both a deliberate down and a failed cleanup require a fresh interactive up. */
export function disableRemoteControlServing(root: string, now: number = Date.now(),
  reason: ServingDisabledReason = "revocation-ack-unconfirmed"): StoredServingState {
  const dir = join(root, "remote-control");
  const disable = () => writeDisabledState(root, dir, now, reason);
  return reason === "down" ? withServingLock(dir, disable) : disable();
}

function writeDisabledState(root: string, dir: string, now: number, reason: ServingDisabledReason): StoredServingState {
  const state: StoredServingState = {
    version: 1,
    serving: false,
    reason,
    updatedAt: new Date(now).toISOString(),
    requiresFreshUp: true
  };
  drainHandoffs(root, "immediate");
  const file = resolveShareServingStatePath(root);
  if (reason === "down") {
    // The caller may have latched first. Down records are synced before
    // rename. Confirm the directory even if its earlier sync failed.
    let prior;
    try { prior = privateJson(file); } catch { /* Replace missing or unsafe state. */ }
    if (prior?.version === 1 && prior.serving === false && prior.reason === "down" &&
        prior.requiresFreshUp === true && typeof prior.updatedAt === "string") {
      syncDirectory(dir);
      drainHandoffs(root, "immediate");
      return { ...state, updatedAt: prior.updatedAt };
    }
  }
  writeAtomic(dir, file, state);
  drainHandoffs(root, "immediate");
  return state;
}

/** Only a stop already present when the person requested up can be lifted. */
export function stopStamp(root: string): string {
  return [remoteControlKillFlagFile(root), resolveShareServingStatePath(root)].map(path => {
    const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error("local-stop-unavailable");
    return file && [file.dev, file.ino, file.ctimeNs].join("/");
  }).join(",");
}

/**
 * Clear the latch — only from a fresh interactive `up`, after the caller has
 * verified native denial. Never called from a reconnect or a startup path.
 */
export function enableRemoteControlServing(root: string, now: number = Date.now(), pairing?: string, admit: () => boolean = () => true): StoredServingState | undefined {
  const dir = join(root, "remote-control");
  const state: StoredServingState = {
    version: 1,
    serving: true,
    ...(pairing && { pairing }),
    updatedAt: new Date(now).toISOString()
  };
  return withServingLock(dir, () => {
    if (!admit()) return;
    writeAtomic(dir, resolveShareServingStatePath(root), state);
    return state;
  });
}
