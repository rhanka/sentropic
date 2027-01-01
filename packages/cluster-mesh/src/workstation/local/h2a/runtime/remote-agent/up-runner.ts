/**
 * RA-3a (BRIEF §7.1, §7.5, §7.7): the `h2a remote up` / `down` runner.
 *
 * `up` replaces the `{ state: "stubbed" }` fallthrough of `service.ts`. It wires
 * the pieces that already exist and were each tested on their own:
 * `keyring.ts` / `node-key.ts` for the node identity, `trunk-client.ts` for the
 * link (handshake, catalogue, credit, instance binding), and
 * `share-allowlist.ts` for the default-deny opt-in. Nothing here speaks to the
 * broker itself: the transport is the connector the caller injects -- a real
 * WebSocket in production, a fake peer in the tests.
 *
 * `down` is local-first: every opt-in is revoked and the link is stopped
 * without contacting the broker, so it works with the trunk blackholed.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { automaticStartEnabled, cancelAutomaticStart } from "../../../remote-setting.js";
import { readActiveRemoteEnrolment } from "../../../remote-enrolment.js";
import { loadNodeKey, resolveNodeKeyDir } from "./node-key.js";
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import { acquireRunnerLock, type RunnerLockHandle } from "./runner-lock.js";
import { invalidateRunnerAuthority, readBootMs } from "./runner-authority-store.js";
import type { QualifiedClockSampler, QualifiedNativeClockOptions } from "./qualified-native-clock.js";
import type { RunnerAuthorityCheck } from "./runner-authority.js";
import { clearRemoteControlKillFlag, readRemoteControlKillFlag, retireRunnerAuthority } from "./service.js";
import { disableRemoteControlServing, enableRemoteControlServing, readRemoteControlServingState, stopStamp } from "./serving-state.js";
import { canResumeShares, readShareAllowlist, readShareOptIn, revokeAllShareOptIns } from "./share-allowlist.js";
import { readTrunkPongAnchorBootMs } from "./trunk-pong-anchor.js";
import { createShareRevocationController, type ShareRevocationController } from "./share-revocation.js";
import type { TerminalBridge } from "./terminal-bridge.js";
import {
  TrunkClient,
  temporaryLinkEnd,
  RESUME_HOLD_OFF_MS,
  readLinkStatusFile,
  writeLinkStatusFile,
  type TrunkConnectionHandlers,
  type TrunkClock,
  type TrunkConnector,
  type TrunkContractProvider,
  type TrunkCatalogueSource,
  type TrunkLinkStatus,
  type TrunkLinkTerminationCause,
  type TrunkTerminalConsumer
} from "./trunk-client.js";
import { listedRemoteOrigin } from "../../../../../remote/tiers.js";
import { createPhoneDesk } from "./phone.js";
import type { ExclusionsLocationOptions } from "./exclusions.js";
import type { CatalogueClock } from "./catalogue-watch.js";

/** Environment names of the enrolment record, resolved once by `up`. */
export const REMOTE_UP_ENROLMENT_ENV = {
  meshId: "H2A_REMOTE_MESH_ID",
  tenantId: "H2A_REMOTE_TENANT_ID",
  endpoint: "H2A_REMOTE_ENDPOINT",
  enrolmentRef: "H2A_REMOTE_ENROLMENT_REF"
} as const;

export interface RemoteUpEnrolment {
  readonly meshId: string;
  readonly tenantId: string;
  readonly endpoint: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly publicOrigin?: string;
}

export function pairingScope(binding: RemoteUpEnrolment): string {
  return createHash("sha256").update(JSON.stringify([binding.meshId, binding.tenantId,
    binding.endpoint, binding.enrolmentRef, binding.nodeId])).digest("hex");
}

export type RemoteUpEndpointRefusal =
  | "endpoint-not-trusted"
  | "invalid-mesh-id"
  | "invalid-tenant-id";

export type RemoteUpEndpointCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: RemoteUpEndpointRefusal; readonly message: string };

export type RemoteUpPathsResult =
  | { readonly ok: true; readonly enrolment: RemoteUpEnrolment }
  | {
      readonly ok: false;
      readonly reason: "requires-enrolment" | "requires-node-key" | "remote-pairing-invalid" | "enrolment-hard-expired" | RemoteUpEndpointRefusal;
      readonly message: string;
    };

/** Mesh and tenant are identifiers: no whitespace, no path separator. */
const TIER_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `wss` host[:port] with a path: no query, no fragment, no userinfo, no scheme case tricks. */
const WSS_ENDPOINT =
  /^wss:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9.])?|\[[A-Fa-f0-9:.]+\])(?::[0-9]{1,5})?\/[A-Za-z0-9._~\-/]*$/;

