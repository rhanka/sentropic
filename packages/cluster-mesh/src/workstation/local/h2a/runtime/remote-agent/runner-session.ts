/**
 * RULING H2A-RA §2.3 (the `off` half) and §2.2 step 5 (`status`).
 *
 * `off {sid}` and `status` are typed in a DIFFERENT process from the runner, so
 * the durable files alone are not enough:
 *
 * - `off` must tell the LIVE worker to close the session, or a share stays
 *   closed on disk while the runner keeps publishing it. §2.3 bounds that
 *   conversation at 500 ms for an `{ ack: true }`; on timeout the sharing latch
 *   closes globally and the runner is stopped, because a revoke nobody
 *   acknowledged is exactly the case that must fail closed.
 * - `status` must combine the durable store with a `{ op: "status" }` probe, and
 *   a non-answering socket must read as "no runner" rather than as an error.
 *
 * Both functions answer, never throw: the caller is a CLI verb whose job is to
 * print a state.
 */

import {
  sendRemoteRunnerControl,
  type RemoteRunnerControlResponse,
  type RemoteRunnerRecordOptions
} from "./runner-control.js";
import { disableRemoteControlServing } from "./serving-state.js";
import { stopDetachedRunner, type StopDetachedRunnerResult } from "./runner-detached.js";

/** §2.3: the `off` acknowledgement deadline. */
export const REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS = 500 as const;

export interface RevokeSessionOnRunnerOptions extends RemoteRunnerRecordOptions {
  readonly sid: string;
  readonly shareRevision?: string;
  readonly ackTimeoutMs?: number;
  /** Set when the caller also wants the runner stopped on a failed ack. */
  readonly root?: string;
}

export interface RevokeSessionOnRunnerResult {
  /** The runner acknowledged the closure. */
  readonly acked: boolean;
  /** Why not, when it did not: the socket's own reason. */
  readonly reason?: string;
  /** The sharing latch was closed because the ack never came. */
  readonly latchedClosed: boolean;
  /** The runner was stopped because it never acknowledged. */
  readonly stoppedRunner: boolean;
  /** Evidence from the fallback stop, when attempted. */
  readonly stop?: Pick<StopDetachedRunnerResult, "via" | "reason" | "evidence"> & { readonly code?: string };
}

/**
 * Send `{ op: "revoke-session" }` and require `{ ack: true }`.
 *
 * A worker with no runner answers `no-runner`, which is NOT an ack: it means the
 * session was never published, so the durable removal already did the whole job
 * and there is nothing to stop.
 */
export async function revokeSessionOnRunner(
  options: RevokeSessionOnRunnerOptions
): Promise<RevokeSessionOnRunnerResult> {
  const response: RemoteRunnerControlResponse = await sendRemoteRunnerControl(
    { ...options, timeoutMs: options.ackTimeoutMs ?? REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS },
    {
      op: "revoke-session",
      sid: options.sid,
      ...(options.shareRevision !== undefined ? { shareRevision: options.shareRevision } : {})
    }
  );

  if (response.ok) return { acked: true, latchedClosed: false, stoppedRunner: false };
  if (response.reason === "no-runner") {
    // Nothing is serving this session: the durable removal is the whole answer.
    return { acked: false, reason: response.reason, latchedClosed: false, stoppedRunner: false };
  }

  // §2.3: the ack is missing, so the sharing latch closes globally (the deny the
  // NEXT operation meets) and the runner is told to stop. Both are fail-closed.
  let latchedClosed = false;
  try {
    if (options.root !== undefined) {
      disableRemoteControlServing(options.root);
      latchedClosed = true;
    }
  } catch {
    // The latch itself failed; the caller still sees `acked: false`.
  }
  let stopped: StopDetachedRunnerResult | undefined;
  if (options.root !== undefined) {
    stopped = await stopDetachedRunner({
      root: options.root,
      ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
      reason: "ack-timeout"
    });
  }
  const code = stopped?.response?.ok === false ? stopped.response.code : undefined;
  return {
    acked: false,
    reason: response.reason,
    latchedClosed,
    stoppedRunner: stopped?.stopped ?? false,
    ...(stopped && { stop: {
      via: stopped.via,
      ...(stopped.reason !== undefined ? { reason: stopped.reason } : {}),
      ...(stopped.evidence !== undefined ? { evidence: stopped.evidence } : {}),
      ...(code !== undefined ? { code } : {})
    } })
  };
}

export interface ProbeRunnerStatusOptions extends RemoteRunnerRecordOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onProgress?: () => void;
}

/** The runner's own answer, or `null` when no runner is reachable. */
export async function probeRunnerStatus(
  options: ProbeRunnerStatusOptions
): Promise<RemoteRunnerControlResponse | null> {
  const response = await sendRemoteRunnerControl(
    { ...options, timeoutMs: options.timeoutMs ?? REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS },
    { op: "status" }
  );
  // `no-runner` and `runner-gone` are the ABSENCE of a runner, not a failure of
  // `status`: the durable state is still reported, with no live runner on top.
  if (!response.ok && (response.reason === "no-runner" || response.reason === "runner-gone")) {
    return null;
  }
  return response;
}
