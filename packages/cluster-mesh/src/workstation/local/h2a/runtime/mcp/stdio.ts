import { tmuxSocketEnv } from "../scoped-temp.mjs";
import { createInterface } from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";

import type { H2AWorkspaceRef } from "../../identity.js";
import { H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS, type H2ASession } from "../../session.js";

import { createInboxWakeHandler, type InboxWakeDriver } from "../drive/inbox-wake.js";
import {
  detectLocalLaunchContext,
  detectTmuxLaunchContext
} from "../drive/index.js";
import { MutationLockUnavailableError, withoutLockOwnership, withRequestLockBudget } from "../handover/mutation.js";
import { observeProcess } from "../handover/admission.js";
import { createLocalStore } from "../local-files/index.js";
import { launchedTerminal, listPresence, reapDeadInstancePresence, reapDeadInstancePresenceAsync, startPresenceJanitor } from "../local-files/presence.js";
import { agentVersion } from "../version/agent-version.js";
import { currentCliVersion } from "../upgrade/index.js";
// PORT-EDGE: inject (P8)
import { captureHostOperatorNotices } from '../../inject-ports.js';
import { createWakeTrace, type WakeTrace } from "./wake-trace.js";
import { getActiveMcpTrace } from "./phase-trace.js";
import { wrapDiagnosticStream } from "./diagnostic-log.js";
import {
  createMcpServer,
  isMcpTransportResult,
  type McpServer
} from "./server.js";
import { sessionOpenRequest, sessionOpenRequestAsync } from "./handlers.js";
import { sharedNotificationPoller } from "./notifications.js";
import { HEARTBEAT_RECOVERED, type HeartbeatFailureReport } from "./sessions.js";
import {
  createIdentityController,
  type ActivationResult,
  type IdentityWorkerGate,
  type McpIdentityController,
  type McpIdentityRequest,
  type ResolvedIdentityMessage
} from "./identity-state.js";
import type { H2aRunDelegation, H2aRunExecutor } from "./agent-launch.js";
import type { FocusBuildManager } from "./focus-jobs.js";
import { appendFocusStaleWarningContent, type FocusVersionStatusProvider } from "./focus-renderer-identity.js";
import type { H2ASendSigner, H2AMessageBackend } from "../send.js";
import type { H2aClusterMeshMessaging } from "../cluster-mesh-messaging.js";
import {
  boundNotificationFrame,
  boundResponseFrame,
  buildInvalidRequestId,
  encodeFrame,
  isAcceptableRequestId,
  type EncodedFrame,
  type JsonRpcId
} from "./frame-budget.js";
import type { PayloadRecoveryRef } from "./payload-store.js";
import { createUiRenderModule } from "./ui-render/index.js";
import { toolsForHost } from "./host-tools.js";
import { negotiateUiExtension, serverUiExtensionCapability } from "./ui-render/negotiation.js";
import { UnknownResourceError, type UiExtensionCapability } from "./ui-render/types.js";
import type { UiRenderModule } from "./ui-render/index.js";

/**
 * Minimal subset of the JSON-RPC 2.0 spec we accept on the wire. The spec
 * allows `id` to be a string, number, or null; we keep it loose since we
 * only echo it back.
 */
interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: unknown;
  result: unknown;
}

interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: unknown;
  error: { code: number; message: string; data?: unknown };
}

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface RunMcpStdioOptions {
  /** Filesystem root for the local-files store. */
  root: string;
  /** Shared daemon store; sessions, identity and notification state stay per attachment. */
  store?: ReturnType<typeof createLocalStore>;
  participant?: import('../handover/participants.js').AttachmentParticipant;
  /** True when hosted inside the machine-local central daemon (enforces 0 spawnSync). */
  centralAttachment?: boolean;
  /**
   * The AGENT's own pid, resolved by the bridge that knows it (the central
   * attachment passes the shim process identity). Auto-open stamps it instead
   * of `process.pid`, which behind a central would be the CENTRAL's pid.
   * Absent in standalone mode, where this process IS the agent sidecar.
   */
  agentPid?: number;
  /** Agent process start-time (conv-guard epoch) matching `agentPid`, when known. */
  agentStartTime?: number;
  /** Captured launch environment, never the daemon's environment. */
  sessionEnv?: NodeJS.ProcessEnv;
  /** Internal transport adapter seam; does not change the MCP tool contract. */
  onServer?: (server: McpServer) => void;
  /** Workspace boundary for h2a_run; defaults to the server startup cwd. */
  workspaceRoot?: string;
  /**
   * The `--host` profile this server is spawned for. It gates `tools/list`
   * (host-tools.ts): a host that does not support the ui:// render set, or
   * whose admission rule refuses a tool, never sees it listed.
   */
  host?: string;
  /** Test seam for h2a_run; production uses the argv-only subprocess bridge. */
  runExecutor?: H2aRunExecutor;
  /** Shared central Focus build manager (when hosted behind mcp-central). */
  focusBuildManager?: FocusBuildManager;
  /** Optional live served/installed version status provider (central passes DriftSensor snapshot). */
  focusVersionStatus?: FocusVersionStatusProvider;
  /**
   * The shared identity-worker admission gate (when hosted behind mcp-central).
   * Absent for a standalone stdio server, which then bounds its own single fork.
   */
  identityWorkerGate?: IdentityWorkerGate;
  /** Trusted signer resolved by mcp-serve, never from JSON-RPC arguments. */
  sendContext?: H2ASendSigner;
  messageBackend?: H2AMessageBackend;
  clusterMesh?: H2aClusterMeshMessaging;
  /** Readable stream of newline-delimited JSON-RPC requests. */
  stdin: Readable;
  /** Writable stream for newline-delimited JSON-RPC responses. */
  stdout: Writable;
  /** Writable stream for diagnostics (never used for protocol traffic). */
  stderr: Writable;
  stderrIsTTY?: boolean; // injected TTY check (#873); defaults to `stderr.isTTY`
  /**
   * Optional override for the SessionRegistry heartbeat interval in ms.
   * Defaults to H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS or, if set, the
   * H2A_HEARTBEAT_INTERVAL_MS environment variable.
   */
  heartbeatIntervalMs?: number;
  /**
   * Optional override for the NotificationDispatcher poll interval in ms.
   * Defaults to the heartbeat interval or, if set, the
   * H2A_NOTIFY_INTERVAL_MS environment variable.
   */
  notifyIntervalMs?: number;
  /**
   * Optional override for session expiry in ms. Defaults to
   * H2A_SESSION_DEFAULT_EXPIRY_MS or, if set, H2A_SESSION_EXPIRY_MS.
   */
  expiryMs?: number;
  /**
   * DEC-105 (EVO-6): open a presence session automatically when the server
   * boots, so the host is on the bus at startup without an explicit
   * `/h2a connect`. The session auto-closes on shutdown (DEC-051); the agent
   * can still close it early with `h2a_session_close` (`/h2a disconnect`).
   */
  autoOpen?: {
    readonly instance: string;
    readonly host?: string;
    readonly workspace?: H2AWorkspaceRef;
    readonly name?: string;
    readonly scopes?: readonly string[];
    /**
     * Re-reads the host-native display title on each heartbeat (spec
     * 2026-07-25-h2a-lane-addressing §D1b). Omit to freeze the name — which is
     * what an explicit `--name` does.
     */
    readonly refreshDisplayName?: () => string | undefined;
    readonly museProviderStart?: number;
    /** Set only for a locally-derived sidecar identity (not --instance). */
    readonly delegationEligible?: true;
  };
  /**
   * Internal structured-launch readiness handshake. When present, auto-open is
   * mandatory and this process atomically publishes the correlated ACK only
   * after the presence session is open. It is never an MCP/CLI public option.
   */
  readiness?: {
    readonly file: string;
    readonly nonce: string;
  };
  /**
   * EVO-1 inbox wake (bug #3): when set (with `autoOpen`), inject a signed,
   * h2a-tagged wake line into the host via `driver` whenever a new inbox
   * envelope arrives for the auto-opened instance. The host is woken to run
   * `/h2a receive`. Driver-injected so it's testable; `nativeBackchannelDriver`
   * is the real wake.
   */
  wake?: {
    readonly driver: InboxWakeDriver;
    readonly privateKeyPem: string;
    /** Concrete native PTY session receiving the signed self-wake line. */
    readonly nativeSessionId?: string;
    /** Wake a fresh launch for arrivals between publishing presence and arming wake. */
    readonly wakePendingInbox?: boolean;
    readonly nativeReader?: boolean;
    /** #939: this driver can only deliver into this process's own local target. */
    readonly selfWakeTargetRequired?: boolean;
  };
  /**
   * L2: the DEFERRED identity request. When present (and `autoOpen` is NOT),
   * the transport answers `initialize` / `tools/list` / `h2a_identity_status`
   * IMMEDIATELY and resolves identity asynchronously in a child worker; the
   * presence session, live signer, wake and readiness ACK are published only
   * once identity is really bound (state `identity_ready`). Mutually exclusive
   * with the eager `autoOpen` path (kept for the existing consumers/tests).
   */
  identityRequest?: McpIdentityRequest;
  /** A1: boot starts neither identity nor the scan; first need activates both. */
  lazyAutoOpen?: boolean;
  /**
   * L2: how to activate once the worker resolved a valid identity. `buildAutoOpen`
   * turns the resolved identity into the presence-session config (same shape as
   * `autoOpen`); `buildWake` builds the inbox-wake config from the private key
   * read AFTER activation; `readiness` carries the structured-launch challenge.
   * Supplied by `runMcpServe`; never a public MCP/CLI option.
   */
  identityActivation?: {
    bindMessaging?: (signer: H2ASendSigner, signal: AbortSignal) => Promise<H2aClusterMeshMessaging>;
    buildAutoOpen: (identity: ResolvedIdentityMessage) => NonNullable<RunMcpStdioOptions["autoOpen"]>;
    buildWake?: (
      privateKeyPem: string,
      instance: string,
      host: string | undefined
    ) => NonNullable<RunMcpStdioOptions["wake"]> | undefined;
  };
  /**
   * Optional abort signal for graceful shutdown. When it aborts, the server
   * closes its sessions (presence → `closed`, so peers no longer see a
   * false-live) and resolves. The real entry (bin.ts) wires SIGTERM/SIGINT/
   * SIGHUP to an AbortController so a host kill cleans presence immediately
   * instead of leaving it to expire. Tests omit it (no process listeners).
   */
  signal?: AbortSignal;
}

