/**
 * H2A-RA r4 (BRIEF §8 "The native host independently requires: valid active
 * runner + current authenticated trunk identity + unexpired broker-generation
 * authority + … exact native session identity + current share revision +
 * qualified clock + no local deny or kill state", §5.5):
 *
 * THE single check the effect boundary calls, composing every authority that
 * must hold at once:
 *
 * 1. the durable runner authority (§8, §10) — an exact tuple that has not
 *    expired and whose runner still owns the lock;
 * 2. the runner's SERVING latch (§6.3) — a latched runner serves nothing;
 * 3. the published qualified clock anchor — a deadline is only judgeable on a
 *    clock the host has sampled;
 * 4. the session's current share opt-in (§5.4, §5.6) — the exact triple and,
 *    when the frame names one, the exact share revision.
 *
 * Every layer answers a refusal; none throws. The purpose is that the boundary
 * asks ONE question, so a future caller cannot satisfy a subset of the
 * requirements by wiring only one of the pieces.
 */

import { readPublishedQualifiedClock } from "./qualified-clock-anchor.js";
import { checkQualifiedClock } from "./qualified-clock.js";
import {
  readShareOptIn,
  withShareGateDecision,
  type ShareGateFailureReason
} from "./share-allowlist.js";
import {
  isRunnerAuthorityCurrent,
  readBootMs,
  readRunnerAuthority,
  type RunnerAuthorityStoreOptions
} from "./runner-authority-store.js";
import { readRemoteControlServingState } from "./serving-state.js";
import type { RunnerAuthorityCheck, RunnerAuthorityDecision, RunnerAuthorityRequest } from "./runner-authority.js";
import type { RemoteRunnerAuthorityIds } from "./authority-ids.js";

export interface NativeEffectGateOptions extends RunnerAuthorityStoreOptions {
  readonly root: string;
  /**
   * The authenticated trunk identity this workstation serves under. Without it
   * the durable record alone would be enough, and a record left by another
   * broker generation would authorize effects for a link this host does not
   * hold.
   */
  readonly identity?: RemoteRunnerAuthorityIds;
}

/** Why the gate refused, over and above the per-store reasons. */
export type NativeEffectGateRefusal =
  | "serving-disabled"
  | "clock-anchor-absent"
  | "clock-anchor-invalid"
  | "clock-anchor-expired"
  | "clock-anchor-uncertain"
  | "clock-anchor-identity"
  | "clock-anchor-deadline"
  | ShareGateFailureReason;

/**
 * Build the gate for a runner from its own store locations.
 *
 * REVUE DELTA PR #691 A: this is the module `up` must call. It binds a gate to
 * an identity instead of leaving the check to read the record and ask it about
 * itself — a comparison that can only answer "a record exists".
 *
 * Two identities exist, and they are both used:
 *
 * 1. the one the LIVE link was authenticated as, supplied by the caller on
 *    every check (`up` hands its trunk client, which passes what its own
 *    `ready` named). When these differ from the published record the gate
 *    refuses, which is the case the review's scenario describes: a record a
 *    concurrent `up` rewrote under a foreign broker generation, advertising a
 *    link this process does not hold.
 * 2. the one the published record names, read here once as the gate's floor.
 *    Before any `ready` this is the only identity that exists, and it is what
 *    lets a boundary built ahead of the handshake answer at all.
 *
 * A gate with neither refuses `identity-absent`: a check that can never produce
 * a mismatch has no business authorizing a production effect.
 */
export function createRunnerEffectGate(
  options: RunnerAuthorityStoreOptions & { readonly root: string }
): RunnerAuthorityCheck {
  const read = readRunnerAuthority(options);
  const identity =
    read.state === "valid"
      ? {
          brokerGeneration: read.record.brokerGeneration,
          bootId: read.record.bootId,
          trunkId: read.record.trunkId
        }
      : undefined;
  return createNativeEffectGate({ ...options, ...(identity !== undefined ? { identity } : {}) });
}

/**
 * Build the `RunnerAuthorityCheck` the terminal input asks in the same
 * synchronous turn as the PTY dispatch.
 */
