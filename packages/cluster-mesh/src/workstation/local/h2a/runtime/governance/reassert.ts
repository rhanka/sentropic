/**
 * B4 (bridge re-registration): an attachment re-asserts what it still holds.
 *
 * A presence row is only ever reaped or deleted; nothing re-published it. After
 * a sweep (or a central reconnect, which regenerates the row's consumers) a live
 * session stayed invisible — and because the conductor election folds claims
 * over LIVE candidates only, its claim silently voided too. Every `h2a_run` then
 * refused with "requires a live conductor".
 *
 * This is the repair, on the same heartbeat the bridge already runs:
 *  1. re-publish the presence if the row vanished (idempotent; never after an
 *     explicit close, never for a session this process no longer holds);
 *  2. re-assert the claim so the election finds it again — never over another
 *     LIVE session's claim (typed conflict, log untouched) and never on a
 *     claim a release took away.
 *
 * Retries are bounded and failures are reported, never retried forever.
 */

import { canonicalAddress, listPresence } from "../local-files/index.js";
import {
  reassertHeldConductorClaim,
  type ClaimReassertResult,
  type ConductorClaimEvent
} from "./claims.js";

/** One presence row, as the election reads it. */
export interface ReassertSession {
  readonly sessionId: string;
  readonly instance: string;
  readonly workspace?: { readonly id: string; readonly path?: string } | undefined;
}

/** What the bridge can reach: a liveness view, a publisher, and the claim log. */
export interface ReassertPorts {
  /** True while this process still holds a LIVE (not closed) session id. */
  readonly holds: (sessionId: string) => boolean;
  /** (Re)publish a row; must be idempotent for an intact row. */
  readonly publish: (sessionId: string) => Promise<{ repaired: boolean }> | { repaired: boolean };
  /** The claim log as read (the caller owns the store). */
  readonly readClaims?: (() => readonly ConductorClaimEvent[]) | undefined;
  /** Canonical instances of the live presence rows of a workspace. */
  readonly liveInWorkspace: (workspaceId: string) => readonly string[];
  /** Append a claim event (production: `appendConductorClaim`). */
  readonly appendClaim: (event: ConductorClaimEvent) => void;
  /**
   * The claim store's root, used ONLY when `readClaims` is absent. A port that
   * reads the log itself never needs it; passing a sentinel here would fold a
   * log nobody wrote to and re-assert a claim the workspace already holds.
   */
  readonly claimsRoot?: string | undefined;
  readonly now?: () => string;
}

export interface ReassertResult {
  readonly repaired: boolean;
  readonly reasserted: boolean;
  readonly conflict?: NonNullable<ClaimReassertResult["conflict"]>;
  readonly attempts: number;
  readonly error?: string;
}

/** Three attempts bound a sick store without hiding a genuinely transient race. */
export const REASSERT_MAX_ATTEMPTS = 3;

/**
 * Re-assert what the attachment still holds, in one place:
 *
 *  1. the PRESENCE — re-published when this process still holds the session and
 *     the row vanished. Idempotent by construction (the publisher only writes
 *     when the row is gone), so a healthy heartbeat changes nothing;
 *  2. the CLAIM — reported as holding again once the holder is visible, and
 *     re-appended after a sweep so the election finds it in the log too.
 *     Another LIVE session's claim is never taken over: typed conflict.
 *
 * Runs on the heartbeat the bridge already schedules, so a sweep is repaired
 * within one interval instead of requiring a restart. Retries are bounded.
 */
export async function reassertAttachment(
  session: ReassertSession,
  ports: ReassertPorts,
  options: { readonly maxAttempts?: number } = {}
): Promise<ReassertResult> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? REASSERT_MAX_ATTEMPTS);
  // Close is a decision: a closed id is never re-registered, and its claim is
  // not re-asserted on this process's behalf either.
  if (!ports.holds(session.sessionId)) {
    return { repaired: false, reasserted: false, attempts: 0 };
  }

  let repaired = false;
  let attempts = 0;
  let lastError: string | undefined;
  // The counter advances INSIDE the body: a `break` in a for-update loop leaves
  // `attempts` at its pre-increment value, which would report zero attempts.
  for (; attempts < maxAttempts;) {
    attempts++;
    try {
      const outcome = await ports.publish(session.sessionId);
      repaired = outcome.repaired;
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  if (lastError !== undefined) {
    return { repaired: false, reasserted: false, attempts, error: lastError };
  }

  const workspaceId = session.workspace?.id;
  if (workspaceId === undefined || !ports.holds(session.sessionId)) return { repaired, reasserted: false, attempts };
  // The repair is only meaningful once the presence is visible again, so the
  // liveness view is read AFTER the publish. A repaired row is read back from
  // the store, so it can still be absent here for a beat (a stale reader, a
  // store that answers late); this attachment is alive by construction — it
  // just held a live id — so it is counted live rather than left to the store.
  // The log is read at the same instant, for the same reason: an earlier
  // snapshot could already be stale against a release that landed in between.
  const live = new Set(
    ports.liveInWorkspace(workspaceId).map((instance) => canonicalAddress(instance))
  );
  const self = canonicalAddress(session.instance);
  live.add(self);
  const claim = reassertHeldConductorClaim({
    root: ports.claimsRoot ?? "",
    workspaceId,
    instance: session.instance,
    isLive: (instance) => instance === self || live.has(instance),
    append: (event) => ports.appendClaim(event),
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.readClaims ? { read: ports.readClaims } : {})
  });
  return {
    repaired,
    reasserted: claim.reasserted,
    ...(claim.conflict ? { conflict: claim.conflict } : {}),
    attempts
  };
}

/**
 * Canonical instances of the LIVE presence rows of a workspace.
 *
 * The election only counts rows that are live AND attributed, so the claim
 * guard must use that same rule — otherwise a claim could be re-asserted while
 * another session is genuinely conducting.
 */
export function liveWorkspaceInstances(root: string, workspaceId: string): string[] {
  const target = canonicalAddress(workspaceId);
  return listPresence(root, { sweep: false })
    .filter((session) => session.workspace?.id !== undefined &&
      canonicalAddress(session.workspace.id) === target)
    .map((session) => canonicalAddress(session.instance));
}
