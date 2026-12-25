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

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveShareServingStatePath, type ServingDisabledReason } from "../../../../consent/stop-state.js";
import { drainHandoffs } from "../../../../conversation/handoff.js";

export {
  readRemoteControlServingState, resolveShareServingStatePath, SERVING_STATE_FILENAME,
  type ServingDisabledReason, type ServingStateRead
} from "../../../../consent/stop-state.js";

export interface StoredServingState {
  readonly version: 1;
  readonly serving: boolean;
  readonly reason?: ServingDisabledReason;
  readonly updatedAt: string;
  /** A latched state can only be cleared by a fresh interactive `up`. */
  readonly requiresFreshUp?: boolean;
}

function writeAtomic(dir: string, file: string, payload: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.tmp-serving-${process.pid}.json`);
  try {
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

/** Latch the runner closed after a revocation whose cleanup was not confirmed. */
export function disableRemoteControlServing(root: string, now: number = Date.now()): StoredServingState {
  const dir = join(root, "remote-control");
  const state: StoredServingState = {
    version: 1,
    serving: false,
    reason: "revocation-ack-unconfirmed",
    updatedAt: new Date(now).toISOString(),
    requiresFreshUp: true
  };
  drainHandoffs(root, "immediate");
  writeAtomic(dir, resolveShareServingStatePath(root), state);
  drainHandoffs(root, "immediate");
  return state;
}

/**
 * Clear the latch — only from a fresh interactive `up`, after the caller has
 * verified native denial. Never called from a reconnect or a startup path.
 */
export function enableRemoteControlServing(root: string, now: number = Date.now()): StoredServingState {
  const dir = join(root, "remote-control");
  const state: StoredServingState = {
    version: 1,
    serving: true,
    updatedAt: new Date(now).toISOString()
  };
  writeAtomic(dir, resolveShareServingStatePath(root), state);
  return state;
}