export function createNativeEffectGate(options: NativeEffectGateOptions): RunnerAuthorityCheck {
  return (request: RunnerAuthorityRequest, bound?: RemoteRunnerAuthorityIds): RunnerAuthorityDecision => {
    // 1. The runner authority. The record is read FIRST, so an absent,
    //    unreadable, expired or runner-less authority keeps reporting its own
    //    reason instead of being masked by the identity question below.
    const record = readRunnerAuthority(options);
    if (record.state !== "valid") return { allowed: false, reason: record.reason };

    // 2. The identity the record is matched against. In order: the one the LIVE
    //    link was authenticated as, then the one this gate was built with.
    //    Neither is "ask the record about itself": that comparison can only ever
    //    answer "a record exists", and it can never produce the generation,
    //    boot or trunk mismatches §8 requires.
    const identity = bound ?? options.identity;
    if (identity === undefined) return { allowed: false, reason: "identity-absent" };
    const authority = isRunnerAuthorityCurrent(identity, options);
    if (!authority.valid) return { allowed: false, reason: authority.reason };

    // 2. The runner-wide serving latch (§6.3). Checked before anything per
    // session: a latched runner serves nothing at all.
    if (!readRemoteControlServingState(options.root).serving) {
      return { allowed: false, reason: "serving-disabled" };
    }

    // 3. The qualified clock the deadlines were matched to (Q4/G9). Having an
    // anchor is not the question: the anchor is ONE record pairing a sample with
    // the deadline it was taken for and the identity that deadline belongs to,
    // and all three must be the ones this effect runs under. A boot clock the
    // host cannot read refuses, never "zero elapsed".
    const anchor = readPublishedQualifiedClock({ root: options.root });
    if (anchor.state === "absent") return { allowed: false, reason: "clock-anchor-absent" };
    if (anchor.state === "invalid") return { allowed: false, reason: "clock-anchor-invalid" };
    const record0 = record.record;
    if (
      anchor.anchor.brokerGeneration !== record0.brokerGeneration ||
      anchor.anchor.bootId !== record0.bootId ||
      anchor.anchor.trunkId !== record0.trunkId
    ) {
      return { allowed: false, reason: "clock-anchor-identity" };
    }
    // A sample published for a DIFFERENT deadline says nothing about this one.
    // Reprojecting it here is exactly the extension §7 forbids, and refusing
    // makes a crash between the two files fail closed rather than open.
    if (anchor.anchor.boundExpiresAtMs !== record0.authorityExpiresAtMs) {
      return { allowed: false, reason: "clock-anchor-deadline" };
    }
    const bootNowMs = readBootMs(options);
    if (bootNowMs === null) return { allowed: false, reason: "clock-anchor-invalid" };
    const clock = checkQualifiedClock(
      anchor.anchor.sample,
      anchor.anchor.boundExpiresAtMs,
      anchor.anchor.bootDeadlineMs,
      bootNowMs
    );
    if (clock.state === "expired") return { allowed: false, reason: "clock-anchor-expired" };
    if (clock.state === "refused") {
      return {
        allowed: false,
        reason: clock.reason === "clock-uncertain" ? "clock-anchor-uncertain" : "clock-anchor-invalid"
      };
    }

    const chat = request.operation === "sx.input" || request.operation === "sx.permission";
    if (chat) {
      if (typeof request.epoch !== "string" || !/^[1-9]\d*$/.test(request.epoch) ||
          !Number.isSafeInteger(Number(request.epoch))) return { allowed: false, reason: "runner-authority-denied" };
      for (const deadline of [request.leaseExpiresAtMs, request.grantExpiresAtMs]) {
        const bound = checkQualifiedClock(anchor.anchor.sample, deadline, undefined, bootNowMs);
        if (bound.state !== "valid") return { allowed: false, reason: "clock-anchor-deadline" };
      }
    }

    // 4. The share the session lives under, re-read under the shared lock. The
    // effect passed to `enqueue` is empty on purpose: the boundary performs its
    // own dispatch after the gate returns, and running it inside this critical
    // section would let a revocation block a PTY write it already authorized.
    const entry = readShareOptIn({ sid: request.sid, configDir: options.configDir, env: options.env });
    const gate = withShareGateDecision(
      {
        sid: request.sid,
        ...(chat ? { liveChat: true } : {}),
        hostGeneration: request.generation,
        incarnation: request.incarnation,
        ...(request.shareRevision !== undefined ? { shareRevision: request.shareRevision } : {}),
        ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
        ...(options.env !== undefined ? { env: options.env } : {})
      },
      () => {}
    );
    if (!gate.allowed) return { allowed: false, reason: gate.reason };
    // A `sid` with no entry at all is not shared: `withShareGateDecision`
    // answers `stale-incarnation`, and an entry that exists but names another
    // revision cannot slip through the three-field match above.
    if (entry === undefined) return { allowed: false, reason: "stale-incarnation" };
    return { allowed: true };
  };
}
