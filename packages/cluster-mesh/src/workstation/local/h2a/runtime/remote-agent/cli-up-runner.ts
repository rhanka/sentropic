/**
 * REVUE PR #691 P0-2: the CLI side of `h2a remote up`.
 *
 * `cli.ts` holds no transport, so this module owns the one process-wide runner
 * the `up` verb starts and `down`/`kill` stop. It does three things and nothing
 * else:
 *
 * 1. build the runner with the native effect boundary the PTY asks
 *    (`createRemoteUpNativeEffects`), so `up` and the boundary cannot disagree;
 * 2. hand the runner's own gate to the trunk client, so the check the boundary
 *    consults is read LIVE from the link rather than copied at construction;
 * 3. report the runner's real answer. A missing contract provider or a missing
 *    transport is a named refusal, never a silent `ok` -- the review's finding
 *    was precisely a verb that claimed to start something it never started.
 */

import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { RemoteControlRunnerStart } from "./service.js";
import { createCatalogueProjector } from "./catalogue-watch.js";
import { resolveNodeKeyDir } from "./keyring.js";
import { createStaticTrunkContractProvider } from "./trunk-contract.js";
import type {
  TrunkCatalogueSource,
  TrunkClock,
  TrunkConnector,
  TrunkContractProvider,
  TrunkTerminalConsumer
} from "./trunk-client.js";
import type { QualifiedNativeClockOptions } from "./qualified-native-clock.js";
import { createWebSocketTrunkConnector } from "./trunk-websocket.js";
import { writeLinkStatusFile } from "./trunk-client.js";
import { readRemoteRunnerRecord, spawnRemoteRunnerWorker } from "./runner-control.js";
import { probeRunnerStatus } from "./runner-session.js";
import { readRunnerLockOwner } from "./runner-lock.js";
import { createRemoteUpNativeEffects, type RemoteUpCatalogue } from "./up-native-effects.js";
import { createRemoteUpRunner, type RemoteDrainOptions, type RemoteDrainReport, type RemoteUpRunner, type RemoteUpRunnerOptions } from "./up-runner.js";
import type { TerminalBridgeOptions } from "./terminal-bridge.js";
import type { TerminalInputOptions } from "./terminal-input.js";

export interface CliUpRunnerOptions {
  readonly automatic?: RemoteUpRunnerOptions["automatic"];
  readonly clientVersion?: string;
  readonly worker?: RemoteUpRunnerOptions["worker"];
  readonly root: string;
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The transport; production passes `createWebSocketTrunkConnector()`. */
  readonly connector?: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  /** What the trunk client publishes (watch, revocations, instance status). */
  readonly catalogueSource?: TrunkCatalogueSource;
  /** What the PTY boundary asks before an effect. */
  readonly catalogue?: RemoteUpCatalogue;
  readonly scope?: string;
  /** Injected by tests: the native host the bridge talks to. */
  readonly bridge?: Omit<TerminalBridgeOptions, "catalogue" | "input">;
  /** Injected by tests: the native host the terminal input talks to. */
  readonly input?: Omit<TerminalInputOptions, "root" | "scope" | "withShareAllowed" | "runnerAuthority">;
  /**
   * Injected by tests: the qualified clock sample a `ready` publishes, the
   * `CLOCK_BOOTTIME` reading the authority and the lease deadlines are judged
   * on, and the trunk's own timers. A drain test needs a worker that is
   * genuinely SERVING, and a workflow with no `chronyc` on the host honestly
   * refuses to judge a lease deadline -- so the seam is the clock, not the gate.
   */
  readonly qualifiedClockSources?: QualifiedNativeClockOptions;
  readonly readBootMs?: () => number | null;
  readonly clock?: TrunkClock;
  /**
   * The CLI entry the detached worker re-executes. Resolved from this module
   * when absent; never `process.argv[1]` (in a test that is the test file).
   */
  readonly runnerWorkerEntry?: string;
}

let active: {
  readonly runner: RemoteUpRunner;
  readonly dispose: () => void;
} | null = null;

/** The runner `up` started, for `status` and for the tests that drive it. */
export function activeRemoteUpRunner(): RemoteUpRunner | null {
  return active?.runner ?? null;
}

