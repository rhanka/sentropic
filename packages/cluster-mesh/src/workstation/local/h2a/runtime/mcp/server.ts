import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { inspectTempUsage } from "../temp-usage.js";
import { createDiagnosticWriter } from "./diagnostic-log.js";
import { currentIdentity, observeProcess } from "../handover/admission.js";
import { conductorRootForPath } from "../governance/conductor.js";
import { authorizeMcpVibeDelegation, liveWorkspaceSessions, preflightMcpRunAuthorization } from "../governance/vibe-delegation.js";
import { handleDriveConsent, CONSENT_TOOLS } from "../drive/consent-tools.js";
import { resolve } from 'node:path';
import { createLocalStore, type LocalStore } from "../local-files/store.js";
import { canonicalAddress } from "../local-files/paths.js";
import { hasSubcontractorJournal } from "../subcontractors/grants.js";
import type { SubcontractorOptions } from "../subcontractors/service.js";

import {
  handleAppendJournal,
  handleAttestComprehension,
  handleBlockageList,
  handleBlockageRaise,
  handleBlockageResolve,
  handleConflictPosture,
  handleConductor,
  handleConductorAsync,
  handleConductorClaim,
  handleConductorClaimAsync,
  handleConductorRelease,
  handleConductorReleaseAsync,
  handleConductorGrant,
  handleConductorGrantAsync,
  handleConductorRevoke,
  handleConductorRevokeAsync,
  handleConductorLaunchCheck,
  handleConductorLaunchCheckAsync,
  handleConductorLaunch,
  prefetchConductorTrackActivityAsync,
  handleCounteroffer,
  handleDeclareConflitInteret,
  handleDiscoverInstances,
  handleDiscoverSessions,
  handleLoopCreate,
  handleLoopDone,
  handleLoopJoin,
  handleLoopList,
  handleLoopReport,
  handleLoopStatus,
  handleLoopStop,
  handleRemoteKill,
  handleRemoteKillAsync,
  handleRemoteOff,
  handleRemoteOffAsync,
  handleRemoteRc,
  handleRemoteStatus,
  handleRemoteStatusAsync,
  handleEscalate,
  handleInbox,
  handleSend,
  handleNhiAttest,
  handleNhiExport,
  handleNhiInventory,
  handleNhiOffboard,
  handleNhiReport,
  handleOffer,
  handleOpenNegotiation,
  handleRegisterInstance,
  handleSessionClose,
  handleSessionCloseAsync,
  handleSessionOpen,
  handleSessionOpenAsync,
  handleSign,
  handleStabilize,
  type McpErrorResult,
  type McpToolResult
} from "./handlers.js";
import {
  NotificationDispatcher,
  type NotificationSink
} from "./notifications.js";
import {
  SessionRegistry,
  type SessionRegistryOptions
} from "./sessions.js";
import {
  H2A_CLI_MCP_TOOL_DESCRIPTORS,
  type McpToolDescriptor,
  type McpToolName
} from "./tools.js";
// PORT-EDGE: inject (P8)
import {
  InjectionNotRegisteredError,
  TRACK_READ_TOOL_DESCRIPTORS,
  callTrackReadTool,
  getTrackReadToolDescriptors,
  isInjectionRegistered,
  loadH2aRuntime,
  loadProviderEvidence,
  tryGetProviderEvidenceSync,
  type H2aProviderEvidenceModulePort,
  type H2aRuntimePort,
} from "../../inject-ports.js";

import { appendJsonlPrivate, h2aTrustAuditPath } from "../onboarding-core.js";
import { randomUUID } from "node:crypto";
import { H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS, isSessionExpired } from "../../session.js";
import {
  executeH2aRunWithAsyncSpawn,
  createH2aRunLauncher,
  handleH2aRun,
  recordMcpRunDelegation,
  recordMcpRunDelegationAsync,
  resolveCentralCliPath,
  type H2aRunDelegation,
  type H2aRunRequest,
  type H2aRunExecutor
} from "./agent-launch.js";
import { withoutLockOwnership } from "../handover/mutation.js";
import {
  handleH2aFocusBuild,
  handleH2aFocusBuildResult,
  handleH2aFocusCheck,
  handleH2aFocusSubmitBuild,
  handleH2aFocusTemplate,
  type FocusVersionStatusProvider
} from "./focus.js";
import {
  createFocusBuildManager,
  type FocusBuildManager,
  type FocusBuildManagerOptions
} from "./focus-jobs.js";
import type { H2ASendSigner, H2AMessageBackend } from "../send.js";
import type { H2aClusterMeshMessaging } from "../cluster-mesh-messaging.js";
import { createDiscoveryPager, type DiscoveryPager } from "./discovery-pagination.js";
import { createPayloadStore, type PayloadStore } from "./payload-store.js";
import { resolveFrameBudget, type FrameBudget } from "./frame-budget.js";
import { PAYLOAD_MAX_READ_BYTES } from "./payload-store.js";
import { isBrowserTool } from "../browser/tools.js";
// PORT-EDGE: inject (P8)
import { H2A_CLI_MCP_TOOL_NAMES } from "../../mcp.js";
import { MCP_IDENTITY_RETRY_MIN_MS } from "./identity-state.js";
import type { McpIdentityController, McpIdentityStatus } from "./identity-state.js";
import {
  UnknownResourceError,
  type McpReadResourceResult,
  type McpResourceDescriptor,
  type UiExtensionCapability
} from "./ui-render/types.js";
import type { UiRenderModule } from "./ui-render/index.js";
import type { AttachmentParticipant } from "../handover/participants.js";
import { inspectIdentitySlots, operatorCanQuarantine, quarantineWithGrant, RECONNECT_HINT } from "../identity/quarantine.js";
import type { QuarantineCaller } from "../identity/quarantine-grant.js";