function envInt(name: string, env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[name];
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "@sentropic/h2a";

// The MCP `serverInfo.version` MUST be the real package version, not a frozen
// literal — a stale `0.1.1` made `initialize` disagree with the plugin manifest
// and `h2a --version`, defeating the version-drift diagnosis (#275). Resolved
// from package.json via `currentCliVersion()` and cached (initialize is rare,
// but the read is trivial and total — it falls back to "0.0.0" on any error).
let cachedServerVersion: string | undefined;
function serverVersion(): string {
  if (cachedServerVersion === undefined) {
    try {
      cachedServerVersion = currentCliVersion();
    } catch {
      cachedServerVersion = "0.0.0";
    }
  }
  return cachedServerVersion;
}

function validatedSidecarSession(value: string): string | undefined {
  const name = value.trim();
  return name && name.length <= 128 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(name)
    ? name
    : undefined;
}

export function currentTmuxSessionForSidecar(env: NodeJS.ProcessEnv): string | undefined {
  if (env.H2A_NATIVE_PTY_SESSION) return validatedSidecarSession(env.H2A_NATIVE_PTY_SESSION);
  const pane = env.TMUX_PANE;
  if (!pane || !/^%\d+$/.test(pane)) {
    return undefined;
  }
  try {
    const result = spawnSync(
      "tmux",
      ["display-message", "-p", "-t", pane, "#{session_name}"],
      { encoding: "utf8", timeout: 250, env },
    );
    return result.status === 0 ? validatedSidecarSession(result.stdout ?? "") : undefined;
  } catch {
    return undefined;
  }
}

function recordTmuxOwner(session: string, instance: string, env: NodeJS.ProcessEnv): void {
  try {
    spawnSync(
      "tmux",
      ["set-option", "-t", `=${session}`, "@h2a_owner_instance", instance],
      { stdio: "ignore", timeout: 250, env },
    );
  } catch {
    // A missing tmux server means the owner link stays unknown; never invent it.
  }
}

function currentTmuxSessionForSidecarAsync(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  if (env.H2A_NATIVE_PTY_SESSION) return Promise.resolve(validatedSidecarSession(env.H2A_NATIVE_PTY_SESSION));
  const pane = env.TMUX_PANE;
  if (!pane || !/^%\d+$/.test(pane)) {
    return Promise.resolve(undefined);
  }
  return new Promise<string | undefined>((resolveSession) => {
    let settled = false;
    let out = "";
    let timer: NodeJS.Timeout | undefined;
    const finish = (value: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveSession(value);
    };
    let child;
    try {
      const socketEnv = tmuxSocketEnv(env);
      if (socketEnv.TMUX_PANE !== pane) {
        finish(undefined);
        return;
      }
      child = spawn("tmux", ["display-message", "-p", "-t", pane, "#{session_name}"], {
        stdio: ["ignore", "pipe", "ignore"],
        env: socketEnv
      });
    } catch {
      finish(undefined);
      return;
    }
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish(undefined);
    }, 250);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => { out += String(chunk); });
    child.once("error", () => finish(undefined));
    child.once("close", code => finish(code === 0 ? validatedSidecarSession(out) : undefined));
  });
}

function recordTmuxOwnerAsync(session: string, instance: string, env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise<void>((resolveOwner) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveOwner();
    };
    let child;
    try {
      child = spawn("tmux", ["set-option", "-t", `=${session}`, "@h2a_owner_instance", instance], {
        env: tmuxSocketEnv(env),
        stdio: "ignore"
      });
    } catch {
      finish();
      return;
    }
    timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      finish();
    }, 250);
    timer.unref?.();
    child.once("error", finish);
    child.once("exit", finish);
  });
}

export const H2A_MCP_READY_FILE_ENV = "H2A_MCP_READY_FILE";
export const H2A_MCP_READY_NONCE_ENV = "H2A_MCP_READY_NONCE";
export const H2A_MCP_READY_KIND = "h2a.mcp.ready";

function publishReadinessAck(
  readiness: NonNullable<RunMcpStdioOptions["readiness"]>,
  sessionId: string
): void {
  const temporary = `${readiness.file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({
        kind: H2A_MCP_READY_KIND,
        version: 1,
        nonce: readiness.nonce,
        pid: process.pid,
        sessionId
      })}\n`,
      { encoding: "utf8", mode: 0o600, flag: "wx" }
    );
    // Hard-linking a fully-written file to the final name is atomic and refuses
    // to overwrite an existing ACK. The launcher owns a private 0700 directory.
    linkSync(temporary, readiness.file);
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The final link is the only readiness signal; temp cleanup is best effort.
    }
  }
}

function errorResponse(
  id: unknown,
  code: number,
  message: string,
  data?: unknown
): JsonRpcErrorResponse {
  const error: JsonRpcErrorResponse["error"] = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function successResponse(id: unknown, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: "2.0", id, result };
}

/**
 * L3: the SEP-1865 ui capability negotiated on THIS stdio connection. One
 * `runMcpStdio` process serves one client, but the negotiated state still
 * lives per-connection (initialize is the only method allowed to write it).
 */
interface StdioConnectionState {
  uiCapability?: UiExtensionCapability;
  /** The `--host` profile; gates tools/list (host-tools.ts). */
  readonly host?: string;
  /** Client-gone signal: fencing the lock FIFO waiters of this connection. */
  signal?: AbortSignal;
}

/** A malformed JSON-RPC params payload for a method that requires arguments. */
class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

