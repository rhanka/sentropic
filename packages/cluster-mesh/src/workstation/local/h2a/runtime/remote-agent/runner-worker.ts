/**
 * RULING H2A-RA §2.2: `h2a remote __runner-worker`, the detached worker `up`
 * spawns. It is NOT a public verb: it is the other half of one process
 * hand-off, and every verb an operator types reaches it through
 * `runner-control.ts`.
 *
 * WHY THIS FILE IS SMALL. The previous incarnation carried a `flock(1)` child
 * of its own on `{configDir}/remote-runner.lock`; the addendum (Q1) drops that
 * lock and keeps `runner-lock.ts` (`.runner.lock`) as the SOLE slot, because
 * `isRunnerAuthorityCurrent()` reads that record and a second lock could
 * disagree with it. The `flock` holder was also a second process that outlived
 * a `SIGKILL`ed worker.
 *
 * WHAT BOUNDS THE WORKER'S LIFETIME, in the order it is armed:
 *
 * 1. It refuses to start at all if it was not started by `up` (no IPC pipe) or
 *    if it carries another worker's marker -- a worker never spawns a worker.
 * 2. The worker outlives its parent after flushing the startup verdict.
 * 3. The first ready replaces the startup ceiling with the broker's hard deadline.
 * 4. Every exit runs the same cleanup: control socket closed, record removed,
 *    runner stopped.
 */

import { randomBytes } from "node:crypto";
import { LOCAL_MODULE_READY } from "../../../module-process.js";
import { REMOTE_PAUSED, REMOTE_STANDBY } from "../../../remote-module.js";
import type { RemoteEnvironment } from "../../../remote-setting.js";
import { prepareAutomaticStart } from "./auto-start.js";
import { runLocalCli } from "../../../cli.js";
export { enableRemoteAutoStart } from "./auto-start.js";

/** The host routes `h2a remote service run|stop|uninstall` here and ends with the returned code. */
export const runRemoteServiceCli = (args: readonly string[]): Promise<number> => runLocalCli(["remote", ...args]);

import { makeLockRec } from "../local-files/succession-lock.js";
import { readRemoteControlServingState, stopStamp } from "./serving-state.js";
import { acquireRunnerLock } from "./runner-lock.js";
import {
  clearRemoteRunnerRecord,
  installRunnerWorkerLifetimeDeadline,
  installRunnerWorkerParentDeathHandler,
  remoteRunnerSocketPath,
  reportRemoteRunnerStartup,
  runnerMayBeRunning,
  startRemoteRunnerControlServer,
  tolerateClosedStderr,
  writeRemoteRunnerRecord,
  type RemoteRunnerControlRequest,
  type RemoteRunnerControlResponse,
  type RemoteRunnerControlServer,
  type RemoteRunnerRecordOptions
} from "./runner-control.js";
import {
  activeRemoteUpRunner,
  drainRemoteUpRunnerForCli,
  productionUpWiring,
  startRemoteUpRunnerForCli,
  stopRemoteUpRunnerForCli,
  type CliUpRunnerOptions
} from "./cli-up-runner.js";
import { REMOTE_DRAIN_MAX_MS, REMOTE_KILL_DRAIN_MAX_MS, REMOTE_UP_ENROLMENT_ENV } from "./up-runner.js";

export interface RemoteRunnerWorkerOptions extends RemoteRunnerRecordOptions {
  readonly automatic?: CliUpRunnerOptions["automatic"];
  readonly clientVersion?: string;
  readonly root: string;
  /** Test-only opt-in for the parent-death guard. */
  readonly parentPid?: number;
  readonly maxLifetimeMs?: number;
  /**
   * H9: the transport and native host the worker serves through.
   *
   * Production passes nothing and gets `productionUpWiring`; a test passes the
   * fake peer and the fake PTY host, because the point of a drain test is that
   * everything EXCEPT those two is the real serving path: the control socket,
   * the record, the serving latch, the durable authority, the bridge, the lease
   * port and the `bye`.
   */
  readonly wiring?: Pick<
    CliUpRunnerOptions,
    | "connector"
    | "contract"
    | "catalogue"
    | "catalogueSource"
    | "bridge"
    | "input"
    | "scope"
    | "qualifiedClockSources"
    | "readBootMs"
    | "clock"
  >;
}

export type RemoteRunnerWorkerResult =
  | { readonly ok: true; readonly pid: number; readonly runnerId: string; readonly socketPath: string; readonly cleanup: () => void }
  | { readonly ok: false; readonly reason: string; readonly message?: string };