export interface CreateMcpServerOptions {
  transport?: "central" | "stdio";
  agentSwitch?: import("../agent-switch.js").SwitchDeps;
  /** In-memory notices captured/refreshed outside request handling. */
  operatorNotices?: () => readonly string[];
  participant?: AttachmentParticipant;
  /** Filesystem root for the backing local-files store. */
  root: string;
  /** Workspace boundary captured when the local MCP server starts. */
  workspaceRoot?: string;
  /** Test seam for the canonical h2a run subprocess bridge. */
  runExecutor?: H2aRunExecutor;
  /**
   * Diagnostic sink for a launch whose server-side completion failed (for
   * example after the operation was fenced). The stdio transport routes it to
   * stderr; it only ever receives the launch id, a bounded cause and the
   * fenced flag, never a prompt or a credential.
   */
  onCompletionError?: (info: { launchId: string; cause: string; fenced: boolean }) => void;
  /** Trusted context of this MCP sidecar, read only when a launch occurs. */
  delegationContext?: () => H2aRunDelegation | undefined;
  /** Hermetic trust and hook adapters for the subcontractor harness. */
  subcontractor?: Pick<SubcontractorOptions, "trustDeps" | "hooks">;
  /**
   * Optional pre-built store. If omitted, the server creates one with
   * `createLocalStore({ root })`. Useful for tests that want to share state
   * with the CLI.
   */
  store?: LocalStore;
  /**
   * Consent telemetry sink for the store this server builds (#873). The stdio
   * transport passes its routed diagnostic stream; the default discards on a
   * TTY process.stderr and is byte-identical to console.error off-TTY.
   */
  consentTelemetry?: (line: string) => void;
  /** Trusted local sidecar identity used by h2a_send; never supplied by tool args. */
  sendContext?: H2ASendSigner;
  messageBackend?: H2AMessageBackend;
  clusterMesh?: H2aClusterMeshMessaging;
  getClusterMesh?: () => H2aClusterMeshMessaging | undefined;
  /**
   * L2: the asynchronous identity readiness controller. When present, mutating /
   * signed / identity-requiring tools are refused with a bounded typed error
   * while identity is `identity_pending` or `identity_failed`, and
   * `h2a_identity_status` reports the live state. Absent → `identity_disabled`
   * (the historical explicit mode) and no gating.
   */
  identity?: McpIdentityController;
  /** A1: register lazily (`CentralMcpAttachment.lazy`); see stdio.ts. */
  lazyAutoOpen?: boolean;
  /**
   * L2: the LIVE signing identity, read on each `h2a_send` so a signer that only
   * becomes available after asynchronous activation is picked up without
   * rebuilding the server. Falls back to `sendContext` when absent.
   */
  getSendContext?: () => H2ASendSigner | undefined;
  /**
   * Optional SessionRegistry overrides. Disabled `autoHeartbeat` is the
   * sane default for in-process tests; the stdio transport enables it.
   */
  sessions?: SessionRegistryOptions;
  /**
   * Optional NotificationDispatcher overrides. The stdio transport installs
   * the sink; tests can drive `dispatcher.tick()` manually.
   */
  notifications?: {
    intervalMs?: number;
    sink?: NotificationSink;
    onError?: (error: unknown) => void;
  };
  /** L1: frame budget override (tests). Defaults to `resolveFrameBudget()`. */
  frameBudget?: FrameBudget;
  /**
   * L3: the composed ui:// render module (SEP-1865 resources). When absent
   * (asset integrity failure or an explicit opt-out) the server advertises no
   * resource content: `resources/list` answers the empty set and every
   * `resources/read` refuses with -32002.
   */
  uiRender?: UiRenderModule;
  /**
   * L2: when `false`, the auto-created store does NOT initialize the layout
   * (no directory / sentinel / file writes) so `initialize` / `tools/list` /
   * `h2a_identity_status` and every read-only tool answer on a read-only or
   * not-yet-created root before identity is ready. Ignored when `store` is
   * supplied. Default `true` (unchanged for existing callers).
   */
  storeInitialize?: boolean;
  /** Shared off-loop Focus build manager (central shares one across reconnects). */
  focusBuildManager?: FocusBuildManager;
  /** Optional base env forwarded to off-loop Focus worker child processes. */
  focusEnv?: Readonly<Record<string, string | undefined>>;
  /** Optional live served/installed version status provider (central passes DriftSensor snapshot). */
  focusVersionStatus?: FocusVersionStatusProvider;
  /** Optional tuning overrides when creating a server-local Focus build manager. */
  focusBuildOptions?: Partial<FocusBuildManagerOptions>;
}

/** Transport context; reuse its identity per connection for UI session state. */
export interface McpCallContext {
  readonly budget?: FrameBudget;
  /** L3: the SEP-1865 ui capability negotiated for THIS connection. */
  readonly uiCapability?: UiExtensionCapability;
  /** Per-request abort signal (HTTP); the server shutdown signal (stdio). */
  readonly signal?: AbortSignal;
  /** Only use for a retry-safe wait. Each completed step gets a fresh budget. */
  readonly waitFor?: import("../central-call-drain.js").WaitFor;
}

export interface McpServer {
  listTools(): McpToolDescriptor[];
  needsActivation(name: string, args: Record<string, unknown> | undefined): boolean;
  callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    context?: McpCallContext
  ): McpToolResult | McpErrorResult | McpTransportResult | Promise<McpToolResult | McpErrorResult | McpTransportResult>;
  /** L3: the `resources/list` surface (empty when no ui render module). */
  listResources(context?: McpCallContext): { resources: McpResourceDescriptor[] };
  /**
   * L3: the `resources/read` surface; an unknown URI (or a server without
   * the ui render module) raises `UnknownResourceError` → JSON-RPC -32002.
   */
  readResource(uri: string, context?: McpCallContext): McpReadResourceResult;
  /** Per-server SessionRegistry, exposed for transport-layer shutdown hooks. */
  readonly sessions: SessionRegistry;
  /** Per-server NotificationDispatcher (DEC-052). */
  readonly notifications: NotificationDispatcher;
  /** L1: per-root durable store for oversize output recovery. */
  readonly payloadStore: PayloadStore;
  /** L1: the frame budget bounding every emission of this server. */
  readonly frameBudget: FrameBudget;
  /** L3: the composed ui render module, when the asset set verified. */
  readonly uiRender?: UiRenderModule;
  /** Async off-loop Focus build manager. */
  readonly focusBuildManager: FocusBuildManager;
}

/** A tool result already formatted for the MCP transport (used by Track reads). */
export interface McpTransportResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

export function isMcpTransportResult(value: unknown): value is McpTransportResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "content" in value &&
    Array.isArray((value as { content?: unknown }).content)
  );
}

const TRACK_READ_TOOL_NAMES = new Set<string>(TRACK_READ_TOOL_DESCRIPTORS.map((tool) => tool.name));

/** Every tool name the server actually implements (h2a + Track read surface). */
const KNOWN_TOOL_NAMES = new Set<string>([
  ...H2A_CLI_MCP_TOOL_NAMES,
  ...TRACK_READ_TOOL_NAMES
]);

/**
 * L2: the tools that stay available while identity is pending/failed — a MCP
 * connection is up even though the shared identity is not yet bound. Their
 * handlers perform only reads and need no signing identity; calls may also
 * schedule bounded background identity recovery. `h2a_inbox` is allowed
 * ONLY for `action:"read"` (checked at the call site). `h2a_conductor_launch_check`
 * is deliberately NOT here (its read path still has effects) and every unlisted
 * known tool is refused by default. Track read tools are always allowed.
 */
const IDENTITY_INDEPENDENT_TOOLS = new Set<string>([
  "h2a_identity_status",
  "h2a_read_payload",
  "h2a_discover_instances",
  "h2a_discover_sessions",
  "h2a_conflict_posture",
  "h2a_nhi_report",
  "h2a_nhi_inventory",
  "h2a_nhi_export",
  "h2a_blockage_list",
  "h2a_conductor",
  "h2a_loop_list",
  "h2a_loop_status",
  "h2a_focus_build",
  "h2a_focus_submit_build",
  "h2a_focus_build_result",
  "h2a_focus_check",
  "h2a_focus_template",
  // LH-03: remote-control status is a read; off and kill stay
  // identity-gated.
  "h2a_remote_status",
  // Row 14: request-only; validates its arguments and gates itself, so a lazy
  // bridge must never start identity activation for it.
  "h2a_remote_rc",
  // Unmanaged central handover: status and check are reads. execute guards
  // the caller identity and role inside the handler (identity_pending is
  // reported there as a retryable refusal).
  "h2a_central_status",
  "h2a_central_handover",
  "h2a_trust", "h2a_subcontractor_hooks", "h2a_subcontractor_seats", "h2a_subcontractor_launch", "h2a_subcontractor_audit"
]);

// These tools can answer without admitting a business operation. Focus job
// polling reconciles job state, and subcontractor queries append audit records.
const CENTRAL_LOCK_FREE_READS = new Set([
  "h2a_identity_status", "h2a_read_payload", "h2a_discover_instances",
  "h2a_discover_sessions", "h2a_conflict_posture", "h2a_nhi_report",
  "h2a_nhi_inventory", "h2a_nhi_export", "h2a_blockage_list", "h2a_conductor",
  "h2a_loop_list", "h2a_loop_status", "h2a_focus_check", "h2a_focus_template",
  "h2a_remote_status", "h2a_central_status", "h2a_doctor_no_tmp",
  "h2a_workspace_lanes", "h2a_drive_consent_status", "list_components", "get_schema"
]);

