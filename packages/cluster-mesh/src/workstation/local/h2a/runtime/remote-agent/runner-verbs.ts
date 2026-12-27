/**
 * RULING H2A-RA §2.3 and §6: the THREE verbs that must reach a detached runner,
 * from BOTH surfaces that offer them.
 *
 * §2.3 names the surfaces explicitly -- "`down` and `kill` (CLI and local MCP
 * tools)", "`off {sid}` (CLI and MCP, §6)" -- and the socket wiring used to live
 * only in `cli.ts`. The MCP tools therefore wrote durable state and stopped:
 * `h2a_remote_kill` set the latch but left the runner, its trunk link and its
 * socket alive until the two-hour ceiling, `h2a_remote_off` removed the store
 * entry without telling the runner, and `h2a_remote_status` reported the store
 * with no live runner on top.
 *
 * This module is that wiring, in ONE place, so the two surfaces cannot drift
 * apart again. Each function takes the address it must act on -- `root`,
 * `configDir`, `env` -- and never resolves any of them itself: the caller
 * resolved the config dir from ITS env, and a second resolution here is how the
 * CLI and the worker came to address two different stores.
 *
 * Nothing throws. A verb's job is to report a state, not to fail on a missing
 * runner, and `via: "none"` is a complete answer.
 */

import {
  captureDetachedRunnerStopTarget,
  stopDetachedRunner,
  type StopDetachedRunnerResult
} from "./runner-detached.js";
import type { RemoteRunnerControlResponse, RemoteRunnerRecordOptions } from "./runner-control.js";
import { probeRunnerStatus, revokeSessionOnRunner, type RevokeSessionOnRunnerResult } from "./runner-session.js";
import { setRemoteControlKillFlag } from "./service.js";

export { captureDetachedRunnerStopTarget };

/** The address every verb of this module acts on. All three are explicit. */
export interface ReachDetachedRunnerOptions extends RemoteRunnerRecordOptions {
  readonly root: string;
}

/** What a `stop`-shaped verb reports about the runner it reached. */
export interface ReachedRunnerStop extends Pick<StopDetachedRunnerResult, "stopped" | "via" | "response" | "reason" | "evidence"> {}

/** What `off` additionally reports: the runner's own answer to the revoke. */
export interface ReachedRunnerOff extends ReachedRunnerStop {
  readonly runnerRevoke: RevokeSessionOnRunnerResult;
}

/** What `status` reports: the live runner's answer, or `null` for none. */
export interface ReachedRunnerStatus {
  readonly response: RemoteRunnerControlResponse | null;
}

/**
 * `down` and `kill`, in the §2.3 order, against the detached runner.
 *
 * `kill`'s durable half -- the latch that stops any later effect -- is committed
 * FIRST, through `stopDetachedRunner`'s `durable` hook, so a crash between the
 * steps leaves the workstation switched off rather than serving.
 */
export async function reachDetachedRunnerStop(
  verb: "down" | "kill",
  options: ReachDetachedRunnerOptions,
  target?: ReturnType<typeof captureDetachedRunnerStopTarget>
): Promise<ReachedRunnerStop> {
  const address = {
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  };
  const outcome = await stopDetachedRunner(
    { ...address, reason: verb },
    verb === "kill" ? () => ({ killFlagFile: setRemoteControlKillFlag(options.root) }) : undefined,
    target
  );
  // §2.3: a stop that nobody confirmed still must not leave the workstation
  // serving. That is `stopDetachedRunner`'s own job now -- it closes the latch
  // before answering `stopped: false`, so BOTH surfaces that call it inherit
  // the rule and neither of them can forget it.

  return {
    stopped: outcome.stopped,
    via: outcome.via,
    ...(outcome.response !== undefined ? { response: outcome.response } : {}),
    ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    ...(outcome.evidence !== undefined ? { evidence: outcome.evidence } : {})
  };
}

/**
 * `off {sid}`: the durable removal has already happened in the caller, and this
 * is the LIVE half -- tell the runner to close the session too.
 *
 * A revoke nobody acknowledged fails closed inside `revokeSessionOnRunner`
 * (latch closed, runner stopped), so an `off` reports BOTH what the runner said
 * and what the durable store now says.
 */
export async function reachDetachedRunnerOff(
  options: ReachDetachedRunnerOptions & { readonly sid: string; readonly shareRevision?: string }
): Promise<ReachedRunnerOff> {
  const revoked = await revokeSessionOnRunner({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    sid: options.sid,
    ...(options.shareRevision !== undefined ? { shareRevision: options.shareRevision } : {})
  });
  return {
    stopped: revoked.stoppedRunner,
    via: revoked.stop?.via ?? "none",
    ...(revoked.stop?.reason !== undefined ? { reason: revoked.stop.reason } : {}),
    ...(revoked.stop?.evidence !== undefined ? { evidence: revoked.stop.evidence } : {}),
    runnerRevoke: revoked
  };
}

/**
 * `status`: what the LIVE runner answers, on top of what the durable store says.
 *
 * A runner that does not answer is `null`, never an error: `status` is the verb
 * an operator runs when something has gone wrong.
 */
export async function reachDetachedRunnerStatus(
  options: ReachDetachedRunnerOptions & Pick<import("./runner-session.js").ProbeRunnerStatusOptions, "signal" | "onProgress">
): Promise<ReachedRunnerStatus> {
  const response = await probeRunnerStatus({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {})
  });
  return { response };
}