/** The tier the workstation is enrolled for, as the enrolment recorded it. */
export interface RemoteUpTier {
  readonly meshId: string;
  readonly tenantId: string;
  readonly endpoint: string;
}

/**
 * BRIEF §3 "Startup rules": validate the configured tier before anything is
 * claimed. Only the configured trusted WSS endpoint with normal TLS
 * verification is acceptable — a plaintext `ws://`, another host, a different
 * path or an extra query would each mean the workstation serves effects for a
 * tier the enrolment never named.
 *
 * The values are configuration, not secrets, so a refusal may quote them.
 */
export function validateRemoteUpEndpoints(input: {
  readonly meshId: string;
  readonly tenantId: string;
  readonly endpoint: string;
  /**
   * The tier the enrolment record pinned. When supplied, the configured values
   * must match it EXACTLY: a well-formed `wss://` endpoint on another host is
   * still not the configured trusted one.
   */
  readonly enrolled?: RemoteUpTier;
}): RemoteUpEndpointCheck {
  if (!TIER_IDENTIFIER.test(input.meshId)) {
    return {
      ok: false,
      reason: "invalid-mesh-id",
      message: `${REMOTE_UP_ENROLMENT_ENV.meshId} is not a tier identifier: ${JSON.stringify(input.meshId)}`
    };
  }
  if (!TIER_IDENTIFIER.test(input.tenantId)) {
    return {
      ok: false,
      reason: "invalid-tenant-id",
      message: `${REMOTE_UP_ENROLMENT_ENV.tenantId} is not a tier identifier: ${JSON.stringify(input.tenantId)}`
    };
  }
  if (!WSS_ENDPOINT.test(input.endpoint) || !URL.canParse(input.endpoint)) {
    return {
      ok: false,
      reason: "endpoint-not-trusted",
      message: `${REMOTE_UP_ENROLMENT_ENV.endpoint} must be the configured trusted wss:// endpoint: ${JSON.stringify(
        input.endpoint
      )}`
    };
  }
  if (input.enrolled !== undefined) {
    const drifted = (["meshId", "tenantId", "endpoint"] as const).filter(
      (field) => input[field] !== input.enrolled![field]
    );
    if (drifted.length > 0) {
      return {
        ok: false,
        reason: "endpoint-not-trusted",
        message: `configured tier does not match the enrolment record: ${drifted
          .map((field) => `${REMOTE_UP_ENROLMENT_ENV[field]} is ${JSON.stringify(input[field])}, enrolled as ${JSON.stringify(input.enrolled![field])}`)
          .join("; ")}`
      };
    }
  }
  return { ok: true };
}

/**
 * BRIEF §3 "Startup rules": the informational warning a fresh `up` prints.
 *
 * A shared session is not a sandbox. Whoever drives it reaches the owner's
 * account, credentials and files, so the warning says that in one line instead
 * of implying remote access is scoped.
 */
export const OWNER_ACCESS_WARNING =
  "warning: a shared session keeps the owner's access — the remote driver acts with your " +
  "account, credentials and files. Share only sessions you are willing to hand over, and " +
  "`h2a remote off` when you are done.";

/**
 * Environment variable NAMES that look like production secrets, for the
 * warning above. Names only, sorted: a value is never read out of this
 * environment into a log, a status line or a test failure.
 */
export function productionEnvironmentVariableNames(
  env: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] {
  const looksLikeProduction = /^(?:PROD|PRODUCTION|LIVE)_|_(?:PROD|PRODUCTION|LIVE)($|_)|_SECRET|_TOKEN|_API_KEY|_PASSWORD|_PRIVATE_KEY|^DATABASE_URL$/;
  return Object.keys(env)
    .filter((name) => looksLikeProduction.test(name))
    .sort();
}

/**
 * The full informational block a fresh `up` prints: the owner-access warning,
 * then the production-looking variable NAMES this environment holds. Names
 * only, so the operator can see which credentials a remote driver would reach
 * without the warning itself becoming the leak.
 */
export function ownerAccessWarningLines(
  env: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] {
  const names = productionEnvironmentVariableNames(env);
  const warnings = [OWNER_ACCESS_WARNING];
  if (env.SENTROPIC_WORKSTATION_NAME) {
    warnings.push("The site can see SENTROPIC_WORKSTATION_NAME. Keep passwords and keys out of this name.");
  }
  if (names.length) warnings.push(`note: this environment holds production-looking variables: ${names.join(", ")}`);
  return warnings;
}