export function isCentralLockFreeRead(name: string, args?: Record<string, unknown>): boolean {
  return TRACK_READ_TOOL_NAMES.has(name) || CENTRAL_LOCK_FREE_READS.has(name) ||
    (name === "h2a_inbox" && args?.action === "read") ||
    (name === "h2a_central_handover" && args?.mode === "status") ||
    (name === "h2a_identity_quarantine" && (args?.apply === undefined || args.apply === false));
}

/**
 * Await a remote verb and turn a rejection into its reason.
 *
 * A rejection is swallowed nowhere and reported everywhere: the caller gets a
 * result it can read, and the reason is still in the message.
 */
async function revealRemoteVerb<T>(pending: Promise<T>): Promise<T | McpErrorResult> {
  try {
    return await pending;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** A bounded typed error emitted for a guarded tool while identity is pending. */
function identityPendingError(lastFailure?: unknown, attemptId?: string): McpTransportResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "identity_pending",
          code: "identity_pending",
          message: "identity is not ready",
          retryable: true,
          retryAfterMs: 250,
          ...(attemptId ? { attemptId } : {}),
          ...(lastFailure ? {lastFailure} : {})
        })
      }
    ],
    isError: true
  };
}

/**
 * A bounded typed error emitted for a guarded tool after identity failed. `retryable` is
 * true for a TRANSIENT cause (identity_timeout): a later tool call runs a fresh attempt, so
 * the caller should retry rather than reconnect. `retryAfterMs` hints when the next call can
 * kick a new attempt (the retry min-interval). A PERMANENT cause is retryable:false — the
 * caller must correct the cause and reconnect.
 */
function identityFailedError(
  cause: string,
  retryable: boolean,
  retryAfterMs?: number,
  failure?: Extract<McpIdentityStatus,{state:'identity_failed'}>
): McpTransportResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "identity_failed",
          code: "identity_failed",
          cause,
          message: (failure?.message ?? (retryable
            ? "identity initialization failed transiently; retry — a new attempt runs on a later tool call once the retry interval elapses"
            : "identity initialization failed"))
            + (retryable ? "" : cause === "identity_storage_failed"
              ? "; correct the store (operator: `h2a doctor --identity-quarantine`, owner terminal for --apply) — this connection re-evaluates once identity/commits/ changes; otherwise reconnect the h2a MCP server (/mcp -> reconnect)"
              : "; reconnect the h2a MCP server (/mcp -> reconnect) after correcting the cause"),
          retryable,
          ...(failure?.diagnostic ? {diagnostic:failure.diagnostic} : {}),
          ...(failure?.retryCondition ? {retryCondition:failure.retryCondition} : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
        })
      }
    ],
    isError: true
  };
}

/** Launch MCP headless Vibe with the attestation captured for this attachment. */
export function createMcpRunExecutor(
  root: string,
  delegationEnv: Readonly<NodeJS.ProcessEnv> = process.env,
  callerWorkspace?: string,
  centralLaunch?: { requesterPath?: string },
): H2aRunExecutor {
  return async request => {
    const spawnEnv = delegationEnv === process.env ? process.env : { ...process.env, ...delegationEnv };
    const resolution = centralLaunch && resolveCentralCliPath(request, spawnEnv, centralLaunch.requesterPath);
    if (resolution?.failure) return resolution.failure;
    const launchPath = resolution?.launchPath;
    // The journal may already hold child and brief admissions. Only a refusal
    // from this preflight proves that neither launcher could have started.
    // PORT-EDGE: inject (P8)
    const runtime = await loadH2aRuntime() as {
      OnboardingLaunchError?: H2aRuntimePort["OnboardingLaunchError"];
      checkProfileTrustPreflightSync?: (input: { profile: string; cwd: string; env?: Readonly<NodeJS.ProcessEnv>; actor?: { instance?: string }; callerWorkspace?: string; strictPolicy?: boolean }) => { coverage?: string; trustedWorkspacesAdded?: readonly string[] } | undefined;
      launchVibeHeadless?: (
        run: H2aRunRequest & { detached: boolean; delegationEnv: Readonly<NodeJS.ProcessEnv>; liveSessions: (lane: string) => readonly string[] },
        authorize: (lane: string, main: string) => void,
        onSpawn: (pid: number) => void,
      ) => Promise<unknown>;
    };
    if (typeof runtime.checkProfileTrustPreflightSync !== "function") throw new Error("h2a_run: runtime does not support the trust preflight");
    const resolvedCaller = request.callerWorkspace ?? callerWorkspace;
    const preflight = { profile: request.profile, cwd: request.workspace, env: delegationEnv,
      ...(request.delegation?.delegatorInstance ? { actor: { instance: request.delegation.delegatorInstance } } : {}),
      ...(request.profile === "agy" && resolvedCaller ? { callerWorkspace: resolvedCaller, strictPolicy: true } : {}) };
    let preflightResult: { coverage?: string; trustedWorkspacesAdded?: readonly string[] } | undefined;
    try {
      preflightResult = runtime.checkProfileTrustPreflightSync(preflight);
    } catch (error) {
      if (runtime.OnboardingLaunchError && error instanceof runtime.OnboardingLaunchError) {
        return (error as Error & { toRunFailure: (name: string) => unknown }).toRunFailure(request.name);
      }
      throw error;
    }
    const addedPaths = preflightResult?.trustedWorkspacesAdded ?? [];
    const needsCallerGrant = request.profile === "agy" && preflightResult?.coverage === "caller-workspace" && Boolean(resolvedCaller);
    const effectiveRequest = needsCallerGrant ? { ...request, callerWorkspace: resolvedCaller } : { ...request, callerWorkspace: undefined };
    const writeOverrideAudit = (status: "started" | "failed" | "error", outcomeCode?: string) => {
      if (addedPaths.length === 0) return;
      const now = new Date().toISOString();
      for (const p of addedPaths) {
        appendJsonlPrivate(h2aTrustAuditPath(delegationEnv), {
          id: `agy-session-override-${randomUUID()}`,
          timestamp: now,
          cli: "agy",
          action: "session-override",
          path: p,
          scope: "exact",
          actor: request.delegation?.delegatorInstance ?? "h2a_run",
          settingsWritten: false,
          channel: "mcp",
          reason: "caller-workspace-same-git-common-dir",
          outcome: status,
          ...(outcomeCode ? { outcomeCode } : {}),
        });
      }
    };
    let outcome: unknown;
    try {
      outcome = (request.profile !== "vibe" || !request.headless)
        ? await executeH2aRunWithAsyncSpawn(effectiveRequest, undefined, undefined, spawnEnv, launchPath)
        : await (async () => {
            const launchVibe = runtime.launchVibeHeadless;
            if (typeof launchVibe !== "function") throw new Error("h2a_run: runtime does not support headless Vibe");
            const previousPath = process.env.PATH;
            let dispatching = true;
            let pathChanged = false;
            const start = () => launchVibe({
              ...effectiveRequest, detached: true,
              delegationEnv: launchPath === undefined ? delegationEnv : { ...delegationEnv, PATH: launchPath },
              liveSessions: lane => liveWorkspaceSessions(root, lane)
            }, (lane, main) => {
              authorizeMcpVibeDelegation(root, lane, main, effectiveRequest.delegation);
              if (launchPath === undefined) return;
              // The runtime authorizes synchronously, then copies process.env
              // into the supervisor at spawn, before its first await.
              if (!dispatching) throw new Error("h2a_run: runtime cannot apply the headless Vibe launch PATH");
              process.env.PATH = launchPath;
              pathChanged = true;
            }, pid => {
              if (!effectiveRequest.launchAuthority) return;
              const startTime = observeProcess(pid).startTime;
              if (Number.isSafeInteger(startTime)) effectiveRequest.launchAuthority.onSpawn({ ...currentIdentity(), pid, startTime });
            });
            try { return start(); }
            finally {
              dispatching = false;
              if (pathChanged) {
                if (previousPath === undefined) delete process.env.PATH;
                else process.env.PATH = previousPath;
              }
            }
          })();
    } catch (error) {
      try { writeOverrideAudit("error"); } catch { /* preserve launch error */ }
      throw error;
    }
    const failedOutcome = outcome && typeof outcome === "object" && ("error" in outcome || (outcome as Record<string, unknown>).kind === "h2a.run.failure");
    const outcomeCode = failedOutcome && typeof (outcome as Record<string, unknown>).code === "string" ? (outcome as Record<string, unknown>).code as string : undefined;
    writeOverrideAudit(failedOutcome ? "failed" : "started", outcomeCode);
    if (addedPaths.length > 0 && outcome && typeof outcome === "object" && !failedOutcome) {
      return {
        ...(outcome as Record<string, unknown>),
        trustedWorkspacesAdded: addedPaths,
        agyTrust: { mode: "settings-override", settingsFileModified: false, addedPaths },
      };
    }
    return outcome;
  };
}