function handleMethod(
  server: McpServer,
  method: string,
  params: unknown,
  connection: StdioConnectionState
): unknown | Promise<unknown> {
  if (method === "initialize") {
    // L3: negotiate io.modelcontextprotocol/ui from the client's advertised
    // capabilities and ALWAYS advertise the extension back with the
    // resource surface (h2a spec §2.1).
    connection.uiCapability = negotiateUiExtension(params);
    return {
      protocolVersion: PROTOCOL_VERSION,
      serverInfo: { name: SERVER_NAME, version: serverVersion() },
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        extensions: { "io.modelcontextprotocol/ui": serverUiExtensionCapability }
      }
    };
  }
  if (method === "tools/list") {
    return { tools: toolsForHost(server.listTools(), connection.host) };
  }
  if (method === "resources/list") {
    return server.listResources(connection);
  }
  if (method === "resources/read") {
    const p = (params ?? {}) as { uri?: unknown };
    if (typeof p.uri !== "string" || p.uri.length === 0) {
      throw new InvalidParamsError("resources/read requires a string uri");
    }
    return server.readResource(p.uri, connection);
  }
  if (method === "tools/call") {
    const p = (params ?? {}) as { name?: unknown; arguments?: unknown };
    const name = typeof p.name === "string" ? p.name : "";
    // `h2a_remote_rc` refuses a raw null, array or primitive itself (no coercion to {}).
    const args =
      name === "h2a_remote_rc" || (p.arguments && typeof p.arguments === "object")
        ? (p.arguments as Record<string, unknown>)
        : {};
    const format = (result: unknown) => {
      if (isMcpTransportResult(result)) return result;
      return appendFocusStaleWarningContent(result, {
        content: [{ type: "text", text: JSON.stringify(result) }],
        isError: Boolean(result && typeof result === "object" && "error" in result &&
          !(name === "h2a_run" && "state" in result && result.state === "unknown")),
      });
    };
    const result = server.callTool(name, args, connection);
    return result instanceof Promise ? result.then(format) : format(result);
  }
  // Sentinel: the caller will map this to JSON-RPC -32601.
  throw new MethodNotFoundError(method);
}

class MethodNotFoundError extends Error {
  constructor(public readonly method: string) {
    super(`Method not found: ${method}`);
    this.name = "MethodNotFoundError";
  }
}

/**
 * Run the MCP server over a JSON-RPC 2.0 newline-delimited stdio transport.
 *
 * Reads requests from `stdin`, writes responses to `stdout` (one per line),
 * uses `stderr` for diagnostics only. Resolves once `stdin` reaches EOF.
 * A malformed line or a tool-dispatch throw never crashes the loop: each
 * is reported as a structured JSON-RPC error response.
 */