export interface RemoteUpPathsOptions extends ExclusionsLocationOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The tier the enrolment pinned, when a caller has it. Configured values must
   * then equal it exactly: a well-formed `wss://` endpoint on another host is
   * still not the trusted gate the workstation was enrolled against.
   */
  readonly enrolled?: RemoteUpTier;
}

/**
 * Resolve the current enrolment and its node identity before starting the runner.
 * Existing explicit configuration must agree with the recorded binding.
 */
export function resolveRemoteUpPaths(options: RemoteUpPathsOptions = {}): RemoteUpPathsResult {
  const env = options.env ?? process.env;
  const read = (name: string): string | null => {
    const value = env[name];
    return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  };
  const configDir = resolveNodeKeyDir({ configDir: options.configDir, env });
  let active: ReturnType<typeof readActiveRemoteEnrolment>;
  try {
    active = isAbsolute(configDir) ? readActiveRemoteEnrolment(configDir) : null;
  } catch {
    return { ok: false, reason: "remote-pairing-invalid", message: "The active Remote enrollment could not be read." };
  }
  if (active && Date.parse(active.hardExpiresAt) <= Date.now()) {
    return { ok: false, reason: "enrolment-hard-expired", message: "The Remote enrollment has expired." };
  }
  const meshId = read(REMOTE_UP_ENROLMENT_ENV.meshId) ?? active?.meshId ?? null;
  const tenantId = read(REMOTE_UP_ENROLMENT_ENV.tenantId) ?? active?.tenantId ?? null;
  const endpoint = read(REMOTE_UP_ENROLMENT_ENV.endpoint) ?? active?.endpoint ?? null;
  const enrolmentRef = read(REMOTE_UP_ENROLMENT_ENV.enrolmentRef) ?? active?.enrolmentRef ?? null;
  if (active && (enrolmentRef !== active.enrolmentRef || !validateRemoteUpEndpoints({
    meshId: meshId!, tenantId: tenantId!, endpoint: endpoint!, enrolled: active,
  }).ok)) {
    return { ok: false, reason: "endpoint-not-trusted", message: "Remote configuration differs from the active enrollment." };
  }
  const missing = [
    meshId === null ? REMOTE_UP_ENROLMENT_ENV.meshId : null,
    tenantId === null ? REMOTE_UP_ENROLMENT_ENV.tenantId : null,
    endpoint === null ? REMOTE_UP_ENROLMENT_ENV.endpoint : null,
    enrolmentRef === null ? REMOTE_UP_ENROLMENT_ENV.enrolmentRef : null
  ].filter((name) => name !== null);
  if (missing.length > 0) {
    return {
      ok: false,
      reason: "requires-enrolment",
      message: `requires-enrolment: ${missing.join(", ")} unset (run \`cluster-mesh cluster enroll\` first)`
    };
  }
  // The tier is validated before the keyring: a configuration error is what the
  // operator must fix, and it must not be hidden behind a missing identity.
  const tier = validateRemoteUpEndpoints({
    meshId: meshId!,
    tenantId: tenantId!,
    endpoint: endpoint!,
    ...(options.enrolled !== undefined ? { enrolled: options.enrolled } : {})
  });
  if (!tier.ok) {
    return { ok: false, reason: tier.reason, message: tier.message };
  }
  const key = loadNodeKey({ configDir: options.configDir, env });
  if (key.state !== "present" || (active && (key.nodeId !== active.nodeId || key.fingerprint !== active.fingerprint))) {
    return {
      ok: false,
      reason: "requires-node-key",
      message: `requires-node-key: no node identity in the keyring (${key.state}); run \`cluster-mesh cluster enroll\` first`
    };
  }
  return {
    ok: true,
    enrolment: {
      meshId: meshId!,
      tenantId: tenantId!,
      endpoint: endpoint!,
      enrolmentRef: enrolmentRef!,
      nodeId: key.nodeId,
      ...(active && { publicOrigin: active.publicOrigin })
    }
  };
}

/** A catalogue source that publishes nothing, for a runner with no inventory. */
export function createEmptyCatalogueSource(): TrunkCatalogueSource {
  return {
    startWatch: () => undefined,
    stopWatch: () => undefined,
    applyRevokedInstances: () => undefined,
    setInstanceStatus: () => undefined
  };
}

const DEFAULT_TRUNK_CLOCK: TrunkClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
};