/**
 * Build an in-process MCP server backed by the local-files runtime.
 *
 * This is intentionally NOT a JSON-RPC / stdio transport. It exposes a
 * minimal `{ listTools, callTool }` surface so the same dispatch can be
 * unit-tested today and wrapped in a real MCP transport in a later slice.
 */
const writeProcessDiagnostic = (line: string) => createDiagnosticWriter(process.stderr)(line);

export function createMcpServer(options: CreateMcpServerOptions): McpServer {
  // T4 (P13): tools.ts/server.ts snapshot the Track surface at import.
  // If Track was registered only after those modules evaluated, the
  // snapshot froze empty and the import-time invariant was skipped —
  // refuse to serve a silently Track-less surface. Hosts that never
  // register Track (tool-only mode) keep the P10 import tolerance.
  if (isInjectionRegistered("registerTrackMcp")) {
    const served = new Set(H2A_CLI_MCP_TOOL_DESCRIPTORS.map((tool) => tool.name));
    for (const name of H2A_CLI_MCP_TOOL_NAMES) {
      if (!served.has(name)) {
        throw new Error(`h2a MCP tool descriptor missing for ${name}`);
      }
    }
    for (const descriptor of getTrackReadToolDescriptors()) {
      if (!served.has(descriptor.name)) {
        throw new Error(
          `h2a MCP tool descriptor missing for ${descriptor.name} (Track registered after the tools module evaluated; register Track before importing runtime/mcp/tools or server)`,
        );
      }
    }
  }
  const store =
    options.store ??
    createLocalStore({
      root: options.root,
      alwaysEmitConsentBudget: true,
      // #873: a reader sharing the agent terminal must not draw over its composer.
      consentTelemetry: options.consentTelemetry ?? (line => writeProcessDiagnostic(line + "\n")),
      ...(options.storeInitialize === false ? { initialize: false } : {})
    });
  const transport = options.participant ? "central" : options.transport;
  const centralAttachmentId = options.participant?.token?.attachmentId;
  const attachmentId = centralAttachmentId ?? crypto.randomUUID();
  // The runtime peer is optional. Only direct stdio can supply provider proof.
  // PORT-EDGE: inject (P8). D5 (P13): upstream loaded the peer
  // synchronously, so a session opened in the same tick already carries
  // provider proof. Read the synchronously registered module first
  // (`registerProviderEvidence`); a loader-only registration cannot
  // prove the opening tick, so it fills in late AND says so loudly.
  let directProvider: H2aProviderEvidenceModulePort["directProvider"] | undefined =
    transport === "stdio" ? tryGetProviderEvidenceSync()?.directProvider : undefined;
  if (transport === "stdio" && directProvider === undefined) {
    if (!isInjectionRegistered("registerProviderEvidenceLoader")) {
      writeProcessDiagnostic(
        "provider-evidence unavailable: registerProviderEvidenceLoader is not registered (PORT-EDGE: inject (P8))\n",
      );
    } else if (tryGetProviderEvidenceSync() === undefined) {
      writeProcessDiagnostic(
        "provider-evidence registered as an async loader only: same-tick provider proof is unavailable; register the loaded module via registerProviderEvidence (D5)\n",
      );
      void loadProviderEvidence()
        .then((mod) => { directProvider = mod.directProvider; })
        .catch((error: unknown) => {
          // T1 (P13): no load failure stays silent. With the synchronous
          // registration a failing peer stops the host at boot (upstream
          // taxonomy); this degraded path can only report — loudly.
          const code = (error as NodeJS.ErrnoException)?.code ?? "";
          const message = error instanceof Error ? error.message : String(error);
          if (error instanceof InjectionNotRegisteredError || ["ERR_MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED"].includes(code)) {
            writeProcessDiagnostic(`provider-evidence unavailable: ${message}\n`);
          } else {
            writeProcessDiagnostic(`provider-evidence load failed: ${message}\n`);
          }
        });
    }
  }
  const observe = () => directProvider?.(store.paths.root, attachmentId);
  const sessions = new SessionRegistry(options.root, {
    provider: request => {
      const e = observe(), status = e && identityStatus();
      const attemptId = status && "attemptId" in status ? status.attemptId : undefined;
      const proven = e && (request.pid ?? process.pid) === process.pid &&
        e.cwd === request.workspace?.path && request.instance.startsWith(e.host + ":") && (!request.host || request.host === e.host);
      // Session rows are canonical JSON in checkpoints: never nest an undefined attemptId.
      return { providerTransport: transport,
        providerEvidence: proven ? (attemptId === undefined ? e : { ...e, attemptId }) : undefined,
        ...(centralAttachmentId !== undefined ? { attachmentId: centralAttachmentId } : {}) };
    },
    autoHeartbeat: false,
    ...(options.sessions ?? {})
  });
  const notifications = new NotificationDispatcher(
    sessions,
    store,
    options.root,
    options.notifications?.sink,
    options.notifications?.intervalMs ??
      H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS,
    options.notifications?.onError, identityStatus
  );

  // L1: per-root recovery store + per-server paginating discovery pager. The
  // pager carries a random per-instance HMAC secret + epoch, so a cursor from a
  // restarted server fails `cursor_stale` (never a silent first page).
  const frameBudget = options.frameBudget ?? resolveFrameBudget();
  const payloadStore = createPayloadStore(options.root);
  const focusBuildManager =
    options.focusBuildManager ??
    createFocusBuildManager({
      stateRoot: options.root,
      ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {}),
      ...(options.focusBuildOptions ?? {})
    });
  const discoveryPager: DiscoveryPager = createDiscoveryPager(store, {
    budget: frameBudget,
    payloadStore,
    nonBlockingRecovery: Boolean(options.participant)
  });

  // A1: what this server serves BEYOND the h2a catalogue — the ui:// render tools.
  const renderToolNames = new Set((options.uiRender?.tools.listTools() ?? []).map(tool => tool.name));
  /** L2: report the live identity readiness state (memory-only, no disk read). */
  function identityStatus(): McpIdentityStatus {
    return options.identity ? options.identity.status() : { state: "identity_disabled" };
  }

  function needsActivation(name: string, args: Record<string, unknown> | undefined): boolean {
    if (TRACK_READ_TOOL_NAMES.has(name) || IDENTITY_INDEPENDENT_TOOLS.has(name)) return false;
    if (name === "h2a_inbox" && args?.action === "read") return false;
    return KNOWN_TOOL_NAMES.has(name) || renderToolNames.has(name);
  }

  function activateLazily(): Promise<unknown> | undefined {
    if (!options.lazyAutoOpen || !options.identity) return undefined;
    const status = options.identity.status();
    return status.state === "identity_pending" || (status.state === "identity_disabled" && !("reason" in status && status.reason === "identity_worker_off"))
      ? options.identity.ensureReady() : undefined;
  }

  /**
   * The identity `h2a_session_open` must bind a presence to: the workspace root
   * this server was started for, plus the instance the attachment resolved.
   * Read live from the identity controller so a session repaired after the
   * deferred identity lands still binds to it.
   *
   * A server started with NO workspace boundary (tool-only mode) publishes an
   * unattributed presence, exactly as before: the binding is an identity, and
   * without one there is nothing to bind to.
   */
  function sessionOpenBinding(): { workspaceRoot?: string; instance?: string } {
    const status = identityStatus();
    const instance = status.state === "identity_ready" ? status.instance : undefined;
    return {
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: resolve(options.workspaceRoot) } : {}),
      ...(instance !== undefined ? { instance } : {})
    };
  }

  /**
   * L2 guard: while identity is pending/failed, refuse a KNOWN tool that is not
   * identity-independent (and refuse `h2a_inbox` unless it is a read) with a
   * bounded typed error. Returns undefined to let the call proceed. An UNKNOWN
   * name is left to fall through to the switch's "unknown tool" error.
   */
  function guardIdentity(
    name: string,
    args: Record<string, unknown> | undefined
  ): McpTransportResult | undefined {
    // The quarantine adapter checks its own grant against the live signer;
    // its dry-run does not schedule identity recovery or acquire a fence.
    if (name === "h2a_identity_quarantine" || !options.identity) return undefined;
    const st = options.identity.status();
    if (st.state === "identity_ready" || st.state === "identity_disabled") return undefined;
    if (!KNOWN_TOOL_NAMES.has(name)) return undefined; // unknown → switch handles it
    if (TRACK_READ_TOOL_NAMES.has(name)) return undefined;
    if (IDENTITY_INDEPENDENT_TOOLS.has(name)) return undefined;
    if (name === "h2a_inbox" && (args?.action === "read")) return undefined;
    if (st.state === "identity_pending") return identityPendingError(st.lastFailure, st.attemptId);
    // identity_failed. A TRANSIENT failure (identity_timeout — a dead/contended/expired
    // lock) becomes self-healing: THIS tool call triggers a bounded on-demand re-attempt.
    // If a fresh attempt kicked, report pending (retryable). Otherwise we are within the
    // retry min-interval, so return the memoized transient failure (still retryable, with a
    // hint). A PERMANENT failure stays terminal (retryable:false) and never re-attempts.
    if (st.retryable) {
      if (options.identity.retry()) {
        const fresh = options.identity.status();
        return identityPendingError(st, fresh.state === "identity_pending" ? fresh.attemptId : undefined);
      }
      return identityFailedError(st.cause, true, st.retryCondition==='blocker-change' ? undefined : st.retryAfterMs ?? MCP_IDENTITY_RETRY_MIN_MS,st);
    }
    // A permanent storage failure re-evaluates once after identity/commits/
    // changed (operator quarantine); the controller keeps every other one terminal.
    if (options.identity.retry()) {
      const fresh = options.identity.status();
      return identityPendingError(st, fresh.state === "identity_pending" ? fresh.attemptId : undefined);
    }
    return identityFailedError(st.cause, false,undefined,st);
  }

  const provider: import("../governance/claims.js").ProviderProof = session => {
    const caller = quarantineCaller(), current = observe();
    if (caller?.generation && caller.sessionId === session.sessionId && caller.signer.instance === session.instance &&
        session.pid === process.pid && current?.sessionClass === "human" && current.cwd === session.workspace?.path &&
        session.instance.startsWith(current.host + ":") && JSON.stringify({ ...current, attemptId: caller.generation }) === JSON.stringify(session.providerEvidence))
      return { ...current, attemptId: caller.generation };
  };
  function quarantineCaller(): QuarantineCaller | undefined {
    const status = identityStatus();
    if (status.state !== "identity_ready" || !status.signingAvailable) return undefined;
    const signer = options.getSendContext ? options.getSendContext() : options.sendContext;
    if (!signer || signer.instance !== status.instance || !sessions.list().some(session =>
      session.sessionId === status.sessionId && session.instance === status.instance && session.state === "live")) return undefined;
    return { signer, sessionId: status.sessionId, generation: status.attemptId };
  }

  function conductorQueryArgs(args: Record<string, unknown> | undefined) {
    if (typeof args?.workspaceId !== "string" || args.workspacePath !== undefined) return args;
    const caller = quarantineCaller();
    if (!caller) return args;
    const session = sessions.list().find(s => s.sessionId === caller.sessionId && s.instance === caller.signer.instance);
    if (!session?.workspace?.path || session.mirroredAt !== undefined || isSessionExpired(session) ||
        canonicalAddress(session.workspace.id) !== canonicalAddress(args.workspaceId)) return args;
    const workspacePath = conductorRootForPath(session.workspace.id, session.workspace.path);
    return workspacePath ? { ...args, workspacePath } : args;
  }

  function callIdentityQuarantine(args: Record<string, unknown> = {}): McpToolResult | McpErrorResult {
    const { apply, slots } = args;
    if (Object.keys(args).some(key => key !== "apply" && key !== "slots") ||
        (apply !== undefined && typeof apply !== "boolean") ||
        (slots !== undefined && (!Array.isArray(slots) || slots.length === 0 || slots.length > 256 ||
          new Set(slots).size !== slots.length || slots.some(name => typeof name !== "string" ||
            !/^[0-9a-f]{32}\.(genesis|[0-9a-f]{64})\.json$/.test(name))))) {
      return { error: "Expected an optional boolean apply and a list of unique identity slot names." };
    }
    const names = slots as string[] | undefined;
    try {
      if (!apply) {
        const inspection = inspectIdentitySlots(store.paths.root);
        return { ok: true, mode: "dry-run", findings: inspection.findings.map(f => ({
          name: f.name, verdict: f.verdict, sha256: f.file.sha256,
          eligible: (names === undefined || names.includes(f.name)) && operatorCanQuarantine(f, names?.includes(f.name) === true)
        })) };
      }
      const { auditFile, quarantineDir, moved, retained } = quarantineWithGrant(store, quarantineCaller, names);
      return { ok: true, mode: "apply", auditFile, quarantineDir, moved, retained, reconnect: RECONNECT_HINT };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  const workspaceRoot = options.workspaceRoot ?? process.cwd();
  const executor = options.runExecutor ?? createMcpRunExecutor(store.paths.root, options.focusEnv, workspaceRoot);
  const authorizeRun = (request: H2aRunRequest): Promise<void> => {
    // A pure presence verdict; the launch re-proves it before spawning. Async:
    // the lane derivation lives in the lazily-loaded runtime peer (dynamic
    // import, never a static edge from the core CLI).
    return preflightMcpRunAuthorization(options.root, request);
  };
  const launch = createH2aRunLauncher(options.participant
    ? request => (typeof options.participant!.executeLaunchAsync === "function"
        ? options.participant!.executeLaunchAsync(request, executor)
        : options.participant!.executeLaunch(request, executor))
    : executor, 49_000, (request, result) =>
    options.participant
      ? (typeof options.participant.completeLaunchAsync === "function"
          ? options.participant.completeLaunchAsync(request, result, (eventId: string) => recordMcpRunDelegationAsync(store.paths.root, result, request.delegation, eventId, undefined, request.signal))
          : options.participant.completeLaunch(request, result, (eventId: string) => recordMcpRunDelegation(store.paths.root, result, request.delegation, eventId)))
      : recordMcpRunDelegation(store.paths.root, result, request.delegation),
    options.onCompletionError);

  const subcontractorOptions: SubcontractorOptions = {
    ...options.subcontractor, store, channel: "mcp", workspaceRoot, launch,
    trustDeps: { env: options.focusEnv, ...options.subcontractor?.trustDeps },
    caller: () => {
      const identity = identityStatus();
      const signer = options.getSendContext?.() ?? options.sendContext;
      if (!signer || (options.identity && (identity.state !== "identity_ready" || !identity.signingAvailable ||
          identity.instance !== signer.instance))) return undefined;
      const delegation = options.delegationContext?.();
      return { signer, ...(identity.state === "identity_ready" ? { sessionId: identity.sessionId } : {}),
        ...(delegation ? { delegation } : {}) };
    },
  };

  const CENTRAL_SYNC_MUTATING_TOOLS = new Set<string>([
    "h2a_register_instance",
    "h2a_nhi_offboard",
    "h2a_open_negotiation",
    "h2a_append_journal",
    "h2a_offer",
    "h2a_counteroffer",
    "h2a_sign",
    "h2a_stabilize",
    "h2a_attest_comprehension",
    "h2a_declare_conflit_interet",
    "h2a_escalate",
    "h2a_drive_consent_request",
    "h2a_drive_consent_respond",
    "h2a_drive_consent_cosign",
    "h2a_drive_consent_revoke",
    "h2a_blockage_raise",
    "h2a_blockage_resolve"
  ]);

  function callToolUnfenced(
    name: string,
    args: Record<string, unknown> | undefined,
    context?: McpCallContext
  ): ReturnType<McpServer["callTool"]> {
    if (needsActivation(name, args)) {
      const activation = activateLazily();
      if (activation) return activation.then(() => {
        const state = options.identity!.status().state;
        return state === "identity_ready" || state === "identity_failed" ? callToolUnfenced(name, args, context) : guardIdentity(name, args) ?? identityPendingError();
      });
    }
    // Status/discovery are often the only calls an unbound client makes.
    // They must drive the same bounded recovery as signed calls. The
    // controller keeps pending/permanent failures and the retry gates inert.
    if (name === "h2a_identity_status") {
      // A fresh identity-fence attempt is visible in this response, including
      // its attemptId. Retain the registry timeout's first-failure response
      // when an interval-only retry starts (existing deadline discovery).
      const before = identityStatus();
      const kicked = options.identity?.retry() ?? false;
      const status = kicked && before.state === "identity_failed"
        && (before.diagnostic?.lock === "identity/.lock" || before.cause === "identity_storage_failed")
        ? identityStatus() : before;
      const notices = options.operatorNotices?.() ?? [];
      return { content: [{ type: "text", text: JSON.stringify({ ...status, root: store.paths.root, inbox: notifications.inbox(status),
        workspaceRoot: resolve(options.workspaceRoot ?? process.cwd()), ...(notices.length ? { operator_notices: notices } : {}) }) }] };
    }
    if (IDENTITY_INDEPENDENT_TOOLS.has(name) || TRACK_READ_TOOL_NAMES.has(name) ||
        (name === "h2a_inbox" && args?.action === "read")) options.identity?.retry();
    if (isBrowserTool(name)) return { error: "browser_disabled: Browser tools require an authenticated central attachment." };
    const guard = guardIdentity(name, args);
    if (guard) return guard;
    // L3: the ui:// render tools compose behind the same dispatch; the
    // module returns undefined for names it does not own.
    const uiToolResult = options.uiRender?.tools.callTool(name, args, context);
    if (uiToolResult !== undefined) return uiToolResult;
    if (TRACK_READ_TOOL_NAMES.has(name)) {
      try {
        const result = callTrackReadTool(
          { cwd: options.workspaceRoot ?? process.cwd() },
          name as (typeof TRACK_READ_TOOL_DESCRIPTORS)[number]["name"],
          args ?? {}
        );
        return {
          content: [
            { type: "text", text: result.text },
            ...(result.hint !== undefined ? [{ type: "text" as const, text: result.hint }] : [])
          ]
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: error instanceof Error ? error.message : String(error)
            }
          ],
          isError: true
        };
      }
    }
    if ((CONSENT_TOOLS as readonly string[]).includes(name)) return handleDriveConsent(store, options.getSendContext ? options.getSendContext() : options.sendContext, name, args);
    const toolName = name as McpToolName;
    switch (toolName) {
      case "h2a_identity_quarantine":
        return callIdentityQuarantine(args);
      case "h2a_register_instance":
        return handleRegisterInstance(store, args as never);
      case "h2a_discover_instances":
        return handleDiscoverInstances(store, args as never, discoveryPager);
      case "h2a_read_payload":
        return handleReadPayload(payloadStore, args, frameBudget);
      case "h2a_inbox":
        return handleInbox(store, args as never);
      case "h2a_send":
        return handleSend(store, options.getSendContext?.() ?? options.sendContext, args as never, {
          backend: options.messageBackend, clusterMesh: options.getClusterMesh?.() ?? options.clusterMesh
        });
      case "h2a_append_journal":
        return handleAppendJournal(store, args as never);
      case "h2a_open_negotiation":
        return handleOpenNegotiation(store, args as never);
      case "h2a_offer":
        return handleOffer(store, args as never);
      case "h2a_counteroffer":
        return handleCounteroffer(store, args as never);
      case "h2a_sign":
        return handleSign(store, args as never);
      case "h2a_stabilize":
        return handleStabilize(store, args as never);
      case "h2a_attest_comprehension":
        return handleAttestComprehension(store, args as never);
      case "h2a_declare_conflit_interet":
        return handleDeclareConflitInteret(store, args as never);
      case "h2a_conflict_posture":
        return handleConflictPosture(store, args as never);
      case "h2a_escalate":
        return handleEscalate(store, args as never);
      case "h2a_session_open":
        return { ...handleSessionOpen(sessions, args as never, sessionOpenBinding()), ...((options.operatorNotices?.().length ?? 0) ? { operator_notices: options.operatorNotices!() } : {}) };
      case "h2a_session_close":
        return handleSessionClose(sessions, args as never);
      case "h2a_discover_sessions":
        return { ...handleDiscoverSessions(sessions, args as never, store.listInstances()),
          inbox: notifications.inbox(identityStatus()) };
      case "h2a_nhi_report":
        return handleNhiReport(store, args as never);
      case "h2a_nhi_inventory":
        return handleNhiInventory(store, args as never);
      case "h2a_nhi_attest":
        return handleNhiAttest(store, args as never);
      case "h2a_nhi_offboard":
        return handleNhiOffboard(store, args as never);
      case "h2a_nhi_export":
        return handleNhiExport(store, args as never);
      case "h2a_blockage_raise":
        return handleBlockageRaise(store, args as never);
      case "h2a_blockage_list":
        return handleBlockageList(store, args as never);
      case "h2a_blockage_resolve":
        return handleBlockageResolve(store, args as never);
      case "h2a_agent_switch":
        return import("../agent-switch.js").then(({ switchAgent }) => switchAgent(args ?? {}, store.paths.root,
          { run: args => callToolUnfenced("h2a_run", args, context), signal: context?.signal,
            ...options.agentSwitch, store, provider, transport }, options.focusEnv, quarantineCaller));
      case "h2a_conductor":
        return handleConductor(store.paths.root, conductorQueryArgs(args) as never);
      case "h2a_conductor_claim":
        return handleConductorClaim(store.paths.root, args as never, {
          identity: identityStatus(), provider, transport,
          ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {}),
        });
      case "h2a_conductor_release":
        return handleConductorRelease(store.paths.root, args as never);
      case "h2a_conductor_grant":
        return handleConductorGrant(store.paths.root, args as never, {
          grantor: options.getSendContext?.() ?? options.sendContext,
          ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {})
        });
      case "h2a_conductor_revoke":
        return handleConductorRevoke(store.paths.root, args as never, {
          grantor: options.getSendContext?.() ?? options.sendContext,
          ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {})
        });
      case "h2a_conductor_launch_check":
        return handleConductorLaunchCheck(store.paths.root, args as never);
      case "h2a_conductor_launch":
        return handleConductorLaunch(store, args as never);
      case "h2a_loop_create":
        return handleLoopCreate(store.paths.root, args as never);
      case "h2a_loop_join":
        return handleLoopJoin(store.paths.root, args as never);
      case "h2a_loop_report":
        return handleLoopReport(store.paths.root, args as never);
      case "h2a_loop_done":
        return handleLoopDone(store.paths.root, args as never);
      case "h2a_loop_stop":
        return handleLoopStop(store.paths.root, args as never);
      case "h2a_loop_list":
        return handleLoopList(store.paths.root);
      case "h2a_loop_status":
        return handleLoopStatus(store.paths.root, args as never);
      case "h2a_remote_status":
        return handleRemoteStatus(store.paths.root);
      case "h2a_remote_off":
        return handleRemoteOff(store.paths.root, args as never);
      case "h2a_remote_kill":
        return handleRemoteKill(store.paths.root);
      case "h2a_remote_rc":
        return handleRemoteRc(store.paths.root, args);
      case "h2a_central_status":
        return import("../unmanaged-handover.js").then(({ centralStatusReport }) => centralStatusReport({}))
          .then(result => result, (error: unknown) => ({ error: `h2a_central_status: ${error instanceof Error ? error.message : String(error)}` }));
      case "h2a_central_handover":
        // R5: the role is read from the EFFECTIVE registry view (registration
        // roles ∪ provisioned org-membership grants, DEC-109/110) of the
        // identity this attachment resolved; never from tool arguments.
        return Promise.all([import("../unmanaged-handover.js"), import("../../org.js")]).then(([{ centralHandoverTool }, { effectiveOrgInstances }]) => centralHandoverTool(args, {
          identity: identityStatus() as { state: string; instance?: string },
          rolesOf: instance => effectiveOrgInstances(store.listInstances(), store.listOrgMembership()).find(entry => entry.instance === instance)?.roles
        })).then(result => result, (error: unknown) => ({ error: `h2a_central_handover: ${error instanceof Error ? error.message : String(error)}` }));
      case "h2a_trust":
      case "h2a_subcontractor_hooks":
      case "h2a_subcontractor_seats":
      case "h2a_subcontractor_launch":
      case "h2a_subcontractor_audit": {
        const input = args ?? {};
        const inputAction = typeof input.action === "string" ? input.action : "";
        // Fail closed on an unknown verb (#957 B2): `tools/call` args are never schema-validated here.
        const action = toolName === "h2a_trust" ? (inputAction === "" || inputAction === "grant" ? "trust" : `trust.${inputAction}`) : toolName === "h2a_subcontractor_hooks" ? `hooks.${inputAction}` :
          toolName === "h2a_subcontractor_seats" ? `seat.${inputAction}` : toolName === "h2a_subcontractor_launch" ? "launch" :
          input.workstation === true ? "audit.workstation" : "audit";
        return import("../subcontractors/service.js").then(({ runSubcontractorOperation }) =>
          runSubcontractorOperation(subcontractorOptions,
            { ...input, ...(toolName === "h2a_subcontractor_hooks" ? { profile: "codex" } : {}), action }));
      }
      case "h2a_doctor_no_tmp":
        return inspectTempUsage(options.workspaceRoot ?? process.cwd());
      // PORT-EDGE: inject (P8)
      case "h2a_workspace_lanes": return loadH2aRuntime().then(runtime => {
        if (typeof runtime.queryLanes !== "function") {
          throw new InjectionNotRegisteredError("registerH2aRuntimeLoader", "queryLanes");
        }
        return runtime.queryLanes(workspaceRoot);
      });
      case "h2a_run":
        // A status read is the name alone; the constant `background: true` adds no launch intent.
        if (typeof args?.name === "string" && Object.keys(args).every(key => key === "name" || (key === "background" && args.background === true))) {
          const previous = launch.request(args.name);
          if (!previous) return { error: "h2a_run: no launch with that name in this server", code: "launch_not_found", retrySafe: false };
          return revealRemoteVerb(authorizeRun({ ...previous, delegation: options.delegationContext?.() }).then(() => launch(previous)));
        }
        return handleH2aRun(args, workspaceRoot, async baseRequest => {
          // The client that asked may be gone: its signal fences the bookkeeping
          // locks of this launch (never an MCP argument, always the transport).
          const request = context?.signal ? { ...baseRequest, signal: context.signal } : baseRequest;
          // Authorization answers BEFORE any name bookkeeping: a refusing
          // delegation must never surface as a launch-name collision. The
          // executor is async-capable (handleH2aRun maps a rejection to the
          // refusal error, same shape as a synchronous throw), so awaiting the
          // verdict here keeps the refusal first without changing the outcome.
          await authorizeRun(request);
          if (request.profile !== "codex" || !hasSubcontractorJournal(store)) return launch(request);
          return import("../subcontractors/service.js").then(({ runSubcontractorOperation }) =>
            runSubcontractorOperation(subcontractorOptions,
              { ...request, action: "launch", reason: "h2a_run", workspace: args?.workspace }, request));
        }, options.delegationContext?.(), context?.signal);
      case "h2a_focus_build":
        return handleH2aFocusBuild(
          args,
          options.workspaceRoot ?? process.cwd(),
          focusBuildManager,
          options.focusVersionStatus
        );
      case "h2a_focus_submit_build":
        return handleH2aFocusSubmitBuild(
          args,
          options.workspaceRoot ?? process.cwd(),
          focusBuildManager,
          options.focusEnv,
          options.focusVersionStatus
        );
      case "h2a_focus_build_result":
        return handleH2aFocusBuildResult(args, focusBuildManager, options.focusVersionStatus);
      case "h2a_focus_check":
        return handleH2aFocusCheck(
          args,
          options.workspaceRoot ?? process.cwd(),
          options.focusVersionStatus
        );
      case "h2a_focus_template":
        return handleH2aFocusTemplate(args);
      default:
        return { error: `unknown tool: ${name}` };
    }
  }

  function isCentralSyncMutator(name: string, args: Record<string, unknown> | undefined): boolean {
    if (CENTRAL_SYNC_MUTATING_TOOLS.has(name)) return true;
    if (name === "h2a_conductor_launch") {
      return Boolean(args?.confirm);
    }
    if (name === "h2a_inbox") {
      return args?.action === "put" || args?.action === "pop";
    }
    if (name === "h2a_send") {
      const effectiveBackend = args?.backend ?? options.messageBackend;
      return effectiveBackend !== "cluster-mesh";
    }
    return false;
  }

  function callTool(name: string, args: Record<string, unknown> | undefined, context?: McpCallContext): ReturnType<McpServer['callTool']> {
    // RULING H2A-RA §2.3/§6: the three remote tools reach the LIVE runner over
    // its control socket, so they are async AWAITED whatever the participant is.
    // Dispatched here rather than inside `invoke` so both branches -- participant
    // and none -- go through the same handler.
    //
    // Each one is wrapped so the transport ALWAYS receives a result: these are
    // the verbs an operator runs when something has gone wrong, and a rejected
    // promise would answer `status` with the transport's own error instead of
    // the state of the workstation.
    if (name === "h2a_remote_kill") return revealRemoteVerb(handleRemoteKillAsync(store.paths.root));
    if (name === "h2a_remote_status") return handleRemoteStatusAsync(store.paths.root, context?.waitFor);
    if (name === "h2a_remote_rc") return handleRemoteRc(store.paths.root, args);
    if (name === "h2a_remote_off") {
      return revealRemoteVerb(handleRemoteOffAsync(store.paths.root, args as never));
    }
    if (!options.participant || name === 'h2a_identity_status') return callToolUnfenced(name, args, context);
    if (isCentralLockFreeRead(name, args) && typeof options.participant.read === "function") {
      return options.participant.read(() => {
        if (name !== "h2a_conductor") return callToolUnfenced(name, args, context);
        // `h2a_conductor` is IDENTITY_INDEPENDENT_TOOLS, so needsActivation() is always
        // false and guardIdentity() always passes: only the fenced path's retry() is owed.
        options.identity?.retry();
        return guardIdentity(name, args) ?? handleConductorAsync(store.paths.root, conductorQueryArgs(args) as never);
      });
    }
    if (needsActivation(name, args)) {
      const activation = activateLazily();
      if (activation) return activation.then(() => {
        const state = options.identity!.status().state;
        return state === "identity_ready" || state === "identity_failed" ? callTool(name, args, context) : guardIdentity(name, args) ?? identityPendingError();
      });
    }
    const preserveResult = name === "h2a_run" || name === "h2a_agent_switch";
    const invoke = typeof options.participant.callAsync === "function"
      ? (fn: () => Promise<McpToolResult | McpErrorResult | McpTransportResult>) => options.participant!.callAsync(fn, undefined, preserveResult)
      : (fn: () => Promise<McpToolResult | McpErrorResult | McpTransportResult>) => options.participant!.call(fn, preserveResult);
    return invoke(async () => {
      if (IDENTITY_INDEPENDENT_TOOLS.has(name) || TRACK_READ_TOOL_NAMES.has(name) ||
          (name === "h2a_inbox" && args?.action === "read")) options.identity?.retry();
      const guard = guardIdentity(name, args);
      if (guard) return guard;
      if (name === "h2a_session_open") {
        return withoutLockOwnership(async () => {
          const opened = await handleSessionOpenAsync(sessions, args as never, sessionOpenBinding());
          return {
            ...opened,
            ...((options.operatorNotices?.().length ?? 0) ? { operator_notices: options.operatorNotices!() } : {})
          };
        });
      }
      if (name === "h2a_session_close") {
        return withoutLockOwnership(() => handleSessionCloseAsync(sessions, args as never));
      }
      if (name === "h2a_conductor") return handleConductorAsync(store.paths.root, conductorQueryArgs(args) as never);
      if (name === "h2a_conductor_claim") return handleConductorClaimAsync(store.paths.root, args as never,
        { identity: identityStatus(), env: options.focusEnv, provider, transport });
      if (name === "h2a_conductor_release") return handleConductorReleaseAsync(store.paths.root, args as never);
      if (name === "h2a_conductor_grant") return handleConductorGrantAsync(store.paths.root, args as never, {
        grantor: options.getSendContext?.() ?? options.sendContext,
        ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {})
      });
      if (name === "h2a_conductor_revoke") return handleConductorRevokeAsync(store.paths.root, args as never, {
        grantor: options.getSendContext?.() ?? options.sendContext,
        ...(options.focusEnv !== undefined ? { env: options.focusEnv } : {})
      });
      if (name === "h2a_conductor_launch_check") {
        return handleConductorLaunchCheckAsync(store.paths.root, args as never);
      }
      if (name === "h2a_conductor_launch") {
        const prefetched = await prefetchConductorTrackActivityAsync(args as never);
        const invokeLaunch = () => handleConductorLaunch(store, args as never, prefetched);
        if (store.acquireMutationLocksForToolAsync && isCentralSyncMutator(name, args)) {
          const signerInstance = (options.getSendContext?.() ?? options.sendContext)?.instance;
          return store.acquireMutationLocksForToolAsync(
            name,
            args,
            () => invokeLaunch() as McpToolResult | McpErrorResult | McpTransportResult,
            { ...(signerInstance ? { signerInstance } : {}), signal: context?.signal }
          );
        }
        return invokeLaunch();
      }
      if (store.acquireMutationLocksForToolAsync && isCentralSyncMutator(name, args)) {
        const signerInstance = (options.getSendContext?.() ?? options.sendContext)?.instance;
        return store.acquireMutationLocksForToolAsync(
          name,
          args,
          () => callToolUnfenced(name, args, context) as McpToolResult | McpErrorResult | McpTransportResult,
          { ...(signerInstance ? { signerInstance } : {}), signal: context?.signal }
        );
      }
      return callToolUnfenced(name, args, context);
    });
  }

  return {
    listTools: () =>
      options.uiRender
        ? [...H2A_CLI_MCP_TOOL_DESCRIPTORS, ...options.uiRender.tools.listTools()]
        : H2A_CLI_MCP_TOOL_DESCRIPTORS.slice(),
    needsActivation,
    callTool,
    listResources: (context?: McpCallContext) =>
      options.uiRender?.resources.listResources(context) ?? { resources: [] },
    readResource: (uri: string, context?: McpCallContext): McpReadResourceResult => {
      const uiRender = options.uiRender;
      if (!uiRender) throw new UnknownResourceError(uri);
      return uiRender.resources.readResource(uri, context);
    },
    sessions,
    notifications,
    payloadStore,
    frameBudget,
    focusBuildManager,
    ...(options.uiRender ? { uiRender: options.uiRender } : {})
  };
}