/**
 * The pieces `up` needs, gathered from the modules the brief names (BRIEF §2
 * and §4, "reuse the existing Node 22 WebSocket trunk client").
 *
 * RULING H2A-RA §1: every producer here exists in this repository, and each one
 * is built from the same `{ root, configDir, env }` the CLI was given -- never
 * from `process.env` or `homedir()` behind the caller's back. A runner that
 * read `HOME/.config` while the CLI had been handed `XDG_CONFIG_HOME` would
 * serve under one keyring and check another.
 *
 * - `connector`  <- `createWebSocketTrunkConnector()` (trunk-websocket.ts)
 * - `contract`   <- `createStaticTrunkContractProvider()` (trunk-contract.ts)
 * - `catalogue`  <- `createCatalogueProjector()` (catalogue-watch.ts), which
 *                   also satisfies `TrunkCatalogueSource`, so it serves as both
 *                   the trunk's catalogue and the PTY boundary's allowlist.
 */
export function productionUpWiring(options: {
  readonly automatic?: CliUpRunnerOptions["automatic"];
  readonly root: string;
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Pick<CliUpRunnerOptions, "connector" | "contract" | "catalogue" | "catalogueSource"> {
  const catalogue = createCatalogueProjector({
    ...(options.automatic && { automatic: {
      selected: options.automatic.selected,
      withheld: (count: number, noNative?: true) => {
        writeLinkStatusFile(options.root, { withheldShares: count, noNative });
      }
    } }),
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env
  });
  return {
    connector: createWebSocketTrunkConnector(),
    contract: createStaticTrunkContractProvider(),
    catalogue,
    catalogueSource: catalogue
  };
}

/**
 * Start the authoritative runner for this workstation.
 *
 * Only a confirmed start may clear the serving latch.
 */
export function startRemoteUpRunnerForCli(options: CliUpRunnerOptions): RemoteControlRunnerStart {
  if (active !== null) {
    return { ok: false, reason: "runner-lock-held", message: "Remote is already running." };
  }
  // RULING H2A-RA §2.1: "Retain in-process execution in
  // `startRemoteUpRunnerForCli` only when unit tests inject in-memory mock
  // `connector`/`contract` objects."
  //
  // So the presence of a caller-supplied transport is what selects the
  // in-process path. Every production caller reaches `up` through
  // `startRemoteUpInProcess` -> the detached worker instead, because an
  // in-process runner dies with the CLI and `down` in the next terminal could
  // not reach it.
  if (options.connector === undefined || options.contract === undefined) {
    return {
      ok: false,
      reason: "up-wiring-incomplete",
      message: `h2a remote up: the runner needs ${[
        ...(options.connector === undefined ? ["trunk transport"] : []),
        ...(options.contract === undefined ? ["static contract provider"] : []),
        ...(options.catalogueSource === undefined ? ["catalogue source"] : []),
        ...(options.catalogue === undefined ? ["catalogue projector"] : [])
      ].join(", ")}`
    };
  }
  if (options.catalogueSource === undefined || options.catalogue === undefined) {
    return {
      ok: false,
      reason: "up-wiring-incomplete",
      message: `h2a remote up: the runner needs ${[
        ...(options.catalogueSource === undefined ? ["catalogue source"] : []),
        ...(options.catalogue === undefined ? ["catalogue projector"] : [])
      ].join(", ")}`
    };
  }
  const effects = createRemoteUpNativeEffects({
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env,
    catalogue: options.catalogue,
    scope: options.scope ?? "local",
    ...(options.bridge !== undefined ? { bridge: options.bridge } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.readBootMs !== undefined ? { readBootMs: options.readBootMs } : {}),
    monotonicNow: options.clock?.monotonicNow?.bind(options.clock),
    // The boundary asks the RUNNER on every effect, so a gate the runner
    // installs after `up` is honoured and one it withdrew is not.
    readRunnerAuthority: (): RunnerAuthorityCheck | undefined => activeRunnerGate()
  });
  const runner = createRemoteUpRunner({
    worker: options.worker,
    automatic: options.automatic,
    clientVersion: options.clientVersion,
    interactive: !options.automatic,
    root: options.root,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env,
    connector: options.connector,
    contract: options.contract,
    catalogue: options.catalogueSource,
    terminalConsumer: effects.terminalConsumer as TrunkTerminalConsumer,
    runnerAuthority: effects.runnerAuthority,
    // `off` typed in another terminal revokes the opt-in and then waits for
    // THIS runner to confirm the local closure. The bridge is what knows the
    // channels, so the runner answers through it -- without it the verb ends
    // `committed-cleanup-unconfirmed` and latches the workstation closed for a
    // cleanup that in fact happened.
    ...(effects.bridge !== undefined ? { terminalBridge: effects.bridge } : {}),
    ...(options.qualifiedClockSources !== undefined
      ? { qualifiedClockSources: options.qualifiedClockSources }
      : {}),
    ...(options.readBootMs !== undefined ? { readBootMs: options.readBootMs } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {})
  });
  // REVUE DELTA PR #691 B.4: the slot is published BEFORE the link opens. A
  // runner whose client is still null reads its gate through
  // `runner.effectGate`, which falls back to the gate `up` built — so the
  // boundary asks that gate for the whole handshake instead of answering
  // `no-runner-authority` until the WSS connection is established.
  active = {
    runner,
    dispose: () => effects.dispose()
  };
  let started;
  try {
    started = runner.start();
    if (!started.ok) return started;
    return { ok: true, pid: process.pid, servingRestored: true };
  } finally {
    if (!started?.ok) {
      active = null;
      effects.dispose();
    }
  }
}

/** The gate the live link published, or `undefined` once the runner is gone. */
function activeRunnerGate(): RunnerAuthorityCheck | undefined {
  return active?.runner.effectGate;
}

/**
 * Start the runner for a real `h2a remote up` (RULING H2A-RA §2.1).
 *
 * The runner must outlive the CLI that started it: `down`, `kill`, `off` and
 * `status` are typed in another terminal, often minutes later, and a runner
 * hosted by the PTY's own process would be unreachable the moment the operator
 * closed it. So production never builds the runner here; it spawns the detached
 * `remote __runner-worker`, and reports the worker's own startup report:
 *
 * - `ok: false` with the worker's reason when it refused before serving;
 * - `ok: true` with the worker's pid when it reached `client.start()`.
 *
 * Nothing about the transport is built on this side: the worker calls
 * `productionUpWiring` itself, from the `{root, configDir, env}` forwarded on
 * its argv, so the two processes cannot disagree about the keyring or the
 * catalogue root.
 */
export async function startRemoteUpInProcess(
  options: CliUpRunnerOptions
): Promise<RemoteControlRunnerStart> {
  if (options.connector !== undefined && options.contract !== undefined) {
    return startRemoteUpRunnerForCli(options);
  }
  const configDir = resolveNodeKeyDir({
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    env: options.env
  });
  const spawned = await spawnRemoteRunnerWorker({
    root: options.root,
    configDir,
    env: options.env,
    ...(options.runnerWorkerEntry !== undefined
      ? { entry: options.runnerWorkerEntry }
      : {})
  });
  if (!spawned.ok) {
    const reason = spawned.reason ?? "worker-refused";
    if (reason === "runner-lock-held") {
      const record = readRemoteRunnerRecord(options);
      if (record && record.pid === readRunnerLockOwner(options)?.pid) {
        const status = await probeRunnerStatus(options);
        if (status?.ok && status.running && status.pid === record.pid && status.runnerId === record.runnerId) {
          return { ok: false, reason, message: "Remote is already running." };
        }
      }
    }
    return {
      ok: false,
      reason,
      // The worker's message when it has one, and the reason code otherwise.
      // Printing the template unconditionally is what produced the literal
      // `h2a remote up: undefined` for a refusal that carried only a reason.
      message:
        spawned.message !== undefined
          ? `h2a remote up: ${spawned.message}`
          : `h2a remote up: ${reason}`
    };
  }
  return { ok: true, pid: spawned.pid, servingRestored: false };
}

/** Stop the runner `up` started. Idempotent: a second `down` is not an error. */
export function stopRemoteUpRunnerForCli(reason = "down"): boolean {
  if (active === null) return false;
  active.runner.stop(reason);
  active.dispose();
  active = null;
  return true;
}

/**
 * H9 (ruling Q7): drain the runner `up` started, then let go of it.
 *
 * The worker's exit path is the caller: `down` over the control socket, and
 * `SIGTERM`. Both need the SAME ordered, bounded teardown, so the caller gets a
 * report it can answer with rather than a `process.exit(0)` racing the very
 * releases it was supposed to wait for (audit G18).
 *
 * Returns `null` when there is no runner: a stop with nothing to stop is not a
 * failure, and a worker that already stopped must not report one.
 */
export async function drainRemoteUpRunnerForCli(
  reason = "down",
  options: RemoteDrainOptions = {}
): Promise<RemoteDrainReport | null> {
  if (active === null) return null;
  const { runner, dispose } = active;
  // The slot is cleared FIRST: a drain is asynchronous, and a second `stop`
  // arriving while it runs must find nothing to stop rather than a half-fenced
  // runner it could start using again.
  active = null;
  try {
    const report = await runner.drain(reason, options);
    if (report.stopUnconfirmed) throw new Error("stop-unconfirmed: Remote may restart. Retry remote down.");
    return report;
  } finally {
    dispose();
  }
}