export interface RemoteUpRunnerOptions extends ExclusionsLocationOptions {
  readonly automatic?: {
    readonly selected: () => boolean;
    readonly verify: (binding: RemoteUpEnrolment) => boolean;
    readonly onDefinitiveStop: () => void;
    readonly bootDeadline: number;
  };
  readonly worker?: { readonly slot: RunnerLockHandle; stopped?(): boolean; publish(): boolean };
  readonly interactive?: boolean;
  /** Use the same client version source here and in the enrolment ceremony. */
  readonly clientVersion?: string;
  /** The store root holding `remote-control/link-status.json`. */
  readonly root: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** The transport. Production passes `createWebSocketTrunkConnector()`. */
  readonly connector: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  readonly catalogue?: TrunkCatalogueSource;
  readonly terminalConsumer?: TrunkTerminalConsumer;
  /**
   * BRIEF §8: the check the native host asks before every PTY effect. Absent
   * means the terminal bridge's own deny-all stays in place, so an `up` that
   * forgets it serves nothing rather than serving everything.
   */
  readonly runnerAuthority?: RunnerAuthorityCheck;
  readonly clock?: TrunkClock;
  /** Wall clock for authority stamps; injected by tests. */
  readonly now?: () => number;
  readonly catalogueClock?: CatalogueClock;
  /**
   * Where the qualified clock sample is read at `ready` (BRIEF §7). Omitted
   * means the production sources; a test injects its own readings.
   */
  readonly qualifiedClockSources?: QualifiedNativeClockOptions;
  /**
   * The sampler behind that seam, for a caller that must control WHEN the
   * sample is taken. H2 takes a fresh one at every `ready` and every strictly
   * newer renewal, so a test injects readings here instead of spawning chronyc.
   */
  readonly clockSampler?: QualifiedClockSampler;
  /**
   * The terminal bridge serving this runner, when the caller wired one.
   *
   * `h2a remote off` typed in another terminal removes the opt-in and then
   * WAITS for this agent to acknowledge the local closure; nothing answered,
   * because nothing here listened. With the bridge handed over, this runner
   * starts the acknowledgement controller over the same store: the removal is
   * announced, the channels of that `sid` are closed, and the caller sees
   * `committed` instead of a workstation latched closed for a cleanup nobody
   * confirmed.
   */
  readonly terminalBridge?: Pick<
    TerminalBridge,
    "revokeLocal" | "openChannels" | "servedSids" | "releaseAllLeases"
  >;
}

/**
 * H9 (ruling Q7.2): the hard total cap of a drain. It fits strictly inside
 * `REMOTE_RUNNER_STOP_TIMEOUT_MS = 2 000` (`runner-detached.ts:37`), so a worker
 * that drains finishes BEFORE its caller's fallback `SIGTERM`, and inside the
 * broker's own `KILL_BYE_WAIT_MS = 1 500` acknowledgement window
 * (`trunk-v1-static.ts:142`).
 */
export const REMOTE_DRAIN_MAX_MS = 1_500 as const;
/**
 * Q7 (REVIEW amendment 11): the KILL path is the tight one. The broker waits
 * 1 500 ms for the answering `bye` (`trunk-v1-static.ts:142`), so a workstation
 * that spent 1 000 ms releasing leases first would miss that window under load;
 * 1 000 ms total, with the `bye` flushed inside it, matches FASTLANE's kill exit
 * budget and leaves the broker's wait untouched.
 */
export const REMOTE_KILL_DRAIN_MAX_MS = 1_000 as const;
/** Q7.2: the share of the budget the lease releases may take. */
const REMOTE_DRAIN_RELEASE_BUDGET_MS = 1_000 as const;

export interface RemoteDrainOptions {
  readonly deadlineMs?: number;
  /** A socket stop can join a kill while its private files are being removed. */
  readonly downPending?: () => boolean;
}

/** What a bounded drain achieved, and what it could not finish in time. */
export interface RemoteDrainReport {
  readonly stopUnconfirmed?: true;
  /** True when every step completed inside the deadline. */
  readonly drained: boolean;
  readonly leasesReleased: number;
  readonly byeFlushed: boolean;
  readonly elapsedMs: number;
  /** The steps that ran out of budget, in the order they are attempted. */
  readonly timedOut?: readonly ("leases" | "bye" | "conversation")[];
}

export interface RemoteUpRunnerStatus {
  /** The link state the trunk client persisted, not a second source of truth. */
  readonly state: string;
  readonly linkGeneration?: number;
  readonly reason?: string;
}