// The first stop clears the active runner synchronously. Share its result
// and let a joining socket stop wait for the same file cleanup.
function workerShutdown() {
  let stopping: ReturnType<typeof drainRemoteUpRunnerForCli> | undefined;
  let replies = 0;
  let flushed: (() => void) | undefined;
  function drain(reason: string) {
    const deadlineMs = reason === "killed" ? REMOTE_KILL_DRAIN_MAX_MS : REMOTE_DRAIN_MAX_MS;
    return stopping ??= drainRemoteUpRunnerForCli(reason, {
      deadlineMs, ...(reason === "killed" && { downPending: () => replies > 0 })
    });
  }
  return {
    stopped: () => stopping !== undefined,
    stop() {
      replies++;
      return drain("down");
    },
    answered(exit: () => void) {
      if (--replies === 0) (flushed ?? exit)();
    },
    async finish(reason: string) {
      try {
        await drain(reason);
      } finally {
        // Resuming the CLI before socket.end's callback can lose the report.
        if (replies) await new Promise<void>(resolve => { flushed = resolve; });
      }
    }
  };
}

/**
 * Start the worker. Every refusal is RETURNED, not exited, so a test can drive
 * this function directly; `runRemoteRunnerWorkerCli` is what turns a verdict
 * into a process.
 */
export function startRemoteRunnerWorker(
  options: RemoteRunnerWorkerOptions
): Promise<RemoteRunnerWorkerResult> {
  return startWorker(options, workerShutdown());
}

