/**
 * Runner authority at the native EFFECT boundary (BRIEF r4 §8, §10).
 *
 * The remote agent decides whether a frame is *interesting*; it does not decide
 * whether the workstation may perform the effect. The authoritative check runs
 * on the native side, in the same synchronous turn as the PTY dispatch, and it
 * fails closed by construction:
 *
 * - no wired implementation → `denyAllRunnerAuthority`, which denies everything;
 * - an implementation that throws → deny;
 * - an implementation that answers `undefined` → deny.
 *
 * The identity the check needs (generation, boot id, trunk id, share revision,
 * absolute deadline) is owned by the SHARED types lane B lands in
 * `authority-ids.ts`. This module deliberately does not define them: it only
 * fixes the question the workstation asks and the fail-closed default, so the
 * two lanes cannot drift into two competing authority models.
 */

import type { RunnerAuthorityRefusal as StoredRunnerAuthorityRefusal } from "./runner-authority-store.js";
import type { RemoteRunnerAuthorityIds } from "./authority-ids.js";

/**
 * Why the native effect was refused. `undefined` on an allow.
 *
 * The boundary refuses for reasons that live in several stores, so this
 * vocabulary is the union of all of them: the fail-closed defaults below, the
 * durable runner-authority store's own reasons (imported, never re-listed, so
 * the two cannot drift), and the gate's composition reasons (serving latch,
 * clock anchor, share opt-in).
 */
export type RunnerAuthorityRefusal =
  | "no-runner-authority"
  | "runner-authority-denied"
  | "runner-authority-unavailable"
  /** The gate was built with no identity and the link named none either. */
  | "identity-absent"
  | StoredRunnerAuthorityRefusal
  /** From the gate's own layers: serving latch, clock anchor, share opt-in. */
  | "serving-disabled"
  | "clock-anchor-absent"
  | "clock-anchor-invalid"
  /** The anchor's projected boot deadline, or its UTC bound, has passed (G9). */
  | "clock-anchor-expired"
  /** The anchor's own bound is beyond the qualification limit. */
  | "clock-anchor-uncertain"
  /** The anchor was published for another broker identity (REVUE Q4). */
  | "clock-anchor-identity"
  /** The anchor was published for another deadline (REVUE Q4). */
  | "clock-anchor-deadline"
  | "excluded"
  | "catalogue-stale"
  | "stale-incarnation"
  | "stale-share-revision"
  | "share-mode-not-opt-in"
  | "share-allowlist-unavailable";

export type RunnerAuthorityDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: RunnerAuthorityRefusal };

/**
 * What an effect asks about: the exact session and operation it is about to
 * perform. `revision` is the share revision the frame named (BRIEF §5.6).
 */
export interface RunnerAuthorityRequest {
  readonly sid: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly shareRevision?: string;
  /** The native operation, for the operation-specific bounds of §8. */
  readonly operation: "term.in" | "term.resize" | "term.stop" | "acquire" | "observe" | "sx.input" | "sx.permission" | "sx.claude";
  /** The controller epoch the frame names, if the operation needs one. */
  readonly epoch?: string;
  /** The lease deadline the frame carried, if the operation needs one. */
  readonly leaseExpiresAtMs?: number;
  readonly grantExpiresAtMs?: number;
}

/**
 * The question the boundary asks, and — when the caller knows it — the identity
 * the link it serves under was authenticated as. A check that receives the
 * identity compares it against the published record; a check that receives
 * none can only verify that a record exists, which is why `up` always supplies
 * one.
 */
export type RunnerAuthorityCheck = (
  request: RunnerAuthorityRequest,
  identity?: RemoteRunnerAuthorityIds
) => RunnerAuthorityDecision;

/**
 * The default: no runner authority is wired, so nothing is authorized. This is
 * the stub that stays in place until lane B's `up` supplies the real check.
 */
export const denyAllRunnerAuthority: RunnerAuthorityCheck = () => ({
  allowed: false,
  reason: "no-runner-authority"
});

/**
 * Run ONE check and normalize every abnormal outcome to a denial. A checker
 * that throws or answers nothing has not authorized anything.
 */
export function askRunnerAuthority(
  check: RunnerAuthorityCheck | undefined,
  request: RunnerAuthorityRequest,
  identity?: RemoteRunnerAuthorityIds
): RunnerAuthorityDecision {
  if (check === undefined) return { allowed: false, reason: "no-runner-authority" };
  try {
    const decision: RunnerAuthorityDecision | undefined = check(request, identity);
    if (decision === undefined || decision === null) {
      return { allowed: false, reason: "runner-authority-unavailable" };
    }
    if (decision.allowed === true) return { allowed: true };
    return { allowed: false, reason: decision.reason ?? "runner-authority-denied" };
  } catch {
    return { allowed: false, reason: "runner-authority-unavailable" };
  }
}