export interface RemoteUpRunner {
  /** Start the link; a refusal is returned, never thrown. */
  start(): { readonly ok: boolean; readonly reason?: string; readonly message?: string };
  status(): RemoteUpRunnerStatus;
  /** Close withdrawn channels before answering either local control path. */
  revokeSession(sid: string): readonly number[];
  /** `down` / `kill`: revoke every opt-in, stop the link, persist the stop. */
  stop(reason?: string): RemoteUpRunnerStatus;
  /**
   * H9 (ruling Q7): the bounded exit used by `down`, `SIGTERM` and `kill`.
   *
   * `stop` is the local-first teardown (it never waits for anybody); `drain` is
   * the same teardown in the ruling's ORDER, with the one thing a broker can
   * still observe -- the final `term.ctl.state { released }` and the `bye` --
   * given a bounded chance to travel before the process leaves.
   */
  drain(reason?: string, options?: RemoteDrainOptions): Promise<RemoteDrainReport>;
  /**
   * H9 (review amendment 11): be told when the link ends for good.
   *
   * The terminal bridge releases leases on these causes, but nothing told the
   * WORKER, so a killed or superseded link left a resident process attached to
   * a link the broker had already dropped. `null` deregisters.
   */
  onLinkTerminated(listener: ((cause: TrunkLinkTerminationCause) => void) | null): void;
  readonly client: TrunkClient | null;
  /** The exclusive runner lock, absent until a successful `start`. */
  readonly lock: RunnerLockHandle | null;
  /** How many previous shares the last fresh `start` revoked. */
  readonly revokedOnStart: number;
  /** Incarnation of the runner that owns the current authority. */
  readonly runnerIncarnation: string | null;
  /**
   * REVUE PR #691 P0-2: the check the PTY boundary must ask, read LIVE from the
   * client. `undefined` before `start` and after `stop` is the fail-closed
   * answer: an `up` that never installed a gate authorizes nothing.
   */
  readonly effectGate: RunnerAuthorityCheck | undefined;
}

// A legacy connector can refuse synchronously. It may receive bytes during
// open, but nothing reaches the client (and therefore no auth can leave)
// until admission commits and the client arms the durable guard. A v1 open
// failure belongs to its retry schedule, as does a postponed first dial.
function prepareFirstDial(options: RemoteUpRunnerOptions, endpoint: string) {
  const { connector } = options;
  const now = readBootMs(options);
  const anchor = readTrunkPongAnchorBootMs(options.root);
  if (endpoint.endsWith("/trunk/v1") || now === null || (anchor !== null && now - anchor < RESUME_HOLD_OFF_MS)) {
    return { connector, discard() {} };
  }
  let peer: TrunkConnectionHandlers | undefined;
  const pending: (Uint8Array | string)[] = [];
  let closed = false;
  const first = connector.open(endpoint, {
    onMessage(frame) { if (peer) peer.onMessage(frame); else if (!closed) pending.push(frame); },
    onClose(reason) { closed = true; peer?.onClose(reason); },
    onError(error) { closed = true; peer?.onError(error); }
  });
  if (closed) {
    first.close();
    throw new Error("connect-error");
  }
  return {
    connector: {
      open(url: string, handlers: TrunkConnectionHandlers) {
        if (peer || closed) return connector.open(url, handlers);
        peer = handlers;
        for (const frame of pending.splice(0)) handlers.onMessage(frame);
        return first;
      }
    },
    discard() {
      if (peer) return;
      closed = true;
      first.close();
    }
  };
}