/**
 * L1 `h2a_read_payload`: chunked, read-only recovery of an oversize output's
 * INTACT bytes (base64), so "recover" never points at another too-big response.
 * Tenant-confined by the per-root store; needs no signing identity. It never
 * re-runs an effectful tool — it returns already-produced bytes.
 */
function handleReadPayload(
  payloadStore: PayloadStore,
  args: Record<string, unknown> | undefined,
  budget: FrameBudget
): McpTransportResult {
  const toolError = (code: string, message: string): McpTransportResult => ({
    content: [{ type: "text", text: JSON.stringify({ code, message }) }],
    isError: true
  });
  const ref = args?.ref;
  if (typeof ref !== "string" || ref.length === 0) {
    return toolError("payload_not_found", "ref is required");
  }
  const rawOffset = args?.offset;
  if (rawOffset !== undefined && (typeof rawOffset !== "number" || !Number.isInteger(rawOffset) || rawOffset < 0)) {
    return toolError("invalid_offset", "offset must be a non-negative integer");
  }
  const rawMax = args?.maxBytes;
  if (
    rawMax !== undefined &&
    (typeof rawMax !== "number" || !Number.isInteger(rawMax) || rawMax < 1 || rawMax > PAYLOAD_MAX_READ_BYTES)
  ) {
    return toolError("invalid_offset", "maxBytes must be an integer between 1 and 65536");
  }
  const offset = typeof rawOffset === "number" ? rawOffset : 0;
  const requested = typeof rawMax === "number" ? rawMax : PAYLOAD_MAX_READ_BYTES;
  // maxBytes is a MAXIMUM: reduce the chunk further so the FINAL serialized frame
  // (base64 ≈ 4/3 expansion + the JSON envelope, double-encoded into content
  // text) stays within the budget — a recovery read must never itself overflow.
  const budgetChunk = Math.max(1, Math.floor((budget.maxBytes - 4096) * 3 / 4));
  const maxBytes = Math.max(1, Math.min(requested, budgetChunk));
  const result = payloadStore.readPayload(ref, offset, maxBytes);
  if ("error" in result) {
    return toolError(result.error, `payload read failed: ${result.error}`);
  }
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}