async function startWorker(
  options: RemoteRunnerWorkerOptions,
  shutdown: ReturnType<typeof workerShutdown>
): Promise<RemoteRunnerWorkerResult> {
  let control: RemoteRunnerControlServer | null = null;
  const runnerId = randomBytes(16).toString("base64url");
  // Binding the deterministic socket can unlink a previous listener. Own
  // the same slot as the effect gate throughout bind, publication and teardown.
  if (runnerMayBeRunning(options)) {
    return { ok: false, reason: "runner-lock-held", message: "Another Remote process may still be running." };
  }
  const claim = acquireRunnerLock({ ...options, waitMs: 0 });
  if (!claim.ok) return claim;
  let running = false;
  const release = (): void => {
    if (!claim.handle.held()) return;
    control?.close();
    control = null;
    clearRemoteRunnerRecord(options, runnerId);
    claim.handle.release();
  };
  const cleanup = (): void => {
    if (activeRemoteUpRunner()?.runnerIncarnation === claim.handle.owner.token) {
      stopRemoteUpRunnerForCli("worker-shutdown");
    }
    release();
  };

  try {
    const initial = (options.env ?? process.env).H2A_REMOTE_UP_STAMP ?? stopStamp(options.root);
    const stopped = () => shutdown.stopped() || initial !== stopStamp(options.root);
    const socketPath = remoteRunnerSocketPath(options);
    const started = await startRemoteRunnerControlServer({
      ...options,
      runnerId,
      socketPath,
      handle: async (
        request: RemoteRunnerControlRequest
      ): Promise<RemoteRunnerControlResponse> => {
        if (request.op !== "stop") return handleWorkerControl(request, runnerId);
        // H9 (review amendment 11): drain BEFORE answering, so the answer is
        // only sent once the runner lock is released and the record is cleared.
        // A `down` that answered while the old worker still held either would
        // let the next `up` be told a runner is active -- or be refused the lock
        // -- for a worker that is already leaving.
        const report = await shutdown.stop();
        return {
          ok: true, op: "stop", running: false, runnerId, pid: process.pid,
          ...(report && { drained: report.drained, timedOut: report.timedOut })
        };
      },
      // The process leaves only AFTER its answer is flushed: a worker that exits
      // first makes `down` report a stop it never heard back from (audit G18).
      onAnswered: (response: RemoteRunnerControlResponse): void => {
        if (response.op !== "stop" || (!response.ok && response.reason !== "handler-failed")) return;
        shutdown.answered(() => {
          cleanup();
          process.exit(response.ok ? 0 : 1);
        });
      }
    });
    if (!started.ok) {
      return {
        ok: false,
        reason: started.reason,
        ...(started.message !== undefined ? { message: started.message } : {})
      };
    }
    control = started.server;
    if (stopped()) return { ok: false, reason: "local-stop-changed" };

    // H9: the wiring is a seam, not a hardcode. Production passes nothing and
    // gets the WebSocket transport and the real catalogue projector; a drain
    // test passes its fake peer and PTY host so everything else stays real.
    const wiring =
      options.wiring ??
      productionUpWiring({
        automatic: options.automatic,
        root: options.root,
        configDir: options.configDir!,
        env: options.env ?? process.env
      });
    const runner = startRemoteUpRunnerForCli({
      automatic: options.automatic,
      clientVersion: options.clientVersion,
      root: options.root,
      configDir: options.configDir!,
      env: options.env ?? process.env,
      ...wiring,
      worker: {
        slot: { ...claim.handle, release }, stopped,
        publish: () => writeRemoteRunnerRecord(options, {
          pid: process.pid, runnerId, socketPath, provenance: makeLockRec(claim.handle.owner.token),
          clientVersion: options.clientVersion,
          site: (options.env ?? process.env)[REMOTE_UP_ENROLMENT_ENV.endpoint]?.replace(/^wss:\/\//, "").split("/")[0]
        })
      }
    });
    if (!runner.ok) {
      return {
        ok: false,
        reason: runner.reason ?? "runner-start-failed",
        ...(runner.message !== undefined ? { message: runner.message } : {})
      };
    }
    running = true;
    return { ok: true, pid: process.pid, runnerId, socketPath, cleanup };
  } catch (err) {
    return { ok: false, reason: "worker-failed", message: (err as Error).message };
  } finally {
    if (!running) release();
  }
}

function handleWorkerControl(
  request: Exclude<RemoteRunnerControlRequest, { op: "stop" }>,
  runnerId: string
): RemoteRunnerControlResponse {
  if (request.op === "status") {
    const runner = activeRemoteUpRunner();
    return {
      ok: true,
      op: "status",
      running: runner !== null,
      runnerId,
      pid: process.pid,
      state: runner?.status().state ?? "idle"
    };
  }
  // `revoke-session` is answered by the runner's own revocation path; a worker
  // with no runner has nothing to revoke and says so instead of acking.
  const runner = activeRemoteUpRunner();
  if (runner === null) {
    return { ok: false, op: request.op, reason: "no-runner" };
  }
  runner.revokeSession(request.sid);
  return { ok: true, op: request.op, running: true, runnerId, ack: true };
}

/** The worker's half of a refusal: nothing left to run, nothing left to hold. */
export interface RefusedRunnerWorkerExit {
  /** Release the control channel and the record the worker published. */
  readonly cleanup: () => void;
}

/**
 * Leave a REFUSED worker's process, and leave it NOW.
 *
 * `process.exitCode = 1; return 1;` only sets the code the process will use when
 * it exits, and nothing made it exit: `installRunnerWorkerLifetimeDeadline` is
 * deliberately not unref'd, so it alone held the loop open for the full two-hour
 * ceiling. A refused worker then sat there with the serving latch raised, no
 * socket and no record -- unreachable by `down`, `kill` and `status`, which is
 * exactly the leak this branch exists to close.
 *
 * The verdict has already been reported when this runs, so the caller learns
 * everything it is going to learn; a refusal has no further observable effect to
 * keep alive.
 *
 * Returns the code rather than exiting, so a test can drive this function
 * directly and see BOTH halves: that the process is asked to leave, and that it
 * leaves with 1.
 */
export function exitRefusedRunnerWorker(options?: RefusedRunnerWorkerExit): number {
  try {
    options?.cleanup();
  } finally {
    process.exit(1);
  }
  return 1;
}

export type RunnerWorkerLifetimeDecision = { readonly action: "keep" } | { readonly action: "clear" } | { readonly action: "arm-hard"; readonly delayMs: number };
export function decideRunnerWorkerLifetime(o: { readonly injected: boolean; readonly state: string; readonly hardRemainingMs: number | null }): RunnerWorkerLifetimeDecision {
  if (o.state !== "ready" || (!o.injected && o.hardRemainingMs === null)) return { action: "keep" };
  if (o.injected) return { action: "clear" };
  return { action: "arm-hard", delayMs: o.hardRemainingMs! };
}

/** The host has registered its native ports. Never dispatch this entry through interactive up. */
export async function runRemoteAutoStartWorker(env: RemoteEnvironment, clientVersion?: string): Promise<number> {
  if (!process.connected || !process.send || env.H2A_REMOTE_RUNNER_WORKER !== "1") return REMOTE_PAUSED;
  const prepared = await prepareAutomaticStart(env);
  if ("exit" in prepared) {
    process.stderr.write(`Remote: ${prepared.reason}\n`);
    return prepared.exit;
  }
  if (!process.connected) return 1;
  return runRemoteRunnerWorkerCli({ ...prepared, clientVersion });
}

/**
 * The CLI entry for `h2a remote __runner-worker`.
 *
 * The two guards come BEFORE any side effect: a worker that was not spawned by
 * `up` and a worker that carries another worker's marker both refuse, so no
 * amount of argv or environment shuffling turns this into a fan-out.
 */
export async function runRemoteRunnerWorkerCli(
  options: RemoteRunnerWorkerOptions
): Promise<number> {
  if (options.env?.SENTROPIC_REMOTE_START && !options.automatic) return REMOTE_PAUSED;
  if (typeof process.send !== "function") {
    process.stderr.write(
      "h2a remote __runner-worker: refusing to start outside a detached `up` (no IPC channel)\n"
    );
    return 1;
  }
  tolerateClosedStderr();
  const shutdown = workerShutdown();
  const result = await startWorker(options, shutdown);
  if (options.automatic && !result.ok) {
    if (result.reason === "runner-lock-held") return REMOTE_STANDBY;
    return result.reason === "automatic-start-disabled" ? REMOTE_PAUSED : 1;
  }
  // Armed BEFORE the verdict is reported, and on BOTH outcomes. A worker that
  // refused still holds the whole module graph: leaving it alive until the
  // parent kills it is precisely how a refused `up` leaked a process per run.
  const onDie = (): void => {
    if (result.ok) result.cleanup();
  };
  if (options.parentPid !== undefined) {
    installRunnerWorkerParentDeathHandler({ parentPid: options.parentPid, onDie, testOnly: true });
  }
  let finishing: Promise<void> | undefined;
  const finish = (reason: string) => finishing ??= shutdown.finish(reason).finally(onDie);
  const fail = (): never => {
    process.stderr.write("Remote stop-unconfirmed. Remote may restart. Retry remote down.\n");
    process.exit(1);
  };
  // The lifetime timer exits zero when its callback settles.
  const drain = (reason: string) => finish(reason).catch(fail);
  const exit = (): never => process.exit(0);
  // Keep handling repeats until exit. A second signal must not restore the
  // default action and interrupt an in-flight drain.
  const onSignal = (reason: string) => {
    if (!finishing) void finish(reason).then(exit, fail);
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const injectedLifetime = options.maxLifetimeMs !== undefined;
  // The supervised worker has a parent and a pinned deadline even before ready.
  // Keep the detached startup ceiling and explicit test limits for their original callers.
  let disarmLifetime = options.automatic && !injectedLifetime ? () => {} : installRunnerWorkerLifetimeDeadline({
    ...(options.maxLifetimeMs !== undefined ? { maxLifetimeMs: options.maxLifetimeMs } : {}),
    onDie: drain
  });
  const ended = new Promise<string>((resolve) => {
    const client = activeRemoteUpRunner()?.client;
    client?.watchWorkerLifetime(() => {
      const hardRemainingMs = client.getHardExpiryRemainingMs();
      const decision = decideRunnerWorkerLifetime({ injected: injectedLifetime, state: "ready", hardRemainingMs });
      if (decision.action !== "arm-hard") return;
      disarmLifetime();
      disarmLifetime = installRunnerWorkerLifetimeDeadline({ maxLifetimeMs: decision.delayMs, onDie: drain });
    }, resolve);
  });
  if (options.automatic) {
    process.once("disconnect", () => onSignal("disconnect"));
    if (!process.connected) onSignal("disconnect");
    else process.send(LOCAL_MODULE_READY, (err: Error | null) => { if (err) onSignal("disconnect"); });
  } else await new Promise<void>((resolve) => {
    const verdict = result.ok ? { ok: true, pid: result.pid, runnerId: result.runnerId } : { ok: false, reason: result.reason, ...(result.message !== undefined ? { message: result.message } : {}) };
    reportRemoteRunnerStartup(verdict, () => { try { process.disconnect?.(); } catch {} resolve(); });
  });
  if (!result.ok) {
    // The verdict is out, so the hand-off is over: leave immediately rather than
    // leave an exit code for a process that was never going to reach an exit.
    // startWorker released its own resources before reporting. The slot
    // (and the address book) may already belong to another worker.
    return exitRefusedRunnerWorker();
  }

  // Finish the terminal event and flush startup IPC before closing the worker.
  const cause = await ended;
  disarmLifetime();
  // The client can observe the durable down before its socket request arrives.
  const down = cause === "disabled" && readRemoteControlServingState(options.root).reason === "down";
  return finish(down ? "down" : cause).then(exit, fail);
}