export function createRemoteUpRunner(options: RemoteUpRunnerOptions): RemoteUpRunner {
  const env = options.env ?? process.env;
  const clock = options.clock ?? DEFAULT_TRUNK_CLOCK;
  const catalogue = options.catalogue ?? createEmptyCatalogueSource();
  let client: TrunkClient | null = null;
  let stopped: { readonly reason: string } | null = null;
  let lock: RunnerLockHandle | null = null;
  let revokedOnStart = 0;
  let runnerIncarnation: string | null = null;
  /** H9 (amendment 11): who to tell when the link ends for good. */
  let linkTerminationListener: ((cause: TrunkLinkTerminationCause) => void) | null = null;
  let ackController: ShareRevocationController | null = null;

  function revokeSession(sid: string): readonly number[] {
    return options.terminalBridge?.revokeLocal(sid, readShareOptIn({ ...options, sid })) ?? [];
  }

  function startAckController(): void {
    const bridge = options.terminalBridge;
    if (bridge === undefined || ackController !== null) return;
    ackController = createShareRevocationController({
      root: options.root,
      ...(options.now !== undefined ? { now: options.now } : {}),
      // A host-side lease release is not observable through the bridge; the
      // native host re-reads the runner authority per effect, which is the
      // revocation that actually fences a PTY effect.
      onLeaseRelease: () => undefined,
      onTermChannelClose: () => undefined,
      onCatalogueRemove: () => undefined,
      onTermClosed: () => undefined,
      // The bridge closes the channels together and returns the exact list
      // for this acknowledgement, including an empty list during a cut.
      getTermChannels: revokeSession,
      getServedSids: () => bridge.servedSids()
    });
    ackController.start();
  }

  function stopAckController(): void {
    ackController?.stop();
    ackController = null;
  }

  function status(): RemoteUpRunnerStatus {
    const file: TrunkLinkStatus | undefined =
      client?.readLinkStatus() ?? readLinkStatusFile(options.root);
    return {
      state: stopped !== null ? "stopped" : (file?.state ?? "idle"),
      ...(file?.linkGeneration !== undefined ? { linkGeneration: file.linkGeneration } : {}),
      ...(stopped !== null
        ? { reason: stopped.reason }
        : file?.reason !== undefined
          ? { reason: file.reason }
          : {})
    };
  }

  function start(): { readonly ok: boolean; readonly reason?: string; readonly message?: string } {
    if (client !== null && stopped === null) {
      return { ok: false, reason: "already-running" };
    }
    // Check the durable kill flag before touching the runner lock, shares or
    // authority: a killed workstation must refuse immediately without side effects.
    if (!isRemoteControlEnabled(env)) {
      return { ok: false, reason: isRemoteControlKilledByEnv(env) ? "killed-by-env" : "remote-control-disabled" };
    }
    if (options.automatic && (!options.worker || options.interactive || !options.automatic.selected())) {
      return { ok: false, reason: "automatic-start-disabled" };
    }
    if ((!options.worker || options.automatic) && readRemoteControlKillFlag(options.root).kill) {
      return { ok: false, reason: "killed" };
    }
    const paths = resolveRemoteUpPaths(options);
    if (!paths.ok) {
      return { ok: false, reason: paths.reason, message: paths.message };
    }
    if (!options.contract) {
      return { ok: false, reason: "contract-unavailable" };
    }
    const claimed = options.worker ? { ok: true as const, handle: options.worker.slot } : acquireRunnerLock(options);
    if (!claimed.ok) return claimed;
    let dial: ReturnType<typeof prepareFirstDial> | undefined;
    let accepted = false;
    try {
      const shares = readShareAllowlist(options);
      if (!shares.ok) return shares;
      const initial = stopStamp(options.root);
      const stopped = () => options.worker?.stopped?.() ?? initial !== stopStamp(options.root);
      try {
        dial = prepareFirstDial(options, paths.enrolment.endpoint);
      } catch {
        return { ok: false, reason: "connect-error" };
      }
      // Confirmation applies to the original local stop, never a later kill.
      if (stopped()) {
        return { ok: false, reason: "local-stop-changed" };
      }
      if (!claimed.handle.held()) return { ok: false, reason: "runner-lock-unavailable" };
      if (options.worker && !options.worker.publish()) return { ok: false, reason: "runner-record-unwritable" };
      if (options.automatic) {
        if (!canResumeShares(options)) return { ok: false, reason: "deny-unconfirmed" };
        if (!options.automatic.verify(paths.enrolment) || !options.automatic.selected()) {
          return { ok: false, reason: "automatic-start-disabled" };
        }
        revokedOnStart = 0;
      } else {
        const revocation = revokeAllShareOptIns(options, "start");
        if (!revocation.ok) return revocation;
        revokedOnStart = revocation.revoked;
        if (options.interactive && !enableRemoteControlServing(options.root, Date.now(), pairingScope(paths.enrolment),
          () => !stopped(), options.worker ? clearRemoteControlKillFlag : undefined)) {
          return { ok: false, reason: "local-stop-changed" };
        }
      }
      lock = claimed.handle;
      const result = startLink(paths.enrolment, dial.connector, lock.owner.token);
      accepted = result.ok;
      return result;
    } finally {
      if (!accepted) {
        claimed.handle.release();
        lock = null;
        runnerIncarnation = null;
      }
      dial?.discard();
    }
  }

  function startLink(enrolment: RemoteUpEnrolment, connector: TrunkConnector, token: string) {
    // Clear any stale authority left on disk and wait for `ready` to publish
    // the broker-authenticated identity: never publish an unauthenticated
    // `"0"/"0"/"0"` placeholder that could be mistaken for a live grant.
    runnerIncarnation = token;
    invalidateRunnerAuthority({ ...options });
    stopped = null;
    const origin = enrolment.publicOrigin ?? listedRemoteOrigin(enrolment);
    client = new TrunkClient({
      automatic: options.automatic,
      phone: origin === undefined ? undefined : createPhoneDesk({
        root: options.root, configDir: options.configDir, env, clock, origin, scope: pairingScope(enrolment), revokeSession,
        bootNowMs: () => readBootMs(options),
        serving: () => runnerIncarnation === token && lock?.held() === true && readRemoteControlServingState(options.root).serving &&
          options.automatic?.verify(enrolment) === true,
        // A source that cannot tell counts every session as revoked.
        revoked: (owner, presences) => catalogue.revoked?.(owner, presences) ?? true
      }),
      root: options.root,
      env,
      enrolment,
      clientVersion: options.clientVersion,
      ...(options.configDir !== undefined
        ? { nodeKeyOptions: { configDir: options.configDir, env } }
        : { nodeKeyOptions: { env } }),
      connector,
      contract: options.contract,
      clock,
      catalogue,
      ...(options.terminalConsumer !== undefined
        ? { terminalConsumer: options.terminalConsumer }
        : {}),
      // BRIEF §8: one object the consumer hands to the terminal bridge, so the
      // effect boundary and `up` cannot disagree about who authorizes an
      // effect. Absent keeps the bridge's deny-all.
      ...(options.runnerAuthority !== undefined
        ? { runnerAuthority: options.runnerAuthority }
        : {}),
      // `ready` republishes this same record with the broker's real identity
      // and deadline, so both writers must address one store.
      authorityStore: { ...options },
      // BRIEF §7: the qualified sample is taken at the native host when this
      // handshake becomes an authority, and the boundary judges every later
      // deadline against that stored anchor.
      ...(options.qualifiedClockSources !== undefined
        ? { qualifiedClockSources: options.qualifiedClockSources }
        : {}),
      ...(options.clockSampler !== undefined ? { clockSampler: options.clockSampler } : {}),
      runnerIncarnation,
      // H9 (review amendment 11): the worker's way to learn the link is over.
      onLinkTerminated: (info) => linkTerminationListener?.(info.cause)
    });
    // H7 (ruling Q6): the terminal input detects the discontinuity — it is the
    // module with the clock and the leases — and THIS client recovers: fence,
    // close the old link, hold off, re-handshake. Registered on the consumer
    // because the consumer exists before the link does.
    const recoveryClient = client;
    options.terminalConsumer?.onClockDiscontinuity?.((info) => {
      recoveryClient.resumeRecovery(info.reason);
    });
    writeLinkStatusFile(options.root, { state: "connecting", reason: "up", updatedAt: clock.now(),
      withheldShares: undefined, noNative: undefined, clockQualified: undefined });
    const res = client.start();
    if (!res.ok) {
      // A link that never opened must not keep the slot: the next `up` would
      // otherwise be told a runner is active when none is serving. Fence the
      // authority FIRST, while we still own the slot: releasing the lock before
      // the fence opens a window where a second `up` claims the slot, publishes
      // its authority, and has it erased by this runner's late invalidate.
      invalidateRunnerAuthority({ ...options });
      client.beginStop();
      client = null;
      return { ok: false, ...(res.reason !== undefined ? { reason: res.reason } : {}) };
    }
    // The link is up, so the acknowledgment controller can now watch for the
    // `off` another terminal types: without it nothing here ever answers the
    // cleanup acknowledgement, and every `off` against a live worker latches
    // the workstation closed.
    startAckController();
    return { ok: true };
  }

  function keepConsent(reason: string): boolean {
    return !!options.automatic && (temporaryLinkEnd(reason) ||
      ["SIGTERM", "SIGINT", "disconnect", "service-restart", "worker-shutdown"].includes(reason));
  }

  function stop(reason = "stopped"): RemoteUpRunnerStatus {
    stopAckController();
    if (client !== null) {
      client.stop(reason);
    }
    stopped = { reason };
    // Fence first, revoke second: an authority that is already gone cannot
    // authorize an effect that races the revocation write. The clock anchor
    // goes with it: a deadline matched to a sample of a dead authority must not
    // be reusable by the next one.
    retireRunnerAuthority(options.root, options);
    if (!keepConsent(reason)) {
      if (!temporaryLinkEnd(reason)) cancelAutomaticStart(options.root, env, env.SENTROPIC_REMOTE_START);
      revokeAllShareOptIns(options, "immediate");
    }
    lock?.release();
    lock = null;
    runnerIncarnation = null;
    return status();
  }

  /**
   * H9 (ruling Q7): the bounded exit, in the mandatory order.
   *
   * The order is the whole point. The fence is FIRST and synchronous, so no
   * effect can be authorized in the window where releases are being awaited;
   * the releases come SECOND, while the channels and the trunk are still open,
   * because a `term.ctl.state { released }` written after the link closed is a
   * state the broker never reads; the `bye` comes THIRD, so the broker sees the
   * released epoch before the link ends; the close and the cleanup come LAST.
   *
   * Every wait is bounded by `deadlineMs`, and the deadline covers the whole
   * sequence rather than each step, so a slow host cannot be paid for twice.
   */
  async function drain(
    reason = "down",
    drainOptions: RemoteDrainOptions = {}
  ): Promise<RemoteDrainReport> {
    const deadlineMs = Math.min(
      REMOTE_DRAIN_MAX_MS,
      Math.max(1, drainOptions.deadlineMs ?? REMOTE_DRAIN_MAX_MS)
    );
    const monotonicNow = () => clock.monotonicNow?.() ?? performance.now();
    const startedAt = monotonicNow();
    const remaining = (limit = deadlineMs) => Math.max(0, limit - (monotonicNow() - startedAt));
    const timedOut: ("leases" | "bye" | "conversation")[] = [];

    // 1. Synchronous local fence (Q7 step 1).
    // A service restart withdraws live authority only. An explicit stop always withdraws consent too.
    const resume = keepConsent(reason);
    // A site bye also ends an interactive worker. Its grants are still
    // withdrawn, but an armed supervisor can then bring back an empty link.
    const returnEmpty = !resume && temporaryLinkEnd(reason) && automaticStartEnabled(env, options.root);
    // Keep the latch first, but no failed write may skip another withdrawal or live cleanup.
    const attempt = (step: () => unknown) => {
      try { return Boolean(step()); } catch { return false; }
    };
    const keepSwitch = resume || returnEmpty;
    const latch = () => disableRemoteControlServing(options.root, Date.now(), reason === "down" ? "down" : undefined);
    const latched = keepSwitch || attempt(latch);
    const cancelled = keepSwitch || attempt(() => cancelAutomaticStart(options.root, env, env.SENTROPIC_REMOTE_START));
    const fenced = attempt(() => retireRunnerAuthority(options.root, options));
    const denied = resume || attempt(() => revokeAllShareOptIns(options, "immediate").ok);
    if (returnEmpty && !denied) attempt(latch);
    const confirmed = latched && cancelled && fenced && denied;
    stopAckController();
    const cleanup = client?.beginStop()?.then(() => true, () => false);

    // 2. Release every lease and wait for the host, while the trunk is open.
    const stopScan = reason === "lifetime-exceeded"
      ? client?.waitForHardExpiryScan(remaining())
      : undefined;
    const bridge = options.terminalBridge;
    const releases =
      bridge !== undefined
        ? await bridge.releaseAllLeases(Math.min(REMOTE_DRAIN_RELEASE_BUDGET_MS, remaining()))
        : { released: 0, timedOut: false };
    if (releases.timedOut) timedOut.push("leases");
    if (stopScan) await stopScan;

    // 3. `bye` on ch 0, then the WebSocket close in the same turn.
    const bye = client?.stop(confirmed ? reason : "stop-unconfirmed") ?? { byeSent: false };
    if (!bye.byeSent) timedOut.push("bye");
    // A connector that holds a socket needs one turn to leave; bounded by what
    // is left of the budget rather than by a second timer of its own.
    if (bye.byeSent) await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // 4. Only the private unlinks can use a joining down's budget. The
    // fence, release and kill acknowledgement ran on the original deadline.
    const cleanupLimit = () => reason === "killed" && drainOptions.downPending?.() ? REMOTE_DRAIN_MAX_MS : deadlineMs;
    if (cleanup) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<boolean>(resolve => {
        const limit = cleanupLimit();
        timer = setTimeout(() => {
          // A down may have arrived while waiting. Count from the same start.
          const current = cleanupLimit();
          if (current > limit) timer = setTimeout(() => resolve(false), remaining(current));
          else resolve(false);
        }, remaining(limit));
      });
      if (!(await Promise.race([cleanup, timeout]))) timedOut.push("conversation");
      clearTimeout(timer);
    }
    lock?.release();
    lock = null;
    runnerIncarnation = null;
    stopped = { reason };

    const elapsedMs = monotonicNow() - startedAt;
    return {
      ...(!confirmed && { stopUnconfirmed: true as const }),
      drained: confirmed && timedOut.length === 0 && elapsedMs <= cleanupLimit(),
      leasesReleased: releases.released,
      byeFlushed: bye.byeSent,
      elapsedMs,
      ...(timedOut.length > 0 ? { timedOut } : {})
    };
  }

  return {
    start,
    status,
    revokeSession,
    stop,
    drain,
    onLinkTerminated(listener): void {
      linkTerminationListener = listener;
    },
    get client() {
      return client;
    },
    get lock() {
      return lock;
    },
    get revokedOnStart() {
      return revokedOnStart;
    },
    get runnerIncarnation() {
      return runnerIncarnation;
    },
    get effectGate() {
      return client?.getRunnerAuthority() ?? options.runnerAuthority;
    }
  };
}