export function runMcpStdio(options: RunMcpStdioOptions): Promise<void> {
  const sessionEnv = options.sessionEnv ?? process.env;
  const { root, stdin, stdout } = options;
  // #873: diagnostics never paint over an inherited TTY; unchanged off-TTY.
  const stderr = wrapDiagnosticStream(options.stderr, { isTTY: options.stderrIsTTY });
  const consentTelemetry = (line: string) => { stderr.write(`${line}\n`); };
  // L0 trace: the ambient per-attempt trace installed by bin.ts. Undefined in
  // unit tests and normal CLI verbs → every call is a no-op. It only ever
  // writes to stderr, never to the JSON-RPC stdout stream.
  const trace = getActiveMcpTrace();
  let wakeTrace: WakeTrace | undefined;
  // Only the FIRST tool response is the calibration milestone; the rest are
  // still measured but tagged distinctly.
  let firstToolCallTraced = false;
  if (options.readiness && !options.autoOpen && !options.identityRequest) {
    throw new Error("structured readiness requires successful auto-open");
  }
  if (options.autoOpen && options.identityRequest) {
    throw new Error("autoOpen and identityRequest are mutually exclusive");
  }
  // L3: load and verify the vendored DS elements build (synchronously, so the
  // readiness contract below is unchanged). An integrity_mismatch (or any
  // load failure) NEVER takes the transport down (§7.2): the server starts
  // without the ui:// resource surface, the refusal noted on stderr only.
  let uiRender: UiRenderModule | undefined;
  try {
    uiRender = createUiRenderModule();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    stderr.write(`h2a mcp-serve: ui-render assets unavailable (ui:// resources disabled): ${message}\n`);
  }
  // L2: the live signing identity, set only once identity is really bound. The
  // server reads it on each h2a_send via `getSendContext`, so a signer that only
  // becomes available after asynchronous activation is picked up with no rebuild.
  let liveClusterMesh: H2aClusterMeshMessaging | undefined;
  let liveSendContext: H2ASendSigner | undefined = options.sendContext;
  // Seals the row an activation is opening; `h2a_send` still waits for `liveSendContext`.
  let openingSigner: H2ASendSigner | undefined;
  // Forward reference to the identity controller; assigned below when the
  // deferred identity path is used. The server guards signed/mutating tools by
  // reading its state on every call.
  let identityController: McpIdentityController | undefined;
  const heartbeatIntervalMs =
    options.heartbeatIntervalMs ?? envInt("H2A_HEARTBEAT_INTERVAL_MS", sessionEnv);
  const notifyIntervalMs =
    options.notifyIntervalMs ??
    envInt("H2A_NOTIFY_INTERVAL_MS", sessionEnv) ??
    heartbeatIntervalMs;
  const expiryMs = options.expiryMs ?? envInt("H2A_SESSION_EXPIRY_MS", sessionEnv);
  // The stdio transport carries live agent sessions; enable autoHeartbeat so
  // the presence file stays fresh while this mcp-serve process is alive.
  let delegation: H2aRunDelegation | undefined;
  let delegableInstance: string | undefined;
  // Muse and Vibe start their MCP server without the launch environment. Read
  // per call: the launch reader that knows the terminal may publish after us.
  const launchedDelegation = (): H2aRunDelegation | undefined => {
    if (options.centralAttachment || !autoOpenedSessionId || !delegableInstance) return undefined;
    const live = listPresence(root, { sweep: false });
    const own = live.find(row => row.sessionId === autoOpenedSessionId && row.instance === delegableInstance);
    const terminal = own && launchedTerminal(live, own);
    return terminal ? { origin: "mcp:h2a_run", delegatorInstance: delegableInstance, delegatorTmuxSession: terminal } : undefined;
  };
  // L1: forward reference — the notification sink is installed on the server
  // below, but the bounded emitter needs `server.frameBudget`/`payloadStore`,
  // which only exist after creation. Ticks are unref'd and interval-driven, so
  // the real emitter is always assigned before the first tick fires.
  let emitNotification: (
    notification: unknown,
    meta: { method: string; topic?: string | undefined; sequence?: number }
  ) => { accepted: boolean } = () => ({ accepted: false });
  let operatorNotices: readonly string[] = [];
  // Deferred so startup/read-only identity requests never wait for host probes.
  const refreshNotices = () => { operatorNotices = captureHostOperatorNotices(); };
  setImmediate(refreshNotices);
  const noticeTimer = setInterval(refreshNotices, 60_000);
  noticeTimer.unref();
  // Without a central this mcp-serve is a janitor candidate (one runner per host).
  const stopJanitor = options.centralAttachment ? () => {} : startPresenceJanitor(root);
  const server = createMcpServer({
    transport: options.centralAttachment ? "central" : "stdio",
    // #873: consent telemetry follows the injected stderr / stderrIsTTY route.
    consentTelemetry,
    operatorNotices: () => operatorNotices,
    ...(options.store ? { store: options.store } : {}),
    ...(options.participant ? { participant: options.participant } : {}),
    root,
    workspaceRoot: options.workspaceRoot ?? process.cwd(),
    ...(options.runExecutor ? { runExecutor: options.runExecutor } : {}),
    ...(options.focusBuildManager ? { focusBuildManager: options.focusBuildManager } : {}),
    ...(options.focusVersionStatus ? { focusVersionStatus: options.focusVersionStatus } : {}),
    // A launch whose completion failed (fenced operation included) is logged
    // here instead of killing the process: bounded cause, never a secret.
    onCompletionError: info => stderr.write(`h2a mcp-serve: launch completion failed${info.fenced ? ' (operation fenced)' : ''}: ${info.launchId}: ${info.cause}\n`),
    focusEnv: sessionEnv,
    ...(options.sendContext ? { sendContext: options.sendContext } : {}),
    messageBackend: options.messageBackend,
    getClusterMesh: () => liveClusterMesh ?? options.clusterMesh,
    // L3: the verified ui:// render module composes the SEP-1865 resource
    // surface into this server; absent → resources/* answers the honest
    // empty set / -32002 refusal.
    ...(uiRender ? { uiRender } : {}),
    // L2: with a deferred identity, the store must not write on boot so
    // initialize/tools-list/status answer on a read-only or not-yet-created root.
    ...(options.identityRequest ? { storeInitialize: false } : {}),
    ...(options.lazyAutoOpen ? { lazyAutoOpen: true } : {}),
    // L2: the live signer is read on each call so post-activation availability
    // (or its absence after a failure) is always reflected honestly.
    getSendContext: () => liveSendContext,
    get identity() {
      return identityController;
    },
    delegationContext: () => delegation ?? launchedDelegation(),
    sessions: {
      autoHeartbeat: true,
      sealSigner: () => openingSigner ?? liveSendContext,
      // One line per backoff window, not per tick: `suppressed` is how many
      // consecutive attempts that window folded into this line. `heartbeat_recovered`
      // closes the window instead of opening another one.
      onHeartbeatError: (error) => {
        const report = error as Partial<HeartbeatFailureReport> & { code?: string };
        if (report?.code === HEARTBEAT_RECOVERED) {
          stderr.write(`h2a mcp-serve: presence heartbeat recovered after ${report.failures ?? 0} failed attempt(s)\n`);
          return;
        }
        const detail = report?.suppressed !== undefined
          ? `${report.message ?? report.code}; ${report.suppressed} suppressed attempt(s), retrying in ~${report.windowMs}ms`
          : `${error instanceof Error ? error.message : String(error)}; retrying next tick`;
        stderr.write(`h2a mcp-serve: presence heartbeat failed; ${detail}\n`);
      },
      ...(heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs } : {}),
      ...(expiryMs !== undefined ? { expiryMs } : {}),
      // Tool-call opens (`h2a_session_open` without `pid`) stamp the agent
      // pid the bridge resolved — never this process, which behind a central
      // would be the central's pid. With no agent pid known the registry
      // refuses pid-less opens instead of naming the wrong owner.
      ...(options.agentPid !== undefined ? { defaultPid: options.agentPid } : {}),
      ...(options.centralAttachment && options.agentPid === undefined ? { requireExplicitPid: true } : {}),
      ...(options.centralAttachment ? { observeStartTime: (pid: number) =>
        pid === options.agentPid ? options.agentStartTime : undefined
      } : !options.participant ? { observeStartTime: (pid: number) => {
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid !== autoOpenPid()) return undefined;
        const startTime = observeProcess(pid).startTime;
        if (startTime === undefined || observeProcess(pid).startTime !== startTime || pid !== autoOpenPid()) return undefined;
        return startTime;
      } } : {})
    },
    notifications: {
      onError: (error) => {
        wakeTrace?.("poll-failed");
        stderr.write(`h2a mcp-serve: notification scan failed; retrying next tick: ${error instanceof Error ? error.message : String(error)}\n`);
      },
      ...(notifyIntervalMs !== undefined ? { intervalMs: notifyIntervalMs } : {}),
      sink: (notification, sequence) =>
        emitNotification(notification, {
          method: notification.method,
          sequence,
          topic:
            typeof notification.params?.topic === "string"
              ? notification.params.topic
              : undefined
        })
    }
  });

  // NOTIFY-POLL-01: central-owned shared scan per cadence (independent of attachment lifetime).
  if (options.centralAttachment && options.store) {
    server.notifications.useSharedPoller(sharedNotificationPoller(options.store, notifyIntervalMs ?? H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS, root));
  }

  // ---------------------------------------------------------------------------
  // L1: the SINGLE bounded output writer. Every frame — success, error, parse
  // error, initialize, tools/list, a preformatted Track result, AND every pushed
  // notification — is bounded to the frame budget here; there is NO direct write
  // to `stdout` anywhere else. Writes are ordered and drain-aware (backpressure),
  // and the queue is byte-bounded so a slow reader cannot grow memory unbounded.
  // ---------------------------------------------------------------------------
  const frameBudget = server.frameBudget;
  const recover = (intactJson: string): PayloadRecoveryRef | undefined => {
    try {
      // #917 RC-2 item 1: on a central attachment the persist must never wait
      // on flock (spawnSync, up to 5 s, self-deadlocking against an async
      // bothLocks holder). Non-blocking: contention fails closed with no
      // recovery ref and the dispatcher retries next tick. Standalone stdio
      // keeps the blocking persist so CLI callers still get a recovery ref.
      return server.payloadStore.persistOutput(
        Buffer.from(intactJson, "utf8"),
        options.centralAttachment ? { nonBlocking: true } : undefined);
    } catch (error) {
      // Let boundNotificationFrame record the real cause instead of "unknown";
      // boundResponseFrame catches it and simply drops the recovery ref.
      if (error instanceof MutationLockUnavailableError) throw error;
      return undefined;
    }
  };
  const MAX_QUEUE_BYTES = 8 * 1024 * 1024;
  let writeChain: Promise<void> = Promise.resolve();
  let queuedBytes = 0;
  function enqueueLine(line: string): Promise<void> {
    const bytes = Buffer.byteLength(line, "utf8");
    queuedBytes += bytes;
    writeChain = writeChain
      .then(
        () =>
          new Promise<void>((resolve, reject) => {
            stdout.write(line, (err) => err ? reject(err) : resolve());
          })
      )
      .then(
        () => {
          queuedBytes -= bytes;
        },
        (err) => {
          queuedBytes -= bytes;
          throw err;
        }
      );
    writeChain.catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        stderr.write(`h2a mcp-serve: stdout write error: ${message}\n`);
      } catch {
        /* stderr is diagnostic-only; a broken diagnostic sink is not fatal */
      }
    });
    return writeChain;
  }
  /** Bound and enqueue a JSON-RPC response; returns the frame ACTUALLY emitted. */
  function emitResponse(id: JsonRpcId, responseObject: unknown): EncodedFrame {
    const frame = boundResponseFrame(id, responseObject, frameBudget, recover);
    enqueueLine(frame.line);
    return frame;
  }
  emitNotification = (notification, meta): { accepted: boolean } => {
    if (queuedBytes > MAX_QUEUE_BYTES) {
      // Queue bound: drop rather than grow memory unbounded. A response is never
      // dropped; a notification is retried by the dispatcher (snapshot held).
      try {
        stderr.write(`h2a mcp-serve: notification queue full; dropped ${meta.method}\n`);
      } catch {
        /* diagnostic only */
      }
      return { accepted: false };
    }
    const outcome = boundNotificationFrame(notification, meta, frameBudget, recover);
    if (!outcome) {
      try {
        stderr.write(`h2a mcp-serve: dropped unserializable notification ${meta.method}\n`);
      } catch {
        /* diagnostic only */
      }
      return { accepted: false };
    }
    let callback: unknown;
    // L2 §4 items 3-4 (NB-5 trade-off): on a central attachment, callback admission
    // happens asynchronously in mcp-central.ts via beginAsync('callback', { nonBlocking: true })
    // after buffering the event in logical.notifications. emitNotification stays sync so
    // NotificationDispatcher advances its snapshot immediately; standalone stdio performs
    // sync nonBlocking admission here and returns { accepted: false } on contention.
    if (options.participant && !options.centralAttachment) {
      try {
        callback = options.participant.begin('callback', { nonBlocking: true });
      } catch (error) {
        if (
          error instanceof MutationLockUnavailableError ||
          (error as { code?: string })?.code === 'mutation_lock_unavailable'
        ) {
          return { accepted: false };
        }
        throw error;
      }
    }
    void enqueueLine(outcome.frame.line)
      .then(
        async () => {
          if (meta.sequence !== undefined) server.notifications.markDelivered(meta.sequence);
          if (callback) {
            try {
              await options.participant!.finishAsync(callback, { delivered: true }, false, { nonBlocking: true });
            } catch (finishErr) {
              if (
                finishErr instanceof MutationLockUnavailableError ||
                (finishErr as { code?: string })?.code === 'mutation_lock_unavailable'
              ) {
                options.participant!.manager.enqueuePendingFinish(callback, { delivered: true }, false);
              }
            }
          }
        },
        async (error) => {
          if (callback) {
            try {
              await options.participant!.finishAsync(callback, { state: 'unknown', error: String(error) }, true, { nonBlocking: true });
            } catch (finishErr) {
              if (
                finishErr instanceof MutationLockUnavailableError ||
                (finishErr as { code?: string })?.code === 'mutation_lock_unavailable'
              ) {
                options.participant!.manager.enqueuePendingFinish(callback, { state: 'unknown', error: String(error) }, true);
              }
            }
          }
        }
      )
      .catch((err) => {
        try {
          stderr.write(`h2a mcp-serve: notification callback finish error: ${err instanceof Error ? err.message : String(err)}\n`);
        } catch {
          /* diagnostic only */
        }
      });
    return { accepted: outcome.accepted };
  };

  // DEC-052: start the periodic diff scan so subscribed sessions receive
  // pushed presence/inbox/negotiation notifications. A1: a LAZY bridge owns
  // no session yet, so it starts the scan with its registration instead.
  const lazyAutoOpen = options.lazyAutoOpen === true;
  const connectionAbort = new AbortController();
  if (options.signal) {
    if (options.signal.aborted) connectionAbort.abort();
    else options.signal.addEventListener("abort", () => connectionAbort.abort(), { once: true });
  }
  let didShutdown = false;
  let lazyStarted: Promise<unknown> | undefined;
  const startLazyActivation = (): Promise<unknown> => {
    lazyStarted ??= (async () => {
      try { await identityController?.ensureReady(); }
      finally { if (!didShutdown) server.notifications.start(); }
    })();
    void lazyStarted.catch(() => {});
    return lazyStarted;
  };
  if (!lazyAutoOpen) server.notifications.start();

  let meshTimer: ReturnType<typeof setInterval> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  function shutdown(reason: "transport_closed" | "signal" = "transport_closed"): void {
    clearInterval(noticeTimer);
    stopJanitor();
    if (didShutdown) return;
    didShutdown = true;
    if (meshTimer) clearInterval(meshTimer);
    try {
      // L2: the transport is gone — cancel any in-flight identity resolution so
      // no NEW transaction starts and no late activation/ACK can follow. A
      // transaction already entered under a lock finishes cooperatively; a
      // blocked worker is logged, never SIGKILL'd (it may hold a fence).
      identityController?.cancel(reason);
    } catch {
      /* best effort */
    }
    try {
      server.notifications.stop();
      if (options.participant?.transferred()) server.sessions.suspend();
      else server.sessions.closeAll("closed");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`h2a mcp-serve: shutdown error: ${message}\n`);
    }
  }
  function shutdownAsync(reason: "transport_closed" | "signal" = "transport_closed"): Promise<void> {
    if (!options.centralAttachment) {
      shutdown(reason);
      if (!options.focusBuildManager) {
        return server.focusBuildManager.close().catch(() => {});
      }
      return Promise.resolve();
    }
    shutdownPromise ??= (async () => {
      clearInterval(noticeTimer);
      stopJanitor();
      if (didShutdown) return;
      didShutdown = true;
      if (meshTimer) clearInterval(meshTimer);
      try {
        identityController?.cancel(reason);
      } catch {
        /* best effort */
      }
      try {
        server.notifications.stop();
        if (options.participant?.transferred()) server.sessions.suspend();
        else await server.sessions.closeAllAsync("closed");
        if (!options.focusBuildManager) {
          await server.focusBuildManager.close();
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        stderr.write(`h2a mcp-serve: shutdown error: ${message}\n`);
      }
    })();
    return shutdownPromise;
  }

  // WP-F: the auto-opened session id, so the line loop can mark MCP activity on
  // it (presence-honesty — proof the host→server channel is carrying traffic).
  let autoOpenedSessionId: string | undefined;

  // DEC-105 (EVO-6): open the presence session at boot. Extracted so BOTH the
  // eager path (identity already resolved) and the L2 deferred path (identity
  // resolved asynchronously in the worker) publish presence the same way. Throws
  // on open failure so each caller maps it to its own contract.
  type AutoOpenConfig = NonNullable<RunMcpStdioOptions["autoOpen"]>;
  function sidecarLaunchContext(cfg: AutoOpenConfig, terminalSession: string | undefined) {
    const context = detectLocalLaunchContext(
      sessionEnv,
      options.workspaceRoot ?? process.cwd(),
      `h2a mcp-serve --host ${cfg.host ?? ""}`.trim()
    );
    if (terminalSession && context?.nativePty) {
      return { ...context, nativePty: { ...context.nativePty, session: terminalSession },
        ...(cfg.museProviderStart ? { museProviderStart: cfg.museProviderStart } : {}) };
    }
    if (terminalSession && context?.tmux) {
      return { ...context, tmux: { ...context.tmux, session: terminalSession } };
    }
    return context;
  }

  // The workspace ref an auto-opened presence must carry: the identity-derived
  // ref when the caller did not name one, so a booted presence is attributable
  // to the conductor election exactly like a presence opened over MCP.
  function autoOpenWorkspaceBinding(cfg: AutoOpenConfig) {
    if (cfg.workspace !== undefined) return undefined;
    return {
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(identityController !== undefined ? { instance: cfg.instance } : {})
    };
  }

  // The pid the auto-opened presence names: the agent's own. Standalone the
  // sidecar IS agent-side so `process.pid` is right; behind a central it
  // would be the CENTRAL's pid (the original bug), so the bridge-resolved
  // `agentPid` is stamped instead — and when no agent pid is known the pid is
  // omitted so the registry refuses (`session_pid_required`) rather than
  // naming the wrong owner.
  function autoOpenPid(): number | undefined {
    if (options.agentPid !== undefined) return options.agentPid;
    return options.centralAttachment ? undefined : process.pid;
  }
  function autoOpenStartTime(): number | undefined {
    return options.centralAttachment ? options.agentStartTime : undefined;
  }
  function traceOpen(row: H2ASession) {
    wakeTrace = createWakeTrace(sessionEnv, !!options.centralAttachment, row);
    if (!wakeTrace) return;
    wakeTrace("route");
    server.sessions.onRowRetired = id => { if (id === row.sessionId) wakeTrace?.("retired"); };
    server.notifications.onInboxPoll = (id, ids, failed) => {
      if (id === row.sessionId) wakeTrace?.(failed ? "read-failed" : "poll", undefined, ids);
    };
  }
  function openAutoOpenSession(cfg: AutoOpenConfig): string {
    const delegatorTmuxSession = currentTmuxSessionForSidecar(sessionEnv);
    const lc = sidecarLaunchContext(cfg, delegatorTmuxSession);
    const binding = autoOpenWorkspaceBinding(cfg);
    const pid = autoOpenPid();
    const startTime = autoOpenStartTime();
    const opened = server.sessions.open({
      ...sessionOpenRequest({
        instance: cfg.instance,
        ...(cfg.host !== undefined ? { host: cfg.host } : {}),
        ...(cfg.workspace !== undefined ? { workspace: cfg.workspace } : {}),
        ...(cfg.name !== undefined ? { name: cfg.name } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        interests: {
          scopes: [...(cfg.scopes ?? ["scope:default"])],
          negotiations: []
        }
      }, binding),
      ...(lc ? { launchContext: lc } : {})
    });
    trace?.phase("session_open");
    traceOpen(opened);
    // Spec 2026-07-25-h2a-lane-addressing §D1b: follow the host-native title
    // for the life of the session so a rename converges into presence within
    // one heartbeat. Absent when the operator passed an explicit `--name`.
    if (cfg.refreshDisplayName) {
      server.sessions.setDisplayNameResolver(opened.sessionId, cfg.refreshDisplayName);
    }
    delegableInstance = cfg.delegationEligible === true ? cfg.instance : undefined;
    if (lc && delegatorTmuxSession && cfg.delegationEligible === true) {
      delegation = {
        origin: "mcp:h2a_run",
        delegatorInstance: cfg.instance,
        delegatorTmuxSession
      };
      if (lc.tmux) recordTmuxOwner(delegatorTmuxSession, cfg.instance, sessionEnv);
    }
    if (options.participant) {
      options.participant.delegationReferences = delegation ? [delegation] : [];
      options.participant.terminalReferences = [{ instance: cfg.instance, launchContext: opened.launchContext ?? null }];
    }
    stderr.write(`h2a mcp-serve: auto-opened session for ${cfg.instance}\n`);
    // Reap the false-live presence left by a previous connection of THIS agent
    // that the host dropped without signalling. Best-effort, same-instance only.
    try {
      const reaped = reapDeadInstancePresence(root, cfg.instance, opened.sessionId);
      if (reaped.length > 0) {
        stderr.write(
          `h2a mcp-serve: reaped ${reaped.length} stale presence file(s) for ${cfg.instance}\n`
        );
      }
    } catch {
      // best-effort
    }
    return opened.sessionId;
  }

  const BACKGROUND_SESSION_OPEN_LOCK_BUDGET_MS = 8_000;
  const runDetachedOwner = <T>(fn: () => T): T => {
    const run = () => withoutLockOwnership(() => withRequestLockBudget(undefined, fn));
    return typeof options.participant?.runOwner === "function"
      ? options.participant.runOwner(run)
      : run();
  };

  function openAutoOpenSessionAsync(cfg: AutoOpenConfig): Promise<string> {
    return runDetachedOwner(async () => {
    const delegatorTmuxSession = await currentTmuxSessionForSidecarAsync(sessionEnv);
    const lc = sidecarLaunchContext(cfg, delegatorTmuxSession);
    const pid = autoOpenPid();
    const startTime = autoOpenStartTime();
    const openReq = {
      ...(await sessionOpenRequestAsync({
        instance: cfg.instance,
        ...(cfg.host !== undefined ? { host: cfg.host } : {}),
        ...(cfg.workspace !== undefined ? { workspace: cfg.workspace } : {}),
        ...(cfg.name !== undefined ? { name: cfg.name } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(startTime !== undefined ? { startTime } : {}),
        interests: {
          scopes: [...(cfg.scopes ?? ["scope:default"])],
          negotiations: []
        }
      }, autoOpenWorkspaceBinding(cfg))),
      ...(lc ? { launchContext: lc } : {})
    };
    const opened = await withRequestLockBudget(
      { deadline: performance.now() + BACKGROUND_SESSION_OPEN_LOCK_BUDGET_MS },
      () => server.sessions.openAsync(openReq)
    );
    trace?.phase("session_open");
    traceOpen(opened);
    if (cfg.refreshDisplayName) {
      server.sessions.setDisplayNameResolver(opened.sessionId, cfg.refreshDisplayName);
    }
    delegableInstance = cfg.delegationEligible === true ? cfg.instance : undefined;
    if (lc && delegatorTmuxSession && cfg.delegationEligible === true) {
      delegation = {
        origin: "mcp:h2a_run",
        delegatorInstance: cfg.instance,
        delegatorTmuxSession
      };
      if (lc.tmux) await recordTmuxOwnerAsync(delegatorTmuxSession, cfg.instance, sessionEnv);
    }
    if (options.participant) {
      options.participant.delegationReferences = delegation ? [delegation] : [];
      options.participant.terminalReferences = [{ instance: cfg.instance, launchContext: opened.launchContext ?? null }];
    }
    stderr.write(`h2a mcp-serve: auto-opened session for ${cfg.instance}\n`);
    try {
      const reaped = await reapDeadInstancePresenceAsync(root, cfg.instance, opened.sessionId);
      if (reaped.length > 0) {
        stderr.write(
          `h2a mcp-serve: reaped ${reaped.length} stale presence file(s) for ${cfg.instance}\n`
        );
      }
    } catch {
      // best-effort
    }
    return opened.sessionId;
    });
  }

  // EVO-1 wake (bug #3): wake the idle host when a new inbox envelope arrives.
  function armInboxWake(cfg: AutoOpenConfig, wakeCfg: NonNullable<RunMcpStdioOptions["wake"]>): void {
    if (options.host === "claude" || cfg.host === "claude") return;
    const wakeInstance = cfg.instance;
    const wakeStore = options.store ?? createLocalStore({ root, consentTelemetry });
    // Self-wake targets THIS process's OWN tmux pane (inherited $TMUX_PANE).
    const ownLaunchContext = () =>
      detectTmuxLaunchContext(
        sessionEnv,
        options.workspaceRoot ?? process.cwd(),
        `h2a mcp-serve --host ${cfg.host ?? ""}`.trim()
      );
    if (wakeCfg.nativeReader && !autoOpenedSessionId) return;
    const allowed = wakeCfg.nativeReader && autoOpenedSessionId && !options.centralAttachment && !options.participant
      ? server.sessions.armNativeReader(autoOpenedSessionId, () =>
          !didShutdown && !connectionAbort.signal.aborted && stdin.readable &&
          sessionEnv.H2A_NATIVE_TARGET_SESSION === wakeCfg.nativeSessionId &&
          sessionEnv.H2A_NATIVE_PTY_SESSION === wakeCfg.nativeSessionId)
      : undefined;
    const wake = createInboxWakeHandler({
      wakeTrace,
      instance: wakeInstance,
      readInbox: () => wakeStore.readInbox(wakeInstance),
      privateKeyPem: wakeCfg.privateKeyPem,
      driver: allowed ? { drive: request => allowed() && wakeCfg.driver.drive(request) } : wakeCfg.driver,
      ...(wakeCfg.wakePendingInbox ? { restoredSeen: [] } : {}),
      ...(options.participant ? { journal: options.participant.wake } : {}),
      ...(cfg.host !== undefined ? { host: cfg.host } : {}),
      resolveLaunchContext: ownLaunchContext,
      // #939: drivers needing our own pane/PTY refuse instead of re-driving `false` every tick.
      ...(wakeCfg.selfWakeTargetRequired
        ? { selfTargetReachable: () => Boolean(wakeCfg.nativeSessionId) || Boolean(ownLaunchContext()?.tmux) }
        : {}),
      ...(wakeCfg.nativeSessionId !== undefined
        ? { resolveNativeSessionId: () => wakeCfg.nativeSessionId }
        : {}),
      log: (line) => stderr.write(`h2a mcp-serve: ${line}\n`)
    });
    if (options.participant) {
      options.participant.wakeHandler = wake;
      options.participant.terminalReferences = [...options.participant.terminalReferences, { instance: cfg.instance,
        ...(wakeCfg.nativeSessionId ? { nativeSessionId: wakeCfg.nativeSessionId } : {}) }];
      options.participant.delegationReferences = delegation ? [delegation] : [];
    }
    server.notifications.setOnInboxArrival((instance) => {
      if (instance !== wakeInstance || (allowed && !allowed())) return;
      void wake().catch(error => stderr.write(`h2a mcp-serve: wake blocked: ${String(error)}\n`));
    });
    wakeTrace?.("arm");
    stderr.write(`h2a mcp-serve: inbox-wake armed for ${wakeInstance}\n`);
  }

  // Eager auto-open: identity was resolved synchronously before the transport
  // (the historical path, kept for existing consumers/tests). Best-effort unless
  // a structured readiness challenge upgrades failure to fatal.
  if (options.autoOpen && !options.centralAttachment) {
    try {
      autoOpenedSessionId = openAutoOpenSession(options.autoOpen);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`h2a mcp-serve: auto-open failed: ${message}\n`);
      if (options.readiness) {
        shutdown();
        throw new Error(`structured auto-open failed: ${message}`);
      }
    }
    if (options.wake) armInboxWake(options.autoOpen, options.wake);
  }

  // L2 deferred identity: the transport is already live (initialize / tools/list
  // / h2a_identity_status answer immediately). The child worker resolves identity
  // OFF this event loop; only once it is really bound do we open the presence
  // session, arm the live signer and wake, and publish the correlated readiness
  // ACK. No provisional key, no early availability ACK.
  if (options.identityRequest) {
    const activation = options.identityActivation;
    type Prepared = { privateKeyPem: string; clusterMesh: H2aClusterMeshMessaging };
    const prepare = activation?.bindMessaging ? async (identity: ResolvedIdentityMessage, signal: AbortSignal): Promise<Prepared> => {
      if (!identity.privateKeyPath) throw new Error("cluster-mesh requires a local signing key");
      let privateKeyPem: string;
      try {
        privateKeyPem = readFileSync(identity.privateKeyPath, "utf8");
      } catch (error) {
        throw new Error(`cannot read identity key: ${error instanceof Error ? error.message : String(error)}`, { cause: "identity_storage_failed" });
      }
      trace?.phase("messaging_bind");
      const clusterMesh = await activation.bindMessaging!({ instance: identity.instance, privateKeyPem }, signal);
      if (clusterMesh.instance !== identity.instance) throw new Error("cluster-mesh: receiver identity mismatch");
      signal.throwIfAborted();
      trace?.phase("messaging_bound");
      return { privateKeyPem, clusterMesh };
    } : undefined;
    const activateSync = (identity: ResolvedIdentityMessage, prepared?: Prepared): ActivationResult => {
      if (!activation) {
        return { ok: false, cause: "identity_worker_failed", message: "no activation wiring" };
      }
      // An explicit --instance override resolves with no key path: presence
      // opens but no signer is available (h2a_send stays refused, honestly).
      let privateKeyPem: string | undefined = prepared?.privateKeyPem;
      if (!prepared && identity.privateKeyPath) {
        try {
          privateKeyPem = readFileSync(identity.privateKeyPath, "utf8");
        } catch (err) {
          return {
            ok: false,
            cause: "identity_storage_failed",
            message: `cannot read identity key: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      }
      const cfg = activation.buildAutoOpen(identity);
      if (cfg.instance !== identity.instance) return { ok: false, cause: "session_open_failed", message: "activation identity mismatch" };
      let sessionId: string;
      openingSigner = privateKeyPem === undefined ? undefined : { instance: cfg.instance, privateKeyPem };
      try {
        sessionId = openAutoOpenSession(cfg);
      } catch (err) {
        return {
          ok: false,
          cause: "session_open_failed",
          message: err instanceof Error ? err.message : String(err)
        };
      } finally {
        openingSigner = undefined;
      }
      autoOpenedSessionId = sessionId;
      // F1: if any later activation step fails, roll ALL partial work back so a
      // failed identity never leaves a live presence session, a live signer, an
      // armed self-wake, or (worse) a published readiness ACK behind it.
      const rollback = (): void => {
        try {
          server.sessions.close(sessionId, "closed");
        } catch {
          /* best effort */
        }
        // Disarm the inbox-wake (it signs self-wake lines) — a no-op handler.
        try {
          server.notifications.setOnInboxArrival(() => {});
        } catch {
          /* best effort */
        }
        liveSendContext = undefined;
        liveClusterMesh = undefined;
        delegation = undefined;
        autoOpenedSessionId = undefined;
      };
      try {
      if (privateKeyPem !== undefined) {
        const wakeCfg = activation.buildWake?.(privateKeyPem, cfg.instance, cfg.host);
        if (wakeCfg) armInboxWake(cfg, wakeCfg);
        // Only NOW is a trusted local signer available for h2a_send.
        liveSendContext = { instance: cfg.instance, privateKeyPem };
      }
      liveClusterMesh = prepared?.clusterMesh;
      } catch (error) {
        rollback();
        return { ok: false, cause: "session_open_failed", message: error instanceof Error ? error.message : String(error) };
      }
      if (options.readiness) {
        try {
          publishReadinessAck(options.readiness, sessionId);
          trace?.phase("readiness_ack");
        } catch (err) {
          // The ACK is the LAST step; a failure here would otherwise leave the
          // session/signer/wake live under a `failed` state — roll them back.
          rollback();
          return {
            ok: false,
            cause: "readiness_ack_failed",
            message: err instanceof Error ? err.message : String(err)
          };
        }
      }
      if (liveClusterMesh) startMeshReceive(liveClusterMesh);
      return { ok: true, sessionId, signer: liveSendContext };
    };
    const activateAsync = (identity: ResolvedIdentityMessage, prepared?: Prepared): Promise<ActivationResult> =>
      runDetachedOwner(async (): Promise<ActivationResult> => {
      if (!activation) {
        return { ok: false, cause: "identity_worker_failed", message: "no activation wiring" };
      }
      let privateKeyPem: string | undefined = prepared?.privateKeyPem;
      if (!prepared && identity.privateKeyPath) {
        try {
          privateKeyPem = readFileSync(identity.privateKeyPath, "utf8");
        } catch (err) {
          return {
            ok: false,
            cause: "identity_storage_failed",
            message: `cannot read identity key: ${err instanceof Error ? err.message : String(err)}`
          };
        }
      }
      const cfg = activation.buildAutoOpen(identity);
      if (cfg.instance !== identity.instance) return { ok: false, cause: "session_open_failed", message: "activation identity mismatch" };
      let sessionId: string;
      openingSigner = privateKeyPem === undefined ? undefined : { instance: cfg.instance, privateKeyPem };
      try {
        sessionId = await openAutoOpenSessionAsync(cfg);
      } catch (err) {
        return {
          ok: false,
          cause: "session_open_failed",
          message: err instanceof Error ? err.message : String(err)
        };
      } finally {
        openingSigner = undefined;
      }
      const rollbackAsync = async (): Promise<void> => {
        try {
          await server.sessions.closeAsync(sessionId, "closed");
        } catch {
          /* best effort */
        }
        try {
          server.notifications.setOnInboxArrival(() => {});
        } catch {
          /* best effort */
        }
        liveSendContext = undefined;
        liveClusterMesh = undefined;
        delegation = undefined;
        autoOpenedSessionId = undefined;
      };
      if (didShutdown) {
        await rollbackAsync();
        return { ok: false, cause: "session_open_failed", message: "attachment closed during activation" };
      }
      autoOpenedSessionId = sessionId;
      try {
        if (privateKeyPem !== undefined) {
          const wakeCfg = activation.buildWake?.(privateKeyPem, cfg.instance, cfg.host);
          if (wakeCfg) armInboxWake(cfg, wakeCfg);
          liveSendContext = { instance: cfg.instance, privateKeyPem };
        }
        liveClusterMesh = prepared?.clusterMesh;
      } catch (error) {
        await rollbackAsync();
        return { ok: false, cause: "session_open_failed", message: error instanceof Error ? error.message : String(error) };
      }
      if (options.readiness) {
        try {
          publishReadinessAck(options.readiness, sessionId);
          trace?.phase("readiness_ack");
        } catch (err) {
          await rollbackAsync();
          return {
            ok: false,
            cause: "readiness_ack_failed",
            message: err instanceof Error ? err.message : String(err)
          };
        }
      }
      if (liveClusterMesh) startMeshReceive(liveClusterMesh);
      return { ok: true, sessionId, signer: liveSendContext };
      });
    const activate = options.centralAttachment ? activateAsync : activateSync;
    identityController = createIdentityController({
      request: options.identityRequest,
      ...(options.identityWorkerGate ? { workerGate: options.identityWorkerGate } : {}),
      env: sessionEnv,
      ...(sessionEnv.H2A_IDENTITY_RETRY_MIN_MS !== undefined ? { retryMinIntervalMs: Number(sessionEnv.H2A_IDENTITY_RETRY_MIN_MS) } : {}),
      activate,
      ...(prepare ? { prepare } : {}),
      log: (line) => stderr.write(`h2a mcp-serve: ${line}\n`)
    });

  }

  if (options.clusterMesh && options.autoOpen) {
    if (options.clusterMesh.instance !== options.autoOpen.instance) {
      shutdown();
      throw new Error("cluster-mesh: receiver identity mismatch");
    }
    startMeshReceive(options.clusterMesh);
  }

  function startMeshReceive(mesh: H2aClusterMeshMessaging): void {
    let polling = false;
    const poll = async () => {
      if (didShutdown || polling) return;
      polling = true;
      try {
        const result = await mesh.drain();
        if (result.rejected.length) stderr.write(`h2a mcp-serve: cluster-mesh rejected ${result.rejected.length} unverified message(s)\n`);
        // NOTIFY-POLL-01: drive the ONE shared snapshot at mesh cadence, never a second scan.
        if (!didShutdown) server.notifications.tick(notifyIntervalMs ?? 1000);
      } catch (error) {
        stderr.write(`h2a mcp-serve: cluster-mesh receive failed: ${(error as Error).message}\n`);
      } finally { polling = false; }
    };
    withoutLockOwnership(() => withRequestLockBudget(undefined, () => {
      meshTimer = setInterval(() => void poll(), notifyIntervalMs ?? 1000);
      meshTimer.unref();
      void poll();
    }));
  }

  // Publish only after every synchronous boot step above has completed and
  // immediately before constructing the stdio loop. Auto-upgrade/re-exec runs
  // in runMcpServe before this function, so it cannot acknowledge early.
  if (!options.identityRequest && options.readiness && autoOpenedSessionId) {
    try {
      publishReadinessAck(options.readiness, autoOpenedSessionId);
      trace?.phase("readiness_ack");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stderr.write(`h2a mcp-serve: readiness ACK failed: ${message}\n`);
      shutdown();
      throw new Error(`structured readiness ACK failed: ${message}`);
    }
  }

  // L3: per-connection SEP-1865 negotiation state (written by initialize).
  // A gone client (transport close, or the shutdown signal from bin.ts) aborts
  // the connection signal so queued mutation waiters are released at once.
  const connection: StdioConnectionState = options.host !== undefined
    ? { host: options.host, signal: connectionAbort.signal }
    : { signal: connectionAbort.signal };

  options.onServer?.(server);
  if (options.autoOpen && options.centralAttachment) {
    const autoOpenCfg = options.autoOpen;
    void openAutoOpenSessionAsync(autoOpenCfg).then(
      (sid) => {
        if (didShutdown) {
          void server.sessions.closeAsync(sid, "closed").catch(() => {});
          return;
        }
        autoOpenedSessionId = sid;
        if (options.wake) armInboxWake(autoOpenCfg, options.wake);
      },
      (err) => {
        const message = err instanceof Error ? err.message : String(err);
        stderr.write(`h2a mcp-serve: auto-open failed: ${message}\n`);
      }
    );
  }
  const rl = createInterface({ input: stdin, crlfDelay: Infinity });
  (stdin as Readable & { ref?: () => void }).ref?.();
  stdin.resume();

  return new Promise<void>((resolve, reject) => {
    // Graceful shutdown on abort (SIGTERM/SIGINT/SIGHUP, wired by bin.ts): close
    // sessions so presence is marked `closed` immediately rather than lingering
    // as false-live until expiry. Idempotent with the rl `close` path below.
    const onAbort = (): void => {
      try {
        rl.close();
      } catch {
        // ignore
      }
      void shutdownAsync("signal").finally(() => {
        // Flush the bounded writer before resolving so no queued frame is lost.
        void writeChain.finally(() => resolve());
      });
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const inFlight = new Set<Promise<unknown>>();
    rl.on("line", async (line) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;

      // WP-F: any non-empty inbound line proves the host→server MCP channel is
      // carrying traffic right now — record it (in-memory; flushed by heartbeat).
      if (autoOpenedSessionId) server.sessions.markActivity(autoOpenedSessionId);

      let request: JsonRpcRequest;
      try {
        request = JSON.parse(trimmed) as JsonRpcRequest;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        emitResponse(null, errorResponse(null, -32700, "Parse error", message));
        return;
      }

      // JSON-RPC 2.0: a message with NO `id` member is a NOTIFICATION — the
      // server MUST NOT reply to it (not even an error). Previously every line
      // got a response with `id: request.id ?? null`, so a notification such as
      // the standard `notifications/initialized` drew back an `id:null` error
      // response, which strict clients (codex's rmcp) reject with "data did not
      // match any variant of untagged enum JsonRpcMessage" — breaking the stream
      // at startup. Gate every stdout write on the message actually being a
      // request (DEC-115).
      const isNotification = !("id" in request);

      // L1: reject an incoming id we cannot correlate within budget (a huge
      // string, an object, an array) BEFORE building any response — so every
      // response id below is a finite number, null, or a ≤128-byte string.
      if (!isNotification && !isAcceptableRequestId(request.id)) {
        emitResponse(null, buildInvalidRequestId());
        return;
      }

      if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
        if (!isNotification) {
          emitResponse(
            (request.id ?? null) as JsonRpcId,
            errorResponse(request.id ?? null, -32600, "Invalid Request")
          );
        }
        return;
      }

      try {
        const requestId =
          typeof request.id === "string" || typeof request.id === "number"
            ? request.id
            : undefined;
        if (trace && request.method === "initialize") {
          trace.phase("initialize_recv", {
            method: "initialize",
            ...(requestId !== undefined ? { requestId } : {})
          });
        }
        if (lazyAutoOpen && !lazyStarted && request.method === "tools/call") {
          const name = (request.params as { name?: unknown } | undefined)?.name;
          const args = (request.params as { arguments?: Record<string, unknown> } | undefined)?.arguments;
          if (typeof name === "string" && server.needsActivation(name, args)) startLazyActivation();
        }
        const pending = handleMethod(server, request.method, request.params, connection);
        // Drain asynchronous mesh requests at EOF while detached launches stay
        // independent of the client transport's lifetime.
        const isLaunch = request.method === "tools/call" &&
          (request.params as { name?: unknown } | undefined)?.name === "h2a_run";
        if (pending instanceof Promise && !isLaunch) inFlight.add(pending);
        let result: unknown;
        try {
          result = pending instanceof Promise ? await pending : pending;
        } finally {
          if (pending instanceof Promise) inFlight.delete(pending);
        }
        // An abandoned asynchronous call still finishes server-side; its
        // receipt stays in the name registry, without writing to a closed pipe.
        if (pending instanceof Promise && didShutdown) return;
        if (!isNotification) {
          // L1: the SINGLE bounded writer serializes ONCE, bounds the exact UTF-8
          // bytes to the frame budget (an oversize result becomes a bounded -32010
          // with a recovery ref — never a raw >B write), and returns the frame
          // ACTUALLY emitted so the L0 calibration measures the true wire size.
          const emitted = emitResponse(
            (request.id ?? null) as JsonRpcId,
            successResponse(request.id ?? null, result)
          );
          // L0 calibration semantics: the PAYLOAD bytes (no trailing newline),
          // as before the single-writer refactor. The budget itself counts the
          // newline; the trace stays payload-exact so the L0 witness is unchanged.
          const bytes = Buffer.byteLength(emitted.json, "utf8");
          if (trace) {
            const rid = requestId !== undefined ? { requestId } : {};
            if (request.method === "initialize") {
              trace.phase("initialize_sent", { bytes, ...rid });
            } else if (request.method === "tools/list") {
              trace.phase("tools_list_sent", { bytes, ...rid });
            } else if (request.method === "tools/call") {
              const rawName =
                request.params && typeof request.params === "object"
                  ? (request.params as { name?: unknown }).name
                  : undefined;
              const toolField = typeof rawName === "string" ? { tool: rawName } : {};
              trace.phase(firstToolCallTraced ? "tool_sent" : "tool_first_sent", {
                bytes,
                ...rid,
                ...toolField
              });
              firstToolCallTraced = true;
            }
          }
        }
      } catch (err) {
        if (isNotification) {
          // An unhandled notification (e.g. `notifications/initialized`) is a
          // silent no-op; surface only genuine internal errors on stderr.
          if (!(err instanceof MethodNotFoundError)) {
            const message = err instanceof Error ? err.message : String(err);
            stderr.write(`h2a mcp-serve: internal error (notification ${request.method}): ${message}\n`);
          }
          return;
        }
        if (err instanceof MethodNotFoundError) {
          emitResponse(
            (request.id ?? null) as JsonRpcId,
            errorResponse(request.id ?? null, -32601, `Method not found: ${err.method}`)
          );
          return;
        }
        // L3: an unknown resource URI is a typed -32002 refusal, never a
        // generic internal error (h2a spec §3.3); malformed params → -32602.
        if (err instanceof UnknownResourceError) {
          emitResponse(
            (request.id ?? null) as JsonRpcId,
            errorResponse(request.id ?? null, -32002, err.message)
          );
          return;
        }
        if (err instanceof InvalidParamsError) {
          emitResponse(
            (request.id ?? null) as JsonRpcId,
            errorResponse(request.id ?? null, -32602, err.message)
          );
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        stderr.write(`h2a mcp-serve: internal error: ${message}\n`);
        emitResponse(
          (request.id ?? null) as JsonRpcId,
          errorResponse(request.id ?? null, -32603, `Internal error: ${message}`)
        );
      }
    });

    rl.on("close", () => {
      connectionAbort.abort();
      if (identityController?.status().state === "identity_pending") identityController.cancel("transport_closed");
      void Promise.allSettled(inFlight).then(() => {
        void shutdownAsync().finally(() => {
          // Flush bounded output after asynchronous cluster-mesh requests finish.
          void writeChain.finally(() => resolve());
        });
      }, (error) => { void shutdownAsync().finally(() => reject(error)); });
    });
    rl.on("error", (err) => {
      void shutdownAsync().finally(() => reject(err));
    });
    // Started once, at boot. NOT because the transport "might" need identity:
    // a launched session registers its presence through it, so deferring the
    // start to the first tool call left such a session invisible. The CPU cost
    // of a queued worker is the retry SCHEDULE (see identity/backoff.ts), not
    // the moment it starts.
    // A1 exception: a LAZY bridge registers in-band on first need instead.
    if (!lazyAutoOpen) identityController?.start();
  });
}
