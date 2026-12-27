import { Participants } from "./handover/participants.js";
import { MutationLockUnavailableError, mutationLockAsync, readLockQueueSnapshot, updateWriterControlAsync, writerDirectory, withRequestLockBudget } from "./handover/mutation.js";
import { createCentralProgress, type CentralProgressSnapshot } from "./central-progress.js";
import { CentralCallDrain, HANDOVER_CALL_CANCELLED, type WaitFor } from "./central-call-drain.js";
import { LockTimeoutError, lockTimeoutMessage } from "./local-files/locks.js";
import { captureLegacyClaimCutoff } from "./governance/operator-seat-grant.js";
import { startPresenceJanitor } from "./local-files/presence.js";
/**
 * Machine-local central MCP server. Election is independent of endpoint and
 * workspace within the current private UID runtime namespace.
 */
import { randomUUID } from "node:crypto";
// PORT-EDGE: inject (P8b)
import { getH2aEntrypointPath, tryGetH2aPackageRoot } from "../inject-ports.js";
import {
  admitGeneration,
  prepareAuthority,
  currentIdentity,
  canonicalRootPath,
  readMarkerObservation,
  compareMarker,
  removeMarker,
  ownerLiveness,
  probeOwnerHealth,
  resolvePingPolicy,
  centralMcpPing as handoverCentralMcpPing
} from "./handover/admission.js";
import { readState, replaceState, publishState } from "./handover/state.js";
import { digest } from "./handover/wire.js";
import { CENTRAL_PROBE_PATH, ConnectionAuthentication } from "./handover/authentication.js";
import { createAuthenticatedServer } from "./handover/authenticated-http.js";
import { ColdAdministration } from "./handover/administration.js";
import { PassiveLiveSource } from "./handover/live-source.js";
import { AttachmentTransports } from "./handover/attachment-transports.js";
import { describeCatalogue } from "./handover/catalogue.js";
import { H2A_CLI_MCP_TOOL_DESCRIPTORS } from "./mcp/tools.js";
import { createIdentityWorkerGate } from "./mcp/identity-state.js";
import { appendFocusStaleWarningContent, type FocusVersionStatusProvider } from "./mcp/focus-renderer-identity.js";
import { reapOrphanIdentityWorkers } from "./handover/identity-worker-reap.js";
import { validate } from "./handover/formats.js";
import { recordGenerationEnd } from "./handover/generation-end.js";
import { EvidenceAcceptances, recordShimAcceptance } from "./handover/evidence.js";
import { shimEvidenceOptions } from "./handover/shim-evidence.js";
import { installationForEntry, physicalPrefixForEntry, starterPlan, resolveSelectedEntry } from "./handover/selection.js";
import { checkStartupReservation, markStartupReady } from "./handover/launch.js";
import { recordSuccessor, readySuccessor } from "./handover/successor.js";
import { verifyTarget, verifyPrecheckEvidence } from "./handover/precheck.js";
import { captureManagedEntry, checkManagedEntry } from "./handover/entry.js";
import { HandoverGate, handoverRefusal } from "./handover/unmanaged-gate.js";
import { DriftSensor } from "./handover/unmanaged-install.js";
import { acquirePreclaim } from "./handover/authority.js";
import { classifyDurableProcFrame } from "./handover/proc-identity.js";
import { centralConfigPath, centralSettings, isMemoryConfigured } from "./mcp-central-policy.js";
import { completeDaemonPath } from "./path-safety.js";
import { BrowserDriver, browserDisabled, readBrowserEndpoints } from "./browser/driver.js";
import { isBrowserTool } from "./browser/tools.js";
import {
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats
} from "node:fs";
import { once } from "node:events";
import { AsyncLocalStorage } from "node:async_hooks";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { dirname, isAbsolute, join, resolve, relative } from "node:path";
import { realpathSync, statSync } from "node:fs";

import { StreamableHTTPTransport } from "./mcp/transport/streamable-http.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  type ListResourcesResult,
  type ReadResourceResult
} from "@modelcontextprotocol/sdk/types.js";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { currentCliVersion } from "./upgrade/index.js";
import {
  createMcpServer,
  createMcpRunExecutor,
  isCentralLockFreeRead,
  isMcpTransportResult,
  type McpCallContext,
  type McpServer
} from "./mcp/server.js";
import {
  negotiateUiExtension,
  serverUiExtensionCapability
} from "./mcp/ui-render/negotiation.js";
import { UnknownResourceError, type UiExtensionCapability } from "./mcp/ui-render/types.js";
import { boundCallToolResultAsync } from "./mcp/frame-budget.js";
import { createLocalStore } from "./local-files/index.js";
import { openCentralAttachment, type CentralAttachmentHandle } from "./mcp-central-attachment.js";
import type { ComposeDaemonOptions } from "../registry/sentropic-daemon.js";
import { parseCentralAttachment } from "./mcp-central-context.js";
import { normalizeBridgeVersion } from "./mcp-version-alignment.js";
import type { H2aRunExecutor } from "./mcp/agent-launch.js";
import { createFocusBuildManager, type FocusBuildManagerOptions } from "./mcp/focus-jobs.js";
import { centralPausePath } from "./mcp-central-operator.js";

import { H2A_MCP_CENTRAL_ENDPOINT_ENV, centralMcpMarkerPath, expectedMode, isLoopbackHostname, markerDirectory, parseCentralMcpEndpoint, runtimeBase, uid, type CentralMcpMarker, type CentralMcpPathsOptions } from "./mcp-central-discovery.js";
export { H2A_MCP_CENTRAL_ENV, H2A_MCP_CENTRAL_ENDPOINT_ENV, centralMcpEnabled, centralMcpClientEndpoint, centralMcpMarkerPath, parseCentralMcpEndpoint, readCentralMcpMarker } from "./mcp-central-discovery.js";
export type { CentralMcpMarker, CentralMcpPathsOptions, CentralMcpClientEndpoint } from "./mcp-central-discovery.js";
export { bridgeCentralMcpStdio } from "./mcp-central-client.js";
export type { CentralMcpStdioBridgeOptions } from "./mcp-central-client.js";
const CENTRAL_PING_PATH = "/_h2a-central/ping";
const CENTRAL_LIVENESS_TIMEOUT_MS = 1_500;
const CENTRAL_CALL_LOCK_BUDGET_MS = 8_000;
const httpLockBudget = new AsyncLocalStorage<{ deadline: number; signal: AbortSignal }>();

export type CentralMcpPingResult = Readonly<{ kind: "generation"; generation: string }> | Readonly<{ kind: "dead" }> | Readonly<{ kind: "ambiguous" }>;
export async function centralMcpPing(
  endpoint: string,
  timeoutMs = CENTRAL_LIVENESS_TIMEOUT_MS
): Promise<CentralMcpPingResult> {
  const canonicalEndpoint = parseCentralMcpEndpoint(endpoint);
  return handoverCentralMcpPing(canonicalEndpoint, timeoutMs) as Promise<CentralMcpPingResult>;
}

function lockRefusalFields(error: unknown): Record<string, unknown> {
  const lock = error as { holder?: unknown; holderAgeMs?: unknown; source?: unknown } | undefined;
  return {
    ...(lock?.holder != null ? { holder: lock.holder } : {}),
    ...(lock?.holderAgeMs != null ? { holderAgeMs: lock.holderAgeMs } : {}),
    ...(lock?.source != null ? { source: lock.source } : {})
  };
}

function isLockUnavailableError(error: unknown): boolean {
  if (error instanceof MutationLockUnavailableError) return true;
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown };
  // A cross-realm or duplicate-module refusal is not `instanceof` this class:
  // recognise its code and its name too, the way the daemon registry rethrows it.
  return candidate.code === "mutation_lock_unavailable" || candidate.name === "MutationLockUnavailableError";
}

function isLockTimeoutError(error: unknown): boolean {
  if (error instanceof LockTimeoutError) return true;
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return candidate.code === "lock_timeout" || candidate.name === "LockTimeoutError";
}

function lockRefusalMessage(error: unknown): string {
  // `LockTimeoutError.message` embeds the absolute lock path: a returned refusal
  // names the lock by its logical id and leaves the path to local logs.
  const lock = error as { lockPath?: unknown } | undefined;
  if (isLockTimeoutError(error) && typeof lock?.lockPath === "string") return lockTimeoutMessage({ lockPath: lock.lockPath });
  return error instanceof Error ? error.message : String(error);
}

export function formatCentralToolResult(name: string, result: unknown): CallToolResult {
  if (isMcpTransportResult(result)) return result as CallToolResult;
  return appendFocusStaleWarningContent(result, {
    content: [{ type: "text", text: JSON.stringify(result) }],
    isError: Boolean(result && typeof result === "object" && "error" in result &&
      !(name === "h2a_run" && "state" in result && result.state === "unknown"))
  });
}

async function centralToolResult(
  server: McpServer,
  name: string,
  args: Record<string, unknown>,
  context: McpCallContext,
  lockFreeRead: boolean
): Promise<CallToolResult> {
  const result = await server.callTool(name, args, context);
  const shaped: CallToolResult = formatCentralToolResult(name, result);
  // Break up large tool-result serialization from boundCallToolResultAsync frame encoding.
  if (shaped.content.some((item) => item.type === "text" && typeof item.text === "string" && item.text.length > 65_536)) {
    await new Promise<void>(resolveYield => setTimeout(resolveYield, 0));
  }
  // L1 + L2: bound the final SDK frame using non-blocking persistOutputAsync
  // only when the result actually exceeds frameBudget (never wrapping callTool).
  return (await boundCallToolResultAsync(shaped as never, server.frameBudget, j =>
    withRequestLockBudget(undefined, () =>
      server.payloadStore.persistOutputAsync(Buffer.from(j, "utf8"), { nonBlocking: lockFreeRead }))
  )) as CallToolResult;
}

export function createCentralProtocolServer(
  mcp: McpServer,
  participant: import("./handover/participants.js").AttachmentParticipant,
  browser?: {
    view: NonNullable<CentralAttachmentHandle["browser"]>;
    authenticate(headers: Record<string, string | string[] | undefined> | undefined): boolean;
  },
  calls?: CentralCallDrain
): Server {
  const server = new Server(
    { name: "@sentropic/h2a", version: currentCliVersion() },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: {},
        extensions: { "io.modelcontextprotocol/ui": serverUiExtensionCapability }
      }
    }
  );
  // One SDK Server per transport → one SEP-1865 negotiation per HTTP session:
  // getClientCapabilities() reflects THIS session's initialize params.
  const negotiated = (): UiExtensionCapability =>
    negotiateUiExtension({ capabilities: server.getClientCapabilities() });
  // Stable identity for this transport; capability stays current after initialize.
  // The handled request's abort signal reaches the handlers through an
  // AsyncLocalStorage scoped to this call: one field on the connection would be
  // shared by the concurrent handlers of this server and the last request
  // would erase the signal a slower handler still needs.
  const requestContext = new AsyncLocalStorage<{ signal: AbortSignal; waitFor?: WaitFor }>();
  const connection: McpCallContext = {
    get uiCapability() { return negotiated(); },
    get signal() { return requestContext.getStore()?.signal; },
    get waitFor() { return requestContext.getStore()?.waitFor; }
  };
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcp.listTools() }));
  server.setRequestHandler(ListResourcesRequestSchema, async (): Promise<ListResourcesResult> => ({
    resources: mcp.listResources(connection).resources
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (request): Promise<ReadResourceResult> => {
    try {
      // Shape-compatible with the SDK's TextResourceContents modulo readonly
      // arrays (the handler-side descriptors are deeply readonly).
      return mcp.readResource(request.params.uri, connection) as ReadResourceResult;
    } catch (error) {
      // An unknown resource URI is a typed -32002 refusal (h2a spec §3.3).
      if (error instanceof UnknownResourceError) {
        throw new McpError(-32002, error.message);
      }
      throw error;
    }
  });
  server.setRequestHandler(
    CallToolRequestSchema,
    async (request, extra): Promise<CallToolResult> => {
      const { name, arguments: args } = request.params;
      const tracked = calls?.start(name, participant.token.attachmentId);
      try {
        const markActivity = () => {
          for (const session of mcp.sessions.list()) mcp.sessions.markActivity(session.sessionId);
        };
        if (isBrowserTool(name)) {
          tracked?.dispatch();
          if (!browser) return browserDisabled();
          const headers = extra.requestInfo?.headers;
          const authenticated = () => !extra.signal.aborted && browser.authenticate(headers);
          if (authenticated()) markActivity();
          // HTTP drain counts the call. Browser intents are persisted by the
          // driver, and leased Chromium state is disposed on generation loss.
          return browser.view.call(name, args ?? {}, authenticated);
        }
        const httpBudget = httpLockBudget.getStore();
        const signal = httpBudget ? (AbortSignal as unknown as { any(signals: AbortSignal[]): AbortSignal }).any([extra.signal, httpBudget.signal]) : extra.signal;
        const deadline = httpBudget?.deadline ?? performance.now() + CENTRAL_CALL_LOCK_BUDGET_MS;
        const lockFreeRead = isCentralLockFreeRead(name, args);
        const invoke = async () => {
          tracked?.dispatch();
          markActivity();
          // `connection` is the per-connection identity the UI render state is
          // keyed on (a WeakMap), so it must be that same object on every call:
          // a spread here would hand each request a fresh key and lose the last
          // rendered component. The request signal travels beside it instead,
          // scoped to this handler so concurrent calls never overwrite it.
          return await requestContext.run({ signal, waitFor: tracked?.waitFor }, () =>
            centralToolResult(mcp, name, args ?? {}, connection, lockFreeRead));
        };
        // The raw read dispatch checks attachment ownership without creating a
        // durable operation. HTTP still counts it for the central drain.
        if (lockFreeRead && typeof participant.read === "function") return await participant.read(invoke);
        const preserveResult = name === "h2a_run";
        return typeof participant.callAsync === "function"
          ? await participant.callAsync(invoke, { deadline, signal }, preserveResult)
          : await participant.call(invoke, preserveResult);
      } catch (error) {
        if ((error as Error)?.message === HANDOVER_CALL_CANCELLED) {
          return { content: [{ type: "text", text: JSON.stringify({ error: HANDOVER_CALL_CANCELLED, retrySafe: true }) }], isError: true };
        }
        if (isLockUnavailableError(error) || isLockTimeoutError(error)) {
          const lockCode = isLockTimeoutError(error) ? "lock_timeout" : "mutation_lock_unavailable";
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                error: lockCode,
                code: lockCode,
                message: lockRefusalMessage(error),
                retryable: true,
                ...lockRefusalFields(error)
              })
            }],
            isError: true
          };
        }
        throw error;
      } finally {
        tracked?.finish();
      }
    }
  );
  return server;
}

function loopbackHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

function sameHttpOrigin(origin: string | undefined, host: string): boolean {
  if (!origin) return true;
  try {
    const requestOrigin = new URL(`http://${host}`).origin;
    return new URL(origin).origin === requestOrigin;
  } catch {
    return false;
  }
}

export interface CentralSweepClock {
  now(): number;
  setInterval(fn: () => void | Promise<void>, ms: number): ReturnType<typeof setInterval>;
  clearInterval(handle: ReturnType<typeof setInterval>): void;
}

/** Drain observed by an unmanaged quiesce: durable ledger plus in-memory work. */
export interface CentralQuiesceDrain {
  revision: number; calls: number; launches: number; children: number; briefs: number; callbacks: number; effects: number;
  focusJobs: number; pendingFinishes: number; held: number; complete: boolean; reason?: string; blockers?: unknown[]; cancelling?: number;
}

interface CentralHandoverApi {
  quiesceDrain(cancelExpired?: boolean): Promise<CentralQuiesceDrain>; blockers(): unknown[];
  attachments(): number;
}

/** Hooks of the unmanaged quiesce-and-swap (owned by startCentralMcpServer). */
interface CentralHandoverHooks {
  gate: HandoverGate;
  handle(body: unknown, api: CentralHandoverApi): Promise<{ status: number; body: Record<string, unknown> }>;
  status(): Record<string, unknown>;
}

function createCentralApp(
  root: string,
  store: () => ReturnType<typeof createLocalStore> | undefined,
  endpoint: string,
  generation: string,
  administration: () => ColdAdministration | undefined,
  participants: () => Participants | undefined,
  options: { requestStop(): void; probeState(): { gate: string; authSlots: { used: number; limit: number } }; idleTimeoutMs: number; sessionLeaseMs: number; maxAttachments: number; precheck?: boolean; endpointPinned?: boolean; managedImage?: boolean; runExecutor?: H2aRunExecutor; registry?: Pick<ComposeDaemonOptions, "lock" | "memory">; env?: Readonly<Record<string, string | undefined>>; focusBuild?: Partial<FocusBuildManagerOptions>; browserDriver?: BrowserDriver; pendingHandshake?: () => boolean; clock?: CentralSweepClock; handover?: CentralHandoverHooks }
): { app: Hono; ready(tools?: ReturnType<McpServer["listTools"]>): void; inventory(): { revision: number; transports: unknown[] }; drain(): { revision: number; calls: number; children: number; briefs: number; callbacks: number; effects: number }; quiesceDrain(cancelExpired?: boolean): Promise<CentralQuiesceDrain>; blockers(): unknown[]; attachments(): number; inFlight(): number; progress(): CentralProgressSnapshot; beginClose(): void; close(): Promise<void> } {
  const clock: CentralSweepClock = options.clock ?? {
    now: () => Date.now(),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle)
  };
  const app = new Hono();
  // A1 (#826): passive progress counters. Observation only — the probe reads
  // this snapshot instead of taking a lock, so a wedged queue stays readable.
  const progress = createCentralProgress(() => readLockQueueSnapshot(writerDirectory(root)));
  const lag = monitorEventLoopDelay({ resolution: 20 });
  lag.enable();
  app.use(new URL(endpoint).pathname, bodyLimit({ maxSize: 4 * 1024 * 1024 }));
  type Attachment = { participant: import("./handover/participants.js").AttachmentParticipant; transport: StreamableHTTPTransport; handle: CentralAttachmentHandle; touched: number; browserTouched?: number; closing?: Promise<void>; logical?: any; disconnected?: boolean };
  const sessions = new Map<string, Attachment>();
  const transports = new AttachmentTransports({ generation, capacity: options.maxAttachments });
  let descriptor = describeCatalogue(JSON.parse(JSON.stringify(H2A_CLI_MCP_TOOL_DESCRIPTORS)));
  const evidenceAcceptances = new EvidenceAcceptances(256);
  const shimItem = (context: any) => {
    const id = context.req.param('id'), a = transports.attachments.get(id);
    if (!a || context.req.header('x-h2a-auth-attachment-id') !== id) throw new Error('attachment_context_mismatch');
    return a;
  };
  // Idle retirement counts consecutive quiet sweep ticks, never wall-clock
  // milliseconds. A loop slowed by shard scheduling (or frozen outright)
  // still retires an orphan after the same number of ticks it served, so a
  // connecting client delayed alongside the server is never outrun by the
  // clock: relative order is preserved under any dilation. The session lease
  // above stays on wall-clock: peer liveness is a wire fact, idleness is a
  // loop fact.
  let quietTicks = 0;
  let everAttached = false;
  let ready = false;
  let closing = false;
  let activeCalls = 0;
  const calls = new CentralCallDrain();
  const blockers = () => [...calls.blockers(), ...(participants()?.ledger.drainBlockers() ?? [])];
  const wakeResidue = (caller?: string) => participants()?.wakeResidue(caller) ?? [];
  let refusing = 0;
  let drainRevision = 1;
  let inventoryRevision = 1;
  let launches = 0;
  let callbacks = 0;
  let unresolvedEffects = 0;
  // h2a_run launches still booting (background launches return before the
  // executor settles) are in-memory work an unmanaged quiesce must drain (R3).
  const makeRunExecutor = (env?: Readonly<NodeJS.ProcessEnv>, callerWorkspace?: string): H2aRunExecutor => {
    const execute = options.runExecutor ?? createMcpRunExecutor(root, env, callerWorkspace, true);
    return async request => {
      launches++; drainRevision++;
      try { return await execute(request); } finally { launches--; drainRevision++; }
    };
  };
  const focusVersionStatus: FocusVersionStatusProvider | undefined = options.handover?.status
    ? () => {
        const snapshot = options.handover!.status!();
        return {
          servedVersion: typeof snapshot.servedVersion === "string" ? snapshot.servedVersion : null,
          installedVersion: typeof snapshot.installedVersion === "string" ? snapshot.installedVersion : null
        };
      }
    : undefined;
  const focusBuildManager = createFocusBuildManager({
    stateRoot: root,
    ...(options.env ? { env: options.env } : {}),
    ...(options.focusBuild ?? {})
  });
  const pendingClosures = new Set<() => Promise<void>>();
  let sweeping = false;
  const closeParticipantResilient = async (
    participant: import("./handover/participants.js").AttachmentParticipant,
    closeHandle: () => Promise<void>
  ): Promise<void> => {
    try {
      await participant.closeAsync(closeHandle, { nonBlocking: true });
    } catch (error) {
      if (isLockUnavailableError(error)) {
        const retryClose = async () => {
          await participant.closeAsync(closeHandle, { nonBlocking: true });
        };
        pendingClosures.add(retryClose);
        return;
      }
      throw error;
    }
  };
  const closeAttachment = (id: string, attachment: Attachment): Promise<void> => {
    attachment.closing ??= (async () => {
      sessions.delete(id);
      await attachment.handle.browser?.release();
      if (attachment.logical) transports.close(attachment.logical.id);
      inventoryRevision++;
      try {
        await closeParticipantResilient(attachment.participant, () => attachment.handle.close());
      } catch (error) {
        process.stderr.write(`h2a central: close_attachment_error: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      try {
        await attachment.transport.close();
      } catch {
        /* best effort transport cleanup */
      }
    })();
    return attachment.closing;
  };
  // ONE identity-worker gate for the whole central: a restart attaches every
  // conductor at once, and the bound that matters is over the central's workers,
  // not over each attachment's single one. H2A_IDENTITY_WORKER_CONCURRENCY tunes
  // it (default 2); the environment is read once, at central start.
  const identityWorkerGate = createIdentityWorkerGate({ env: options.env ?? process.env });
  const idleEnabled = options.idleTimeoutMs > 0;
  const sweepPeriodMs = Math.max(
    25,
    Math.min(1000, ...(idleEnabled ? [options.idleTimeoutMs] : []), options.sessionLeaseMs) / 2
  );
  // A connecting client needs a few loop turns before its challenge lands
  // (TCP handshake plus challenge roundtrip): never declare absence sooner,
  // so lockstep dilation cannot outrun first contact. Production bounds are
  // far above the floor and keep their wall-clock meaning.
  const quietTicksForIdle = idleEnabled ? Math.max(5, Math.ceil(options.idleTimeoutMs / sweepPeriodMs)) : Number.POSITIVE_INFINITY;
  const runSweep = async (): Promise<void> => {
    if (!ready || sweeping) return;
    sweeping = true;
    try {
      const now = clock.now();
      const owner = participants();
      // Opportunistically drain deferred closures and finishes when .mutation.lock is free.
      if (pendingClosures.size > 0) {
        for (const retry of Array.from(pendingClosures)) {
          try {
            await retry();
            pendingClosures.delete(retry);
          } catch (error) {
            if (isLockUnavailableError(error)) break;
            pendingClosures.delete(retry);
          }
        }
      }
      if (owner && owner.pendingFinishes.length > 0) {
        await owner.flushPendingFinishesAsync({ nonBlocking: true });
      }
      const liveTransaction = administration()?.transaction()?.value;
      for (const [id, attachment] of sessions) {
        if (attachment.handle.browser?.hasLease && attachment.browserTouched !== undefined) {
          if (now - attachment.browserTouched > options.sessionLeaseMs ||
              ownerLiveness({ processIdentity: attachment.logical?.context.shimProcessIdentity }, currentIdentity()) === "dead") {
            attachment.browserTouched = undefined;
            void attachment.handle.browser.release().catch(() => {});
          } else attachment.handle.browser.sweep();
        }
        if (!(liveTransaction?.mode === 'live-transfer' && !['ABORTED', 'RETIRED'].includes(liveTransaction.state)) &&
            (attachment.disconnected || now - attachment.touched > options.sessionLeaseMs)) {
          const liveness = attachment.disconnected ? 'dead' : ownerLiveness({ processIdentity: attachment.logical?.context.shimProcessIdentity }, currentIdentity());
          if (attachment.logical) transports.detach(attachment.logical.id, liveness);
          attachment.transport.detachNotifications();
          if (liveness === 'dead') {
            const pending = owner?.ledger.hasPendingForAttachment(attachment.participant.token.attachmentId) ?? false;
            if (!pending) void closeAttachment(id, attachment).catch(() => {});
          }
        }
      }
      const admin = administration();
      if (admin) {
        // L5A-(b): idle fast-path — a quiet central with no live transaction,
        // a clean revision stamp, no pause and no indeterminate flag needs no
        // flock spawn. The old code took two flock-backed locks (bothLocks)
        // every sweep (acquireFlockFdAsync spawn, mutation.js). The pause and
        // indeterminate checks are a single file read plus in-memory flags
        // (no spawn); skipping poll() while either is set would wedge a
        // closed-but-live central (B-1), so they force the full path.
        const hasActiveTx = liveTransaction && !["ABORTED", "READY"].includes(liveTransaction.state);
        // NB-5: resync after an external participant-revision.json write so a
        // supervised central (idleTimeoutMs 0, no retirement probe) recovers
        // its fast path instead of wedging on a stale dirty stamp. Gated on
        // supervised mode: otherwise the retirement probe already resyncs via
        // drain(), and an eager ingest here would read the durable operation
        // history before retirement (T2.1b). Clean state costs one extra stat
        // (early return, no spawn); the resync itself only runs when the
        // stamp actually moved.
        if (!idleEnabled && owner && sessions.size === 0 && pendingClosures.size === 0 &&
          owner.pendingFinishes.length === 0 && !hasActiveTx) {
          owner.registry.syncIfExternalChange();
        }
        const idleClean = owner && sessions.size === 0 && pendingClosures.size === 0 &&
          owner.pendingFinishes.length === 0 && !hasActiveTx && owner.registry.isRevisionClean() &&
          !admin.indeterminate && !owner.registry.indeterminate && !admin.pause();
        if (!idleClean) {
          try {
            if (owner) {
              await mutationLockAsync(writerDirectory(root), () => { admin.expire(); admin.poll(); }, { nonBlocking: true, bothLocks: true });
            } else {
              admin.expire();
              admin.poll();
            }
          } catch (error) {
            if (isLockUnavailableError(error)) {
              quietTicks = 0;
              return;
            }
            admin.indeterminate = true;
            process.stderr.write(`h2a central: recovery_blocked: ${(error as Error).message}\n`);
          }
        }
      }
      const transaction = administration()?.transaction()?.value;
      const pending = transaction && !["ABORTED", "READY"].includes(transaction.state);
      // A connecting client holding a live challenge is not an orphan, even when
      // no session exists yet: the handshake it started must be allowed to land.
      // A live handshake counts as activity (it resets the count); once a
      // session has lived and gone, or the challenge lapses, consecutive quiet
      // ticks retire the server again.
      const handshakeAlive = !everAttached && options.pendingHandshake?.() === true;
      let quiet = false;
      if (idleEnabled && !closing && activeCalls === 0 && launches === 0 && callbacks === 0 && unresolvedEffects === 0 &&
          sessions.size === 0 && pendingClosures.size === 0 && !pending && !handshakeAlive) {
        try {
          if (owner && !owner.registry.indeterminate && owner.ledger.ledgerMigrationComplete === true &&
              owner.pendingFinishes.length === 0 && await administration()?.admissionsOpenAsync({ nonBlocking: true })) {
            // Probe for a busy writer on each tick, but reconcile and read
            // durable history only when this tick could retire the server.
            // L5A-(b) keeps this probe (1 flock spawn) to reset quietTicks on
            // contention (T2.1a); the admin bothLocks above are skipped when idle.
            quiet = await owner.registry.withLockAsync(
              () => quietTicks + 1 < quietTicksForIdle || owner.drain().complete,
              { nonBlocking: true }
            );
          }
        } catch (error) {
          if (!isLockUnavailableError(error)) {
            process.stderr.write(`h2a central: sweep_quiet_error: ${error instanceof Error ? error.message : String(error)}\n`);
          }
          quiet = false;
        }
      }
      if (idleEnabled && quiet) {
        quietTicks += 1;
        if (quietTicks >= quietTicksForIdle) options.requestStop();
      } else {
        quietTicks = 0;
      }
    } catch (error) {
      process.stderr.write(`h2a central: sweep_error: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      sweeping = false;
      progress.sweepCompleted();
    }
  };
  const sweep = clock.setInterval(() => runSweep(), sweepPeriodMs);
  sweep?.unref?.();
  const stopPresenceJanitor = options.precheck ? () => {} : startPresenceJanitor(root);
  // Quiesce drain (R3): admitted HTTP calls and callbacks, the durable ledger
  // (pending calls, h2a_run launch memos still booting their child/brief,
  // effects), deferred finishes and the off-loop Focus jobs. Held requests
  // are reported but never admitted, so they cannot block completion.
  const quiesceDrain = async (cancelExpired = false): Promise<CentralQuiesceDrain> => {
    const cancelling = cancelExpired ? calls.cancelExpired() : 0;
    const owner = participants();
    if (owner && owner.pendingFinishes.length > 0) await owner.flushPendingFinishesAsync({ nonBlocking: true }).catch(() => {});
    let durable: { revision: number; calls: number; children: number; briefs: number; callbacks: number; effects: number; complete?: boolean };
    try {
      durable = owner ? await owner.drainAsync({ nonBlocking: true }) : { revision: 1, calls: 0, children: 0, briefs: 0, callbacks: 0, effects: 0, complete: true };
    } catch (error) {
      if (!isLockUnavailableError(error)) throw error;
      return { revision: drainRevision, calls: activeCalls, launches, children: 0, briefs: 0, callbacks, effects: 0, focusJobs: focusBuildManager.activeJobCount(),
        pendingFinishes: owner?.pendingFinishes.length ?? 0, held: options.handover?.gate.held() ?? 0, complete: false, reason: "mutation_lock_unavailable", blockers: blockers(), ...(cancelling ? { cancelling } : {}) };
    }
    const value: CentralQuiesceDrain = { revision: drainRevision + durable.revision, calls: activeCalls + durable.calls, launches, children: durable.children,
      briefs: durable.briefs, callbacks: callbacks + durable.callbacks, effects: durable.effects, focusJobs: focusBuildManager.activeJobCount(),
      pendingFinishes: owner?.pendingFinishes.length ?? 0, held: options.handover?.gate.held() ?? 0, complete: false };
    value.complete = durable.complete !== false &&
      (["calls", "launches", "children", "briefs", "callbacks", "effects", "focusJobs", "pendingFinishes"] as const).every(k => value[k] === 0);
    if (!value.complete && durable.complete === false && (["calls", "children", "briefs", "callbacks", "effects"] as const).every(k => value[k] === 0)) value.reason = "ledger_incomplete";
    if (!value.complete) value.blockers = blockers();
    if (cancelling) value.cancelling = cancelling;
    return value;
  };
  app.use("*", async (context, next) => {
    const host = context.req.header("host");
    if (!host || !loopbackHostHeader(host) || !sameHttpOrigin(context.req.header("origin"), host)) {
      return context.json({ error: "central MCP request origin is not allowed" }, 403);
    }
    await next();
  });
  app.get(CENTRAL_PING_PATH, context => context.json({ generation }));
  app.post(CENTRAL_PROBE_PATH, context => {
    const transactionState = administration()?.observedTransactionState;
    return context.json({ generation, ...progress.snapshot(), ...options.probeState(),
      loopLagP99Ms: lag.percentile(99) / 1e6, attachments: sessions.size, attachmentLimit: options.maxAttachments,
      activeTransaction: transactionState && !["ABORTED", "READY"].includes(transactionState) ? transactionState : null });
  });
  app.get("/_h2a-central/status", context => {
    const authId = context.req.header("x-h2a-auth-attachment-id");
    const residue = authId ? wakeResidue(authId) : [];
    return context.json({ generation, root, pid: process.pid, attachments: sessions.size, attachmentLimit: options.maxAttachments, protocol: 2,
    ledgerMigrationComplete: options.precheck ? true : Boolean(participants()?.ledger.ledgerMigrationComplete),
    ...(authId === "control" ? { blockers: blockers() } : {}),
    ...(residue.length > 0 ? { wakeResidue: residue } : {}),
    transports: [...transports.attachments.values()].map(a => {
      const bridgeVersion = a.bridgeVersion ?? normalizeBridgeVersion(a.advertisement?.shimVersion) ?? "unknown";
      const instanceId = typeof a.expectedInstance === "string" && a.expectedInstance !== "identity_disabled" ? a.expectedInstance : null;
      const sessionId = a.context?.env?.CLAUDE_CODE_SESSION_ID?.trim() || a.activation?.transport?.sessionId || null;
      return {
        attachmentId: a.id, transportEpoch: a.transportEpoch, state: a.state, bridgeVersion,
        ...(instanceId ? { instanceId } : {}),
        ...(authId === "control" && sessionId ? { sessionId } : {})
      };
    }),
    eventLoopLagMs: { p99: lag.percentile(99) / 1e6, max: lag.max / 1e6 },
    ...(options.handover ? options.handover.status() : {})
    });
  });
  // Unmanaged quiesce-and-swap control. Same authenticated regime as
  // /_h2a-central/admin/:operation (signed proof over the private root key),
  // and restricted to the control principal: an attachment cannot drive it.
  app.post("/_h2a-central/handover", async context => {
    if (!options.handover) return context.json({ error: "handover_unavailable" }, 404);
    if (context.req.header("x-h2a-auth-attachment-id") !== "control") return context.json({ error: "handover_control_required" }, 403);
    let body: unknown;
    try { body = await context.req.json(); } catch { return context.json({ error: "handover_body_invalid" }, 400); }
    try {
      const result = await options.handover.handle(body, { quiesceDrain, blockers, attachments: () => sessions.size });
      return context.json(result.body, result.status as 200);
    } catch (error) {
      if (isLockUnavailableError(error)) return context.json({ error: "mutation_lock_unavailable", retrySafe: true, ...lockRefusalFields(error) }, 503);
      return context.json({ error: (error as Error).message }, 409);
    }
  });
  app.get("/_h2a-central/catalogue", context => context.json({ ...descriptor, revision: 1 }));
  app.get('/_h2a-central/shim/:id/status', context => {
    try {
      const a = shimItem(context), encoded = context.req.header('x-h2a-attachment');
      if (!encoded || Number(context.req.header('x-h2a-auth-transport-epoch')) !== a.transportEpoch) throw new Error('transport_fenced');
      const { resume, expectedInstance, ...immutable } = parseCentralAttachment(encoded, root);
      if (digest(immutable) !== a.contextDigest) throw new Error('attachment_context_mismatch');
      // This read grants no lease, resume, activation or business admission.
      return context.json({ attachmentId: a.id, generation, transportEpoch: a.transportEpoch, expectedInstance: a.expectedInstance });
    } catch (error) { return context.json({ error: (error as Error).message }, 409); }
  });
  app.post('/_h2a-central/shim/:id/register', async context => {
    try {
      if (!(await administration()?.admissionsOpenAsync())) throw new Error('admission_closed');
      const a = shimItem(context), { sourceView: advertisedSource, ...advertisement } = await context.req.json();
      if (Number(context.req.header('x-h2a-auth-transport-epoch')) !== a.transportEpoch) throw new Error('transport_fenced');
      validate('shimInventoryItem', advertisement);
      if (advertisement.attachmentId !== a.id || digest(advertisement.shimProcessIdentity) !== digest(a.context.shimProcessIdentity)) throw new Error('shim_inventory_mismatch');
      // Inventory describes the shim's retained view, not compatibility with
      // this central. Only H4 evidence can authorize installing a new contract.
      // Legacy equal-catalogue registrations need no additional provenance.
      if (!advertisedSource && (advertisement.servedDescriptorDigest !== descriptor.descriptorDigest ||
          advertisement.servedContractDigest !== descriptor.contractDigest)) throw new Error('shim_source_view_required');
      const sourceView = validate('catalogueSource', advertisedSource ?? { generation, buildId: administration()!.marker.buildId,
        profileId: advertisement.clientQualification.profileId,
        descriptorDigest: advertisement.servedDescriptorDigest, contractDigest: advertisement.servedContractDigest });
      if (sourceView.descriptorDigest !== advertisement.servedDescriptorDigest || sourceView.contractDigest !== advertisement.servedContractDigest ||
          sourceView.profileId !== advertisement.clientQualification.profileId) throw new Error('shim_inventory_mismatch');
      if (digest(a.advertisement ?? null) !== digest(advertisement) || digest(a.sourceView ?? null) !== digest(sourceView)) {
        a.advertisement = advertisement; a.sourceView = sourceView; transports.revision++;
      }
      a.challengeNonce ??= randomUUID();
      a.activation.participant.advertisement = advertisement;
      return context.json({ challengeNonce: a.challengeNonce, sourceView: a.sourceView, inventoryRevision: transports.revision });
    } catch (error) {
      if (isLockUnavailableError(error)) {
        return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      return context.json({ error: (error as Error).message }, 409);
    }
  });
  // A delegated external controller offers; .7 never initiates a transaction.
  app.post('/_h2a-central/shim/:id/offer', async context => {
    try {
      const a = transports.attachments.get(context.req.param('id'));
      if (!a?.advertisement) throw new Error('shim_inventory_missing');
      const admin = administration()!, live = admin.options.liveSource;
      if (!live) throw new Error('live_authorization_unavailable');
      const offer = await context.req.json();
      if (a.offer && digest(a.offer) === digest(offer)) return context.json({ proofDigest: a.offerReceipt.proofDigest });
      const options = shimEvidenceOptions(offer, { marker: admin.marker, markerPath: live.markerPath,
        rootKey: live.rootKey, installation: live.installation, sourceView: a.sourceView, attachmentId: a.id,
        inventoryRevision: transports.revision, challengeNonce: a.challengeNonce });
      const receipt = evidenceAcceptances.accept(offer.proof, options);
      if (a.offer && digest(a.offer) !== digest(offer)) throw new Error('shim_offer_conflict');
      a.offer = offer; a.offerReceipt = receipt;
      return context.json({ proofDigest: receipt.proofDigest });
    } catch (error) { return context.json({ error: (error as Error).message }, 409); }
  });
  app.get('/_h2a-central/shim/:id/offer', context => {
    try { const a = shimItem(context); return context.json({ offer: a.offer ?? null, challengeNonce: a.challengeNonce,
      sourceView: a.sourceView, inventoryRevision: transports.revision, acceptance: a.acceptance ?? null }); }
    catch (error) { return context.json({ error: (error as Error).message }, 409); }
  });
  app.post('/_h2a-central/shim/:id/ack', async context => {
    try {
      const a = shimItem(context), receipt = await context.req.json();
      if (!a.offer || digest(receipt) !== digest(a.offerReceipt)) throw new Error('shim_ack_mismatch');
      if (a.acceptance && digest(a.acceptance) !== digest(receipt)) throw new Error('shim_ack_conflict');
      const live = administration()!.options.liveSource;
      if (!live) throw new Error('live_authorization_unavailable');
      recordShimAcceptance(administration()!.marker, live.rootKey, receipt);
      a.acceptance = receipt; a.activation.participant.shimAcceptance = receipt;
      return context.json(receipt);
    } catch (error) { return context.json({ error: (error as Error).message }, 409); }
  });
  app.post("/_h2a-central/resume", async context => {
    try {
      if (!(await administration()?.admissionsOpenAsync())) throw new Error('admission_closed');
      const body = validate('resume', await context.req.json());
      const a = transports.attachments.get(body.attachmentId);
      const encoded = context.req.header('x-h2a-attachment');
      const captured = encoded ? parseCentralAttachment(encoded, root) : a?.context;
      if (!a || !captured || context.req.header('x-h2a-auth-attachment-id') !== a.id) throw new Error('attachment_context_mismatch');
      const liveness = ownerLiveness({ processIdentity: a.context.shimProcessIdentity }, currentIdentity());
      const result = transports.resume(body, captured, liveness);
      a.resumeResults ??= new Map();
      if (a.resumeResults.has(body.resumeAttemptId)) return context.json(a.resumeResults.get(body.resumeAttemptId));
      const attachment = a.activation as Attachment;
      attachment.transport.detachNotifications(); attachment.touched = clock.now();
      const reply = { ...result, sessionId: attachment.transport.sessionId,
        protocolVersion: attachment.participant.downstreamProtocol,
        notificationGap: result.notificationGap && (!a.notifications?.length || body.lastAcceptedNotificationSequence < a.notifications[0].sequence - 1),
        notifications: (a.notifications ?? []).filter((n: any) => n.sequence > body.lastAcceptedNotificationSequence).map((n: any) => n.message) };
      a.resumeResultBytes ??= 0;
      if (a.resumeResultBytes + Buffer.byteLength(JSON.stringify(reply)) > 1024 * 1024) {
        reply.notifications = []; reply.notificationGap = a.sequence > body.lastAcceptedNotificationSequence;
      }
      a.resumeResultBytes += Buffer.byteLength(JSON.stringify(reply));
      a.resumeResults.set(body.resumeAttemptId, reply);
      return context.json(reply);
    } catch (error) {
      if (isLockUnavailableError(error)) {
        return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      return context.json({ error: (error as Error).message }, 409);
    }
  });
  app.post("/_h2a-central/stop", async context => {
    if (context.req.header("x-h2a-auth-attachment-id") !== "control") return context.json({ error: "stop_control_required" }, 403);
    const admin = administration();
    if (!admin) return context.json({ error: "central MCP is starting" }, 503);
    try {
      const result = participants()
        ? await mutationLockAsync(writerDirectory(root), () => admin.operatorStop(), { bothLocks: true })
        : admin.operatorStop();
      return context.json(result);
    } catch (error) {
      if (isLockUnavailableError(error)) {
        return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      return context.json({ error: (error as Error).message }, 409);
    }
  });
  app.post("/_h2a-central/admin/:operation", async context => {
    if (context.req.header("x-h2a-auth-attachment-id") !== "control") return context.json({ error: "admin_control_required" }, 403);
    const admin = administration();
    if (!admin) return context.json({ error: "central MCP is starting" }, 503);
    try {
      const { step, payload, coordinator } = await context.req.json();
      const operation = context.req.param("operation");
      const result = participants()
        ? await mutationLockAsync(writerDirectory(root), () => admin.execute(operation, step, payload, coordinator), { bothLocks: true })
        : admin.execute(operation, step, payload, coordinator);
      return context.json(result);
    } catch (error) {
      if (isLockUnavailableError(error)) {
        return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      return context.json({ error: (error as Error).message }, 409);
    }
  });
  app.get("/_h2a-central/lease/:id", async context => {
    const attachment = sessions.get(context.req.param("id"));
    if (!attachment) return context.json({ error: "unknown attachment" }, 404);
    try { if (attachment.logical) transports.admit(attachment.logical.id, Number(context.req.header('x-h2a-auth-transport-epoch'))); }
    catch { return context.json({ error: 'transport_fenced' }, 409); }
    attachment.touched = clock.now();
    if (context.req.header("x-h2a-auth-attachment-id") === attachment.logical?.id) {
      attachment.browserTouched = attachment.touched;
    }
    // Round 2: attachment dispatch routes through the registry plan, so the
    // status read is async; the answered bytes are unchanged (raw passthrough).
    const status = await attachment.handle.mcp.callTool("h2a_identity_status", {}) as { content: Array<{ text: string }> };
    const value = JSON.parse(status.content[0].text);
    if (attachment.logical && value.state === 'identity_ready') attachment.logical.expectedInstance = value.instance;
    return context.json(value);
  });
  app.all(new URL(endpoint).pathname, async context => {
    // Unmanaged quiesce: hold new JSON-RPC work outside the drain count
    // instead of refusing it. Rollback admits it here; a committed swap
    // refuses it with an authenticated not_started proof (retry-safe).
    const gate = options.handover?.gate;
    if (gate?.closed() && context.req.method === "POST") {
      let message: unknown = null;
      try { message = await context.req.json(); } catch { message = null; }
      const frames = Array.isArray(message) ? message : [message];
      const work = frames.some(frame => frame && typeof frame === "object" && "id" in (frame as object));
      if (work) {
        const outcome = await gate.wait(gate.maxHoldMs ?? 20_000, context.req.raw.signal);
        if (outcome === "aborted") return context.json({ error: "cancelled", accepted: false, execution: "not_started" }, 409);
        if (outcome !== "reopened") {
          refusing++;
          // Released on the next turn: the authenticated layer frames and
          // writes this body after the handler returns.
          setTimeout(() => { refusing--; }, 250).unref?.();
          return context.json(handoverRefusal(gate), 409);
        }
      }
    }
    const stoppingRefusal = () => context.json({ error: "central MCP is stopping", reason: "admission_closed", accepted: false, execution: "not_started", retrySafe: true }, 503);
    if (closing) return stoppingRefusal();
    activeCalls++; drainRevision++;
    try {
    if (options.precheck) return context.json({ error: "precheck_admission_closed" }, 409);
    const lockBudget = { deadline: performance.now() + CENTRAL_CALL_LOCK_BUDGET_MS, signal: context.req.raw.signal };
    let admissionsOpen: boolean;
    try {
      admissionsOpen = Boolean(await administration()?.admissionsOpenAsync(lockBudget));
    } catch (error) {
      if (isLockUnavailableError(error)) {
        return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      throw error;
    }
    if (closing) return stoppingRefusal();
    if (!admissionsOpen) {
      let control = context.req.method === "GET";
      if (context.req.method === "POST") {
        try {
          const message = await context.req.json();
          const frames = Array.isArray(message) ? message : [message];
          control = frames.length > 0 && frames.every(frame => frame?.method === 'notifications/cancelled' && !('id' in frame));
        } catch { control = false; }
      }
      if (!control) { const tx = administration()?.transaction()?.value;
        return context.json({ error: "admission_closed", accepted: false, execution: "not_started",
          ...(tx ? { handoverId: tx.handoverId, transactionEpoch: tx.transactionEpoch } : {}) }, 409); }
    }
    const sharedStore = store();
    if (!sharedStore) return context.json({ error: "central MCP is starting" }, 503);
    const requestedSessionId = context.req.header("mcp-session-id");
    let attachment = requestedSessionId ? sessions.get(requestedSessionId) : undefined;
    if (requestedSessionId && !attachment) return context.json({ error: "central MCP session expired" }, 404);
    if (attachment?.logical) {
      try {
        const authenticatedId = context.req.header('x-h2a-auth-attachment-id');
        if (authenticatedId !== 'control' && authenticatedId !== attachment.logical.id) throw new Error('attachment_context_mismatch');
        const message = context.req.method === 'POST' ? await context.req.json().catch(() => null) : null;
        // Cancel already admitted work even after transport fencing.
        if (context.req.method === 'DELETE' && Number(context.req.header('x-h2a-auth-transport-epoch')) !== attachment.logical.transportEpoch) throw new Error('transport_fenced');
        if (message?.method !== 'notifications/cancelled' && context.req.method !== 'DELETE') transports.admit(attachment.logical.id, Number(context.req.header('x-h2a-auth-transport-epoch')));
      } catch (error) { return context.json({ error: (error as Error).message }, 409); }
    }
    if (!attachment) {
      if (context.req.method !== "POST") return context.json({ error: "initialize required" }, 400);
      let workspace = process.env.HOME ?? dirname(root);
      let captured;
      try {
        const encoded = context.req.header("x-h2a-attachment");
        captured = encoded ? parseCentralAttachment(encoded, root) : undefined;
        workspace = captured?.workspace ?? decodeURIComponent(context.req.header("x-h2a-workspace") ?? workspace);
        if (!isAbsolute(workspace) || !statSync(workspace).isDirectory()) throw new Error("workspace must be an existing absolute directory");
        workspace = realpathSync(workspace);
        const message = await context.req.json();
        if (message?.method !== 'initialize' || message.id === undefined) throw new Error('initialize required');
      } catch (error) { return context.json({ error: (error as Error).message }, 400); }
      const logicalId = captured?.id ?? context.req.header('x-h2a-attachment-id') ?? randomUUID();
      if (transports.attachments.has(logicalId)) return context.json({ error: 'attachment_exists_resume_required' }, 409);
      if (transports.attachments.size >= transports.capacity) return context.json({ error: 'attachment_capacity' }, 429);
      let created: Attachment | undefined;
      let protocol: Server | undefined;
      const transport = new StreamableHTTPTransport({
        enableJsonResponse: true,
        sessionIdGenerator: randomUUID,
        onsessioninitialized: id => { if (created) { sessions.set(id, created); inventoryRevision++; } },
        onsessionclosed: id => { const current = sessions.get(id); if (current) void closeAttachment(id, current).catch(() => {}); }
      });
      let registry: Pick<ComposeDaemonOptions, "lock" | "memory"> | undefined;
      const requestedLock = captured?.flags["registry-lock-digest"];
      if (requestedLock) {
        const { bridgeLockDigest } = await import("../registry/bridge-lock.js");
        if (!options.registry?.lock) return context.json({ error: "missing_binding: memory registry is not configured on the central service" }, 409);
        if (requestedLock !== bridgeLockDigest(options.registry.lock)) return context.json({ error: "integrity_mismatch: bridge and central registry locks differ" }, 409);
        registry = options.registry;
      }
      let participant: import("./handover/participants.js").AttachmentParticipant;
      try {
        participant = await participants()!.attachAsync(logicalId, { workspace, ...(captured ? { attachment: captured } : {}) });
      } catch (error) {
        if (isLockUnavailableError(error)) {
          return context.json({ error: "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
        }
        throw error;
      }
      participant.initialized = false;
      const handle = participant.runOwner(() => openCentralAttachment(root, workspace, sharedStore, captured, async notification => {
        const logical = created?.logical;
        if (logical) {
          logical.sequence++;
          notification = { ...notification, params: { ...notification.params, _meta: { ...notification.params?._meta, h2aNotificationSequence: logical.sequence } } };
          const size = Buffer.byteLength(JSON.stringify(notification));
          logical.notifications ??= []; logical.notificationBytes ??= 0;
          logical.notifications.push({ sequence: logical.sequence, message: notification, size }); logical.notificationBytes += size;
          while (logical.notificationBytes > 3 * 1024 * 1024 || logical.notifications.length > 256) logical.notificationBytes -= logical.notifications.shift().size;
          if (logical.state !== 'attached') return;
        }
        if (protocol) {
          callbacks++; drainRevision++;
          try {
            // L2 §4 item 3 (NB-5 trade-off): nonBlocking callback admission drops live
            // push delivery when .mutation.lock is contended instead of blocking the
            // central loop. On shim attachments the event is already buffered above in
            // logical.notifications for resume replay; stdio.ts advances its sync
            // NotificationDispatcher snapshot immediately because emitNotification is sync.
            let operation: unknown;
            try {
              operation = await participant.beginAsync('callback', { nonBlocking: true });
            } catch (error) {
              if (isLockUnavailableError(error)) return;
              throw error;
            }
            try {
              await protocol.notification(notification);
              try {
                await participant.finishAsync(operation, { delivered: true }, false, { nonBlocking: true });
              } catch (finishErr) {
                if (isLockUnavailableError(finishErr)) {
                  participants()?.enqueuePendingFinish(operation, { delivered: true }, false);
                }
              }
            } catch (error) {
              try {
                await participant.finishAsync(operation, { state: 'unknown', error: String(error) }, true, { nonBlocking: true });
              } catch (finishErr) {
                if (isLockUnavailableError(finishErr)) {
                  participants()?.enqueuePendingFinish(operation, { state: 'unknown', error: String(error) }, true);
                }
              }
              throw error;
            }
          } finally { callbacks--; drainRevision++; }
        }
      }, makeRunExecutor, participant, registry, {
        env: options.env, focusBuildManager, browserDriver: options.browserDriver,
        ...(focusVersionStatus ? { focusVersionStatus } : {}),
        browserLeaseLive: () => created?.browserTouched !== undefined &&
          clock.now() - created.browserTouched <= options.sessionLeaseMs && !created.disconnected && !closing,
        identityWorkerGate
      }));
      try { await handle.ready; }
      catch (error) { await closeParticipantResilient(participant, () => handle.close()).catch(() => {}); await transport.close().catch(() => {}); throw error; }
      protocol = createCentralProtocolServer(handle.mcp, participant, handle.browser && {
        view: handle.browser,
        authenticate(headers) {
          if (headers?.["x-h2a-auth-attachment-id"] !== logicalId) return false;
          try {
            transports.admit(logicalId, Number(headers["x-h2a-auth-transport-epoch"]));
            participant.manager.registry.assertOwner(participant.token);
            return true;
          } catch { return false; }
        }
      }, calls);
      attachment = created = { participant, transport, handle, touched: clock.now() };
      everAttached = true;
      attachment.logical = transports.attach(logicalId, captured ?? { id: logicalId, workspace }, () => attachment!);
      const reportedBridgeVersion = normalizeBridgeVersion(context.req.header("x-h2a-bridge-version"));
      if (reportedBridgeVersion) attachment.logical.bridgeVersion = reportedBridgeVersion;
      try { await protocol.connect(transport); }
      catch (error) { await closeParticipantResilient(participant, () => handle.close()).catch(() => {}); await transport.close().catch(() => {}); throw error; }
    }
    attachment.touched = clock.now();
    if (context.req.header("x-h2a-auth-attachment-id") === attachment.logical?.id) {
      attachment.browserTouched = attachment.touched;
    }
    if (context.req.method === 'DELETE') {
      attachment.disconnected = true;
      await attachment.handle.browser?.release();
      if (attachment.logical) transports.detach(attachment.logical.id, 'dead');
      attachment.transport.detachNotifications();
      const pending = participants()?.ledger.hasPendingForAttachment(attachment!.participant.token.attachmentId) ?? false;
      if (!pending) await closeAttachment(requestedSessionId!, attachment);
      return context.body(null, 200);
    }
    let response;
    try {
      response = await httpLockBudget.run(lockBudget, () => attachment!.transport.handleRequest(context));
    }
    catch (error) {
      if (!requestedSessionId) { await closeParticipantResilient(attachment.participant, () => attachment.handle.close()).catch(() => {}); await attachment.transport.close().catch(() => {}); }
      if (isLockUnavailableError(error) || isLockTimeoutError(error)) {
        return context.json({ error: isLockTimeoutError(error) ? "lock_timeout" : "mutation_lock_unavailable", accepted: false, execution: "not_started", retrySafe: true, ...lockRefusalFields(error) }, 503);
      }
      throw error;
    }
    // The server owns identity; the shim only retains the expected resume id.
    // Round 2: async for the same registry-routed reason as the lease read.
    const statusResult = await attachment.handle.mcp.callTool("h2a_identity_status", {}) as { content: Array<{ text: string }> };
    const status = JSON.parse(statusResult.content[0].text) as { state?: string; instance?: string };
    if (status.state === "identity_ready" && status.instance) {
      context.header("x-h2a-instance", status.instance);
      if (attachment.logical) attachment.logical.expectedInstance = status.instance;
    }
    if (!requestedSessionId && response?.ok) {
      try {
        const initialized = await response.clone().json() as { result?: { protocolVersion?: string } };
        if (initialized.result?.protocolVersion) {
          attachment.participant.downstreamProtocol = initialized.result.protocolVersion;
          attachment.participant.initialized = true;
        }
      } catch { /* Without a negotiated version, freeze remains refused. */ }
    }
    if (!requestedSessionId && ![...sessions.values()].includes(attachment)) { await closeParticipantResilient(attachment.participant, () => attachment.handle.close()).catch(() => {}); await attachment.transport.close().catch(() => {}); }
    return response ?? context.body(null, 202);
    } finally { activeCalls--; drainRevision++; progress.requestCompleted(); }
  });
  return { app, ready(tools) { if (tools) descriptor = describeCatalogue(tools); quietTicks = 0; ready = true; }, inventory: () => ({ ...(participants()?.inventory() ?? { schemaVersion: 1, shims: [], transports: [], operations: [], quarantines: [], launches: [], writerRestrictions: ["precheck_admission_closed"] }),
    shims: [...transports.attachments.values()].flatMap(a => a.advertisement ? [a.advertisement] : []),
    transports: [...transports.attachments.values()].map(a => ({ attachmentId: a.id, transportEpoch: a.transportEpoch, state: a.state,
      ownershipEpoch: a.activation.participant.token.ownershipEpoch, ownerGeneration: generation,
      retiredOperations: participants()?.ledger.pendingOperationIdsForAttachment(a.id) ?? [] })),
    quarantines: [...transports.attachments.values()].filter(a => a.state === 'quarantined').map(a => a.id), revision: transports.revision }),
    drain: () => {
      const durable = participants()?.drain() ?? { revision: 1, calls: 0, children: 0, briefs: 0, callbacks: 0, effects: 0 };
      return { ...durable, revision: drainRevision + durable.revision, calls: activeCalls + durable.calls, callbacks: callbacks + durable.callbacks };
    },
    quiesceDrain, blockers,
    attachments: () => sessions.size,
    inFlight: () => activeCalls + refusing,
    progress: () => progress.snapshot(),
    beginClose() {
      if (closing) return;
      closing = true;
      progress.markClosing(clock.now());
      clock.clearInterval(sweep);
      stopPresenceJanitor();
      lag.disable();
    },
    async close() {
      this.beginClose();
      await focusBuildManager.close().catch(() => {});
      await Promise.all([...sessions.entries()].map(([id, attachment]) => closeAttachment(id, attachment)));
      await options.browserDriver?.close();
    } };
}

export interface CentralLoadSample {
  oneMinute: number;
  cpuCount: number;
}

export interface CentralProbeOptions {
  now?: () => number;
  ping?: (endpoint: string, timeoutMs?: number) => Promise<{ kind: string; generation?: string }>;
  pingTimeoutMs?: number;
  pingAttempts?: number;
  pingBackoffMs?: number;
  startupGraceMs?: number;
  loadSource?: () => CentralLoadSample | null | undefined;
}

export interface CentralEvictionOptions {
  finalPingTimeoutMs?: number;
  sigtermWaitMs?: number;
  sigkillWaitMs?: number;
  pollIntervalMs?: number;
  ping?: (endpoint: string, timeoutMs?: number) => Promise<{ kind: string; generation?: string }>;
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
  writeStderr?: (line: string) => void;
  logPath?: string | (() => string);
  loadSource?: () => CentralLoadSample | null | undefined;
}

export interface StartCentralMcpServerOptions extends CentralMcpPathsOptions {
  root: string;
  precheck?: boolean;
  successor?: { handoverId: string; transactionEpoch: number; attempt: number };
  /** Verified physical installation prefix; explicit laboratory installation seam. */
  physicalPrefix?: string;
  /** Trusted admission-closure verifier; absent means continuity is refused. */
  writerProof?: { evidenceDigest: string; verify(context: unknown): string };
  env?: Readonly<Record<string, string | undefined>>;
  idleTimeoutMs?: number;
  sessionLeaseMs?: number;
  runExecutor?: H2aRunExecutor;
  /** Optional overrides for the central off-loop Focus build manager. */
  focusBuild?: Partial<FocusBuildManagerOptions>;
  /** Trusted host composition; absent means memory remains unconfigured. */
  registry?: Pick<ComposeDaemonOptions, "lock" | "memory">;
  automatic?: boolean;
  /** Test seam for forcing scheduling around a successful marker claim. */
  afterMarkerClaim?: () => Promise<void>;
  /**
   * Reaper for the identity workers a DEAD central left behind. The default
   * reads the real `/proc` and SIGKILLs the orphaned worker pids one by one;
   * tests inject a double so no process table is ever read or signalled.
   */
  reapOrphanIdentityWorkers?: typeof reapOrphanIdentityWorkers;
  /** Test seam for scheduling contenders after identity-CAS and before rename. */
  beforeMarkerReclaimReplace?: (candidate: CentralMcpMarker) => Promise<void>;
  /** Test seam for scheduling exclusive publication after staging complete content. */
  beforeExclusiveMarkerPublish?: () => Promise<void>;
  /** Test seam for deterministic idle-sweep and lease-expiry progression. */
  clock?: CentralSweepClock;
  /** Clock for the unmanaged handover drain budget and its reported duration. */
  drainNow?: () => number;
  /** Optional probe tuning passed to probeOwnerHealth (L3 §3.1). */
  probeOptions?: CentralProbeOptions;
  /** Optional eviction tuning passed to evictUnresponsiveOwnerLocked (L3 §3.1). */
  evictionOptions?: CentralEvictionOptions;
  /**
   * Unmanaged quiesce-and-swap successor: atomically replace the marker of a
   * live source that durably declared STANDBY for this handover.
   */
  handoverFrom?: { handoverId: string; sourceGeneration: string };
  /** Drift sensor period (default 30 s; `H2A_CENTRAL_DRIFT_POLL_MS`). */
  driftPollMs?: number;
  /** Opt-in idle auto-handover override (default: `h2a.central.autoHandover`, off). */
  autoHandover?: { enabled: boolean; stableMs?: number };
  /**
   * Test seam: false emulates a central that predates the unmanaged handover
   * protocol (no /_h2a-central/handover route, no handoverProtocol in status).
   */
  unmanagedHandover?: boolean;
  /** Test seam: replaces the detached coordinator spawn of an auto-handover. */
  spawnAutoHandover?: (request: { installedEntry: string; runtimeBase: string }) => void;
}

export type StartedCentralMcpServer =
  | Readonly<{
      kind: "reused";
      endpoint: string;
      generation: string;
      markerPath: string;
    }>
  | Readonly<{
      kind: "started";
      endpoint: string;
      generation: string;
      markerPath: string;
      closed: Promise<void>;
      stop(): Promise<void>;
    }>;

/**
 * Start exactly one full-surface MCP server at the explicit endpoint.
 * The endpoint begins answering its generation ping before that generation is
 * recorded in the marker, so a contender never mistakes a starting owner for
 * a dead registration.
 */
export async function startCentralMcpServer(
  options: StartCentralMcpServerOptions
): Promise<StartedCentralMcpServer> {
  if (!options.root || !isAbsolute(options.root)) {
    throw new Error(`central MCP root must be an absolute path (received "${options.root ?? ""}")`);
  }
  const root = canonicalRootPath(options.root);
  const registry = options.registry ? { ...options.registry, lock: structuredClone(options.registry.lock) } : undefined;
  const env = options.env ?? process.env;
  const explicitEndpoint = env[H2A_MCP_CENTRAL_ENDPOINT_ENV];
  if (explicitEndpoint) parseCentralMcpEndpoint(explicitEndpoint);
  const paths: CentralMcpPathsOptions = options.runtimeBase ? { runtimeBase: options.runtimeBase } : {};
  const base = runtimeBase(paths);
  if (!existsSync(base)) throw new Error(`${H2A_MCP_CENTRAL_ENDPOINT_ENV}: runtime base is absent`);
  const markerPath = options.precheck ? join(runtimeBase(paths), "h2a-mcp-central", "marker.json") : centralMcpMarkerPath(paths);
  const directory = dirname(markerPath);
  // Refuse insecure or malformed evidence before publishing authority state.
  if (existsSync(markerPath)) readMarkerObservation(markerPath);
  const identity = currentIdentity();
  // PORT-EDGE: inject (P8b)
  const entrypoint = getH2aEntrypointPath();
  const installation = options.precheck ? undefined : installationForEntry(entrypoint);
  const managedEntry = installation ? captureManagedEntry(installation) : undefined;
  // T8f (P13): prefer the registered package root over a prefix invented
  // from the (possibly overridden) entrypoint's neighbourhood.
  const installedPrefix = installation?.canonicalPrefix ?? physicalPrefixForEntry(entrypoint);
  const physicalPrefix = options.physicalPrefix ?? installedPrefix ?? tryGetH2aPackageRoot() ?? dirname(dirname(entrypoint));
  const authority = await prepareAuthority({ directory, root, physicalPrefix, frame: identity });
  const stateDirectory = authority.stateDirectory;
  const pausePath = join(stateDirectory, "operator-stop.json");
  const pause = readState(pausePath, "pause");
  if (pause?.value.paused && (options.automatic || options.handoverFrom)) throw new Error("deferred_paused");
  const reuseCompatibleMarker = (candidate: any): StartedCentralMcpServer => {
    if (candidate.root !== root || candidate.protocol !== 2) throw new Error("owner_alive_incompatible");
    if (explicitEndpoint && candidate.endpoint !== parseCentralMcpEndpoint(explicitEndpoint)) {
      throw new Error(`LIVE central MCP server is registered on ${candidate.endpoint}; this launcher requests ${explicitEndpoint}`);
    }
    return { kind: "reused", endpoint: candidate.endpoint, generation: candidate.generation, markerPath };
  };
  const current = readMarkerObservation(markerPath);
  if (options.handoverFrom && current?.value.generation !== options.handoverFrom.sourceGeneration) throw new Error("handover_source_not_standby");
  if (current && !options.handoverFrom) {
    // Site 1 (before preclaim, L3 §3.1 B-08): non-destructive health probe only;
    // never signal and never acquirePreclaim here — delegate dead/unresponsive to admitGeneration.
    const probe = await probeOwnerHealth(markerPath, current, authority, options.probeOptions);
    if (probe.status === "healthy") {
      return reuseCompatibleMarker(probe.marker);
    }
    if (probe.status === "starting") {
      const graceMs = probe.effective?.startupGraceMs
        ?? resolvePingPolicy(options.probeOptions).startupGraceMs;
      const startedAtMs = Date.parse(current.value.startedAt);
      const remainingMs = Number.isFinite(startedAtMs) ? Math.max(0, graceMs - (Date.now() - startedAtMs)) : 0;
      const graceDeadline = Date.now() + Math.min(graceMs, remainingMs + 250);
      while (Date.now() < graceDeadline) {
        const ping = await centralMcpPing(current.value.endpoint, Math.min(graceMs, 1_000));
        if (ping.kind === "generation") {
          const latest = readMarkerObservation(markerPath);
          if (latest && latest.value.generation === ping.generation) return reuseCompatibleMarker(latest.value);
          if (ping.generation === current.value.generation) return reuseCompatibleMarker(current.value);
        }
        if (ownerLiveness(current.value, identity) === "dead") break;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const afterGrace = readMarkerObservation(markerPath);
      if (afterGrace) {
        const recheck = await probeOwnerHealth(markerPath, afterGrace, authority, options.probeOptions);
        if (recheck.status === "healthy") return reuseCompatibleMarker(recheck.marker);
        if (recheck.status === "unknown") throw new Error("owner_liveness_unknown");
      }
    } else if (probe.status === "unknown") {
      throw new Error("owner_liveness_unknown");
    }
  }
  let sharedStore: ReturnType<typeof createLocalStore> | undefined;
  let administration: ColdAdministration | undefined;
  let participants: Participants | undefined;
  let authentication: ConnectionAuthentication | undefined;
  let marker: any;
  let httpServer: ReturnType<typeof createAuthenticatedServer> | undefined;
  let stopServer: () => Promise<void> = async () => {};
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  let application: ReturnType<typeof createCentralApp> | undefined;
  let selectedCatalogue: ReturnType<McpServer["listTools"]> | undefined;
  let claim: ReturnType<typeof readMarkerObservation>;
  let plan: ReturnType<typeof starterPlan>;
  // ---- Unmanaged quiesce-and-swap (source side) ----------------------------
  // operator-stop.json is never written here. Point of no return: the signed
  // generation end, recorded only after the successor published its marker
  // and answered its ping (commit). Before that, rollback restores this
  // generation's marker and control and reopens the in-memory gate.
  const gate = new HandoverGate();
  const drainNow = options.drainNow ?? Date.now;
  const standbyPath = join(stateDirectory, "unmanaged-handover-standby.json");
  let handedOver = false;
  let standbyTimer: ReturnType<typeof setTimeout> | undefined;
  let drift: DriftSensor | undefined;
  let lastHandover: { handoverId: string; state: string; at: number; reason?: string; drain?: CentralQuiesceDrain; drainMs?: number } | undefined;
  // The coordinator owns the swap while it is alive; standby expiry only
  // resolves a swap whose coordinator vanished (or after a hard cap).
  let standbyCoordinator: { pid: number; startTime: number } | undefined;
  let standbyHardDeadline = 0;
  const autoHandover = (() => {
    try {
      if (Boolean(registry?.memory) || isMemoryConfigured(env as NodeJS.ProcessEnv)) {
        return { enabled: false, stableMs: 60_000 };
      }
      if (options.autoHandover) return { enabled: options.autoHandover.enabled, stableMs: options.autoHandover.stableMs ?? 60_000 };
      const settings = centralSettings(env as NodeJS.ProcessEnv) as { autoHandover?: unknown; autoHandoverStableMs?: unknown };
      return { enabled: settings.autoHandover === true,
        stableMs: typeof settings.autoHandoverStableMs === "number" && settings.autoHandoverStableMs >= 1_000 ? settings.autoHandoverStableMs : 60_000 };
    } catch { return { enabled: false, stableMs: 60_000 }; }
  })();
  const autoAttempted = new Set<string>();
  let autoChecking = false;
  const sleep = (ms: number) => new Promise<void>(resolveSleep => { const t = setTimeout(resolveSleep, ms); t.unref?.(); });
  const respond = (status: number, body: Record<string, unknown>) => ({ status, body });
  const withOwnMutation = async (fn: () => void): Promise<void> => {
    if (participants) await participants.registry.withLockAsync(fn, { bothLocks: true });
    else fn();
  };
  const preclaim = async (budgetMs: number) => {
    const deadline = Date.now() + budgetMs;
    for (;;) {
      try { return await acquirePreclaim(authority.domain, authority.frame, authority.lockKey, classifyDurableProcFrame); }
      catch (error) {
        if ((error as Error).message !== "authority_lock_unavailable" || Date.now() >= deadline) throw error;
        await sleep(50);
      }
    }
  };
  const clearStandbyRecord = () => { try { unlinkSync(standbyPath); } catch { /* absent or already removed */ } };
  const restoreSource = async (): Promise<{ markerRestored: boolean; controlRestored: boolean }> => {
    const lock = await preclaim(15_000);
    try {
      const observed = readMarkerObservation(markerPath);
      let markerRestored = false;
      if (!observed || observed.value.generation !== marker.generation) {
        if (observed) {
          const liveness = ownerLiveness(observed.value, identity);
          if (liveness !== "dead") throw new Error(liveness === "alive" ? "successor_alive" : "successor_liveness_unknown");
          removeMarker(markerPath, observed);
        }
        claim = publishState(markerPath, authentication!.marker, "marker") as typeof claim;
        markerRestored = true;
      } else claim = observed;
      let controlRestored = false;
      await withOwnMutation(() => {
        const control = administration!.control()!;
        if (control.value.sourceGeneration === marker.generation && control.value.ownerState === "ACTIVE" &&
            digest(control.value.ownerIdentity) === digest(identity)) return;
        replaceState(join(stateDirectory, "component-control.json"), { ...control.value, revision: control.value.revision + 1,
          sourceGeneration: marker.generation, ownerIdentity: identity, ownerState: "ACTIVE",
          operatorStopCommitted: false, operatorStopped: false }, "componentControl", control);
        controlRestored = true;
      });
      clearStandbyRecord();
      return { markerRestored, controlRestored };
    } finally { await lock.release(); }
  };
  const verifySuccessor = async (expected: unknown) => {
    const observed = readMarkerObservation(markerPath);
    if (!observed || observed.value.generation === marker.generation) return { ok: false, reason: "successor_not_published" } as const;
    if (typeof expected === "string" && observed.value.generation !== expected) return { ok: false, reason: "successor_generation_mismatch" } as const;
    if (observed.value.prefixId !== marker.prefixId || observed.value.root !== marker.root || observed.value.protocol !== 2) {
      return { ok: false, reason: "successor_authority_mismatch" } as const;
    }
    const ping = await centralMcpPing(observed.value.endpoint, resolvePingPolicy(options.probeOptions).pingTimeoutMs);
    if (ping.kind !== "generation" || ping.generation !== observed.value.generation) return { ok: false, reason: "successor_unresponsive" } as const;
    return { ok: true, marker: observed.value } as const;
  };
  const armStandbyTimer = (ms: number) => {
    if (standbyTimer) clearTimeout(standbyTimer);
    standbyTimer = setTimeout(() => void standbyExpired(ms), ms);
    standbyTimer.unref?.();
  };
  // A coordinator that vanished mid-swap must not strand this generation.
  // Forward if a healthy successor already published, otherwise roll back.
  const standbyExpired = async (ms: number): Promise<void> => {
    if (gate.state !== "STANDBY" || !gate.handoverId) return;
    const handoverId = gate.handoverId;
    if (standbyCoordinator && Date.now() < standbyHardDeadline &&
        ownerLiveness({ processIdentity: { ...identity, ...standbyCoordinator } }, identity) === "alive") {
      armStandbyTimer(ms);
      return;
    }
    const successor = await verifySuccessor(undefined).catch(() => ({ ok: false } as const));
    const result = successor.ok
      ? await handleHandover({ op: "commit", handoverId, successorGeneration: successor.marker.generation, reason: "standby_expired_forward" }, undefined)
      : await handleHandover({ op: "rollback", handoverId, reason: "standby_expired" }, undefined);
    if (result.status !== 200 && gate.state === "STANDBY") {
      process.stderr.write(`h2a central: handover_standby_unresolved ${handoverId}: ${String(result.body.error ?? "")}\n`);
      armStandbyTimer(ms);
    }
  };
  const handleHandover = async (raw: unknown, api: CentralHandoverApi | undefined): Promise<{ status: number; body: Record<string, unknown> }> => {
    const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const handoverId = body.handoverId;
    const op = body.op;
    if (typeof handoverId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(handoverId)) return respond(400, { error: "handover_id_required" });
    const app = api ?? application;
    if (!app || !administration) return respond(503, { error: "central MCP is starting" });
    const snap = () => ({ handoverId, generation: marker.generation, gate: gate.snapshot(), attachments: app.attachments() });
    if (op === "status") return respond(200, { ...snap(), last: lastHandover ?? null, blockers: app.blockers() });
    if (op === "begin") {
      if (gate.state !== "OPEN" && gate.handoverId === handoverId) {
        // Replayed begin (the first answer was lost): report the settled
        // outcome of the same handover, never an intermediate QUIESCING.
        const settleBy = Date.now() + 130_000;
        while (gate.state === "QUIESCING" && gate.handoverId === handoverId && Date.now() < settleBy) await sleep(25);
        if (gate.handoverId === handoverId && gate.state !== "OPEN") return respond(200, { ...snap(), state: gate.state });
      }
      if (gate.state === "OPEN" && lastHandover?.handoverId === handoverId && lastHandover.state === "DEFERRED_BUSY") {
        return respond(200, { ...snap(), state: "deferred_busy", drain: lastHandover.drain, drainMs: lastHandover.drainMs });
      }
      if (gate.state !== "OPEN") {
        return gate.handoverId === handoverId ? respond(200, { ...snap(), state: gate.state })
          : respond(409, { error: "handover_conflict", activeHandoverId: gate.handoverId });
      }
      if (options.precheck) return respond(409, { error: "precheck_admission_closed" });
      if (administration.pause()) return respond(409, { error: "deferred_paused" });
      const tx = administration.transaction()?.value;
      if (tx && !["ABORTED", "READY"].includes(tx.state)) return respond(409, { error: "transaction_reserved" });
      if (!(await administration.admissionsOpenAsync())) return respond(409, { error: "admission_closed" });
      const drainTimeoutMs = Math.min(120_000, Math.max(50, Number.isSafeInteger(body.drainTimeoutMs) ? Number(body.drainTimeoutMs) : 10_000));
      const standbyMs = Math.min(60_000, Math.max(500, Number.isSafeInteger(body.standbyTimeoutMs) ? Number(body.standbyTimeoutMs) : 5_000));
      gate.close(handoverId);
      gate.maxHoldMs = drainTimeoutMs + standbyMs + 2_000;
      const coordinator = body.coordinator as { pid?: unknown; startTime?: unknown } | undefined;
      standbyCoordinator = coordinator && Number.isSafeInteger(coordinator.pid) && Number.isSafeInteger(coordinator.startTime)
        ? { pid: Number(coordinator.pid), startTime: Number(coordinator.startTime) } : undefined;
      standbyHardDeadline = Date.now() + drainTimeoutMs + 120_000;
      const started = drainNow(), deadline = started + drainTimeoutMs;
      let drain: CentralQuiesceDrain;
      for (;;) {
        drain = await app.quiesceDrain();
        if (drain.complete) break;
        if (drainNow() >= deadline) {
          drain = await app.quiesceDrain(true);
          const cancelling = drain.cancelling;
          const settleBy = performance.now() + 500;
          while (cancelling && !drain.complete && performance.now() < settleBy) {
            await sleep(25);
            drain = await app.quiesceDrain();
          }
          if (cancelling) drain.cancelling = cancelling;
          if (drain.complete) break;
          gate.reopen();
          const drainMs = drainNow() - started;
          lastHandover = { handoverId, state: "DEFERRED_BUSY", at: Date.now(), drain, drainMs };
          return respond(200, { ...snap(), state: "deferred_busy", drain, drainMs });
        }
        await sleep(25);
      }
      const drainMs = drainNow() - started;
      try {
        await withOwnMutation(() => {
          const control = administration!.control()!;
          if (control.value.sourceGeneration !== marker.generation || control.value.ownerState !== "ACTIVE" ||
              control.value.operatorStopCommitted) throw new Error("handover_source_not_active");
          const record = { schemaVersion: 1, handoverId, sourceGeneration: marker.generation, sourceProcessIdentity: identity,
            enteredAt: Date.now(), deadline: Date.now() + standbyMs };
          const previous = readState(standbyPath, "unmanagedHandoverStandby");
          if (previous) replaceState(standbyPath, record, "unmanagedHandoverStandby", previous);
          else publishState(standbyPath, record, "unmanagedHandoverStandby");
          replaceState(join(stateDirectory, "component-control.json"), { ...control.value, revision: control.value.revision + 1,
            ownerState: "CLOSED" }, "componentControl", control);
        });
      } catch (error) {
        clearStandbyRecord();
        gate.reopen();
        lastHandover = { handoverId, state: "ROLLED_BACK", at: Date.now(), reason: (error as Error).message };
        return respond(409, { ...snap(), error: (error as Error).message });
      }
      gate.standby();
      armStandbyTimer(standbyMs);
      lastHandover = { handoverId, state: "STANDBY", at: Date.now() };
      return respond(200, { ...snap(), state: "STANDBY", drain, drainMs, standbyDeadline: Date.now() + standbyMs,
        source: { generation: marker.generation, pid: process.pid, packageVersion: marker.packageVersion } });
    }
    if (op === "commit") {
      if (gate.state === "COMMITTED") {
        return gate.handoverId === handoverId ? respond(200, { ...snap(), state: "COMMITTED" }) : respond(409, { error: "stop_irreversible" });
      }
      if (gate.state !== "STANDBY" || gate.handoverId !== handoverId) return respond(409, { ...snap(), error: "handover_state_invalid" });
      const successor = await verifySuccessor(body.successorGeneration);
      if (!successor.ok) return respond(409, { ...snap(), error: successor.reason });
      let drain = await app.quiesceDrain();
      for (let i = 0; !drain.complete && i < 40; i++) { await sleep(50); drain = await app.quiesceDrain(); }
      if (!drain.complete) return respond(409, { ...snap(), error: "drain_blocked", drain });
      // Point of no return (R1): the signed, append-only generation end is
      // what lets shims and rebaseline leave this generation. It is written
      // only now, after the successor's publication and ping were verified.
      recordGenerationEnd(authentication!.marker, authority.rootKey);
      handedOver = true;
      if (standbyTimer) clearTimeout(standbyTimer);
      gate.commit(successor.marker.generation);
      clearStandbyRecord();
      lastHandover = { handoverId, state: "COMMITTED", at: Date.now(), ...(typeof body.reason === "string" ? { reason: body.reason } : {}) };
      // Let the authenticated response leave before connections close.
      const t = setTimeout(() => void stopServer(), 100); t.unref?.();
      return respond(200, { ...snap(), state: "COMMITTED", successorGeneration: successor.marker.generation, drain });
    }
    if (op === "rollback") {
      if (gate.state === "OPEN") {
        return lastHandover?.handoverId === handoverId ? respond(200, { ...snap(), state: lastHandover.state === "DEFERRED_BUSY" ? "DEFERRED_BUSY" : "ROLLED_BACK" })
          : respond(409, { error: "handover_unknown" });
      }
      if (gate.state === "COMMITTED") return respond(409, { ...snap(), error: "stop_irreversible" });
      if (gate.handoverId !== handoverId) return respond(409, { error: "handover_conflict", activeHandoverId: gate.handoverId });
      let restored;
      try { restored = await restoreSource(); }
      catch (error) { return respond(409, { ...snap(), error: (error as Error).message }); }
      if (standbyTimer) clearTimeout(standbyTimer);
      gate.reopen();
      lastHandover = { handoverId, state: "ROLLED_BACK", at: Date.now(), ...(typeof body.reason === "string" ? { reason: body.reason } : {}) };
      return respond(200, { ...snap(), state: "ROLLED_BACK", ...restored });
    }
    return respond(400, { error: "handover_operation_unknown" });
  };
  // Opt-in idle auto-handover (owner decision 1, default A = off): drift
  // stable for `stableMs`, drain complete, one attempt per installed digest.
  const maybeAutoHandover = async (snapshot: ReturnType<DriftSensor["snapshot"]>) => {
    if (!autoHandover.enabled || autoChecking || handedOver || gate.state !== "OPEN" || !snapshot.driftDetected ||
        (snapshot.stableForMs ?? 0) < autoHandover.stableMs || !snapshot.installedEntryDigest || autoAttempted.has(snapshot.installedEntryDigest)) return;
    if (!application || administration?.pause()) return;
    autoChecking = true;
    try {
      const drain = await application.quiesceDrain();
      if (!drain.complete) return;
      autoAttempted.add(snapshot.installedEntryDigest);
      const installedEntry = drift?.layout?.entrypoint;
      if (!installedEntry) return;
      const request = { installedEntry, runtimeBase: base };
      if (options.spawnAutoHandover) options.spawnAutoHandover(request);
      else {
        const { spawnDetachedCoordinator } = await import("./unmanaged-handover.js");
        spawnDetachedCoordinator({ entry: installedEntry, runtimeBase: base, stateDirectory, trigger: "auto", env: env as NodeJS.ProcessEnv });
      }
    } catch (error) {
      process.stderr.write(`h2a central: auto_handover_error: ${(error as Error).message}\n`);
    } finally { autoChecking = false; }
  };
  const handoverStatus = () => ({
    handoverProtocol: 1,
    handover: { ...gate.snapshot(), last: lastHandover ?? null },
    autoHandover: autoHandover.enabled,
    ...(drift ? drift.snapshot() : { installation: "unsupported", servedVersion: marker?.packageVersion ?? null, installedVersion: null,
      entryDigest: null, installedEntryDigest: null, driftDetected: false, checkedAt: null, stableForMs: null })
  });
  try {
    claim = await admitGeneration(authority, async (publicationEpoch: { bootId: string; counter: number }) => {
      plan = starterPlan({ installation, directory: stateDirectory, kind: options.automatic ? "auto-serve" : "explicit-serve", fallbackEntry: entrypoint,
        expectedReservation: options.successor });
      if (realpathSync(plan.entrypoint) !== realpathSync(entrypoint) &&
        !plan.manifest?.files.some((file: any) => file.path === relative(plan.imageRoot!, realpathSync(entrypoint)) && file.type === "file")) throw new Error("selected_entry_required");
      checkStartupReservation(stateDirectory, plan.entrypoint, identity);
      // An explicit serve may lift pause only before any committed transaction.
      const control = readState(join(stateDirectory, "component-control.json"), "componentControl");
      let initialTransactionState: string | undefined;
      if (control?.value.activeTransaction) {
        const tx = readState(join(stateDirectory, control.value.activeTransaction), "componentTransaction");
        initialTransactionState = tx?.value.state;
        if (tx && !["ABORTED", "READY"].includes(tx.value.state)) {
          if (!options.successor || tx.value.state !== "STARTING" ||
            options.successor.attempt !== tx.value.successorReservation.attempts ||
            digest(tx.value.successorReservation.candidateIdentity) !== digest(identity)) throw new Error("successor_reservation_required");
          if (pause?.value.paused) throw new Error("deferred_paused");
        }
      }
      if (pause?.value.paused && !options.automatic) replaceState(pausePath, { ...pause.value, revision: pause.value.revision + 1, paused: false }, "pause", pause);
      let endpoint = explicitEndpoint ? parseCentralMcpEndpoint(explicitEndpoint) : "http://127.0.0.1:1/mcp";
      const endpointUrl = new URL(endpoint);
      marker = { schemaVersion: 2, service: "h2a-mcp-central", namespaceId: authority.domain.namespaceId,
        stateDirectory, prefixId: authority.domain.prefixId, endpoint,
        endpointMode: explicitEndpoint ? "fixed" : "discovered", generation: randomUUID(), publicationEpoch,
        predecessorGeneration: options.successor ? plan.reservation.source.generation : null, root, uid: uid(), pid: process.pid, startedAt: new Date().toISOString(),
        processIdentity: identity, packageVersion: plan.selection?.packageVersion ?? currentCliVersion(), buildId: plan.selection?.buildId ?? "npm-unmanaged",
        manifestDigest: plan.selection?.manifestDigest ?? digest({ packageVersion: currentCliVersion(), entry: physicalPrefix }),
        protocol: 2, handoverProtocol: 1, handoverCapabilities: { managedImage: Boolean(installation),
          endpointPinned: Boolean(explicitEndpoint), restrictions: [...(installation ? [] : ["unmanaged_image"]), "store_writer_set_unknown"],
          primitives: ["describe", "inventory", "reserve", "barrier", "renew", "freeze", "checkpoint", "drain-status", "abort", "retire", "commit-stop", "stop-status"],
          attachTransfer: false, liveCoordinator: false }, mcpProtocolVersions: ["2025-06-18"],
        descriptorDigest: digest({ tools: [] }), contractDigest: digest({ tools: [] }), state: "ready",
        token: randomUUID(), authKeyReference: authority.authKeyReference };
      const browserEndpoints = options.precheck ? [] : await readBrowserEndpoints(centralConfigPath(env)).catch(() => {
        process.stderr.write("h2a central: invalid browser configuration; browser tools disabled\n");
        return [];
      });
      // Explicit and supervised serve can enter without a parent-built daemon
      // environment. Set it once before serving, including in-process Vibe.
      const path = completeDaemonPath(env, installedPrefix && join(installedPrefix, "bin"));
      if (env === process.env && path !== env.PATH) process.env.PATH = path;
      application = createCentralApp(root, () => sharedStore, endpoint, marker.generation, () => administration, () => participants, {
        precheck: options.precheck,
        ...(browserEndpoints.length ? { browserDriver: new BrowserDriver(browserEndpoints, root, () => endpoint) } : {}),
        env: path === env.PATH ? env : { ...env, PATH: path },
        endpointPinned: Boolean(explicitEndpoint), managedImage: Boolean(installation),
        idleTimeoutMs: options.idleTimeoutMs ?? 60_000, sessionLeaseMs: options.sessionLeaseMs ?? 90_000,
        maxAttachments: plan.manifest?.maxAttachments ?? 256,
        ...(options.runExecutor ? { runExecutor: options.runExecutor } : {}),
        ...(options.focusBuild ? { focusBuild: options.focusBuild } : {}),
        ...(registry ? { registry } : {}),
        ...(options.clock ? { clock: options.clock } : {}),
        // Read lazily: authentication is created below, after the app, but the
        // sweep only consults this once the server is ready to serve anyway.
        pendingHandshake: () => authentication?.hasLiveChallenges() ?? false,
        probeState: () => ({ gate: gate.state, authSlots: { used: authentication!.sequences.size, limit: authentication!.capacity } }),
        ...(options.unmanagedHandover === false ? {} : { handover: { gate, handle: handleHandover, status: handoverStatus } }),
        requestStop() { setImmediate(() => void stopServer()); }
      });
      const auth = new ConnectionAuthentication(marker, authority.rootKey);
      authentication = auth;
      (auth as any).ready = false;
      const getHealth = () => ({
        state: (auth as any).ready ? "ready" : "starting",
        ledgerMigrationComplete: options.precheck ? true : Boolean(participants?.ledger.ledgerMigrationComplete)
      });
      httpServer = createAuthenticatedServer(auth, application.app.fetch, getHealth);
      httpServer.listen(explicitEndpoint ? Number(endpointUrl.port) : 0, endpointUrl.hostname.replace(/^\[|\]$/g, ""));
      if (!httpServer.listening) await once(httpServer, "listening");
      const address = httpServer.address();
      if (!address || typeof address === "string") throw new Error("listener_address_unknown");
      endpointUrl.port = String(address.port); marker.endpoint = endpoint = endpointUrl.href;
      // Writer and catalogue are ready before durable marker publication.
      mkdirSync(root, { recursive: true, mode: 0o700 });
      if (!options.precheck) {
        participants = await Participants.createAsync({ root, directory: stateDirectory, marker, writerProof: options.writerProof, authenticationKey: authority.rootKey });
        // The admission preclaim has already proved any previous owner dead.
        // A committed old writer gate is reopened only by this new authority.
        if (participants.writerControl().gate !== 'OPEN') {
          await updateWriterControlAsync(root, { gate: 'OPEN', handoverId: null });
        }
      }
      sharedStore = createLocalStore({
        root, initialize: false, readOnly: Boolean(options.precheck), alwaysEmitConsentBudget: true,
        deferConsentHistoryVerification: true,
        centralEventLoopMaxSyncWaitMs: 25
      });
      if (!options.precheck) captureLegacyClaimCutoff(root);
      const catalogServer = createMcpServer({ root, store: sharedStore });
      if (registry) {
        const { configureMcpServerRegistry } = await import("../registry/sentropic-daemon.js");
        await configureMcpServerRegistry(catalogServer, { view: "combined", root, ...registry });
      }
      const catalogue = JSON.parse(JSON.stringify(catalogServer.listTools())) as ReturnType<McpServer["listTools"]>;
      if (registry) selectedCatalogue = catalogue;
      catalogServer.notifications.stop();
      const described = describeCatalogue(catalogue);
      marker.descriptorDigest = described.descriptorDigest;
      marker.contractDigest = described.contractDigest;
      marker.mcpProtocolVersions = described.protocolVersions;
      const nowControl = readState(join(stateDirectory, "component-control.json"), "componentControl");
      if (nowControl) replaceState(join(stateDirectory, "component-control.json"), { ...nowControl.value, revision: nowControl.value.revision + 1,
        sourceGeneration: marker.generation, ownerIdentity: identity, ownerState: "ACTIVE",
        operatorStopCommitted: false, operatorStopped: false }, "componentControl", nowControl);
      const liveSource = installation && participants ? new PassiveLiveSource({ installation, marker, markerPath, rootKey: authority.rootKey, participants }) : undefined;
      administration = new ColdAdministration({ directory: stateDirectory, marker, inventory: application.inventory, drain: application.drain,
        initialTransactionState,
        ...(liveSource ? { liveSource } : {}),
        ...(installation ? { pinDirectory: join(installation.managedRoot, "state", "pins") } : {}),
        verifyAuthority: (_operation: string, tx: any) => {
          if (!claim) throw new Error("readiness_unavailable");
          if (!liveSource?.verifyAuthority(tx)) compareMarker(markerPath, claim);
        },
        ...(participants ? {
          withMutationLock: (fn: () => unknown) => participants!.registry.withLock(fn, { bothLocks: true }),
          withMutationLockAsync: (fn: () => unknown, opts?: { nonBlocking?: boolean; timeoutMs?: number }) =>
            participants!.registry.withLockAsync(fn, { ...opts, bothLocks: true }),
          reconcileParticipants: (tx: any) => participants!.reconcileTransaction(tx),
          assertEligible: () => participants!.assertEligible(),
          barrier: (tx: any) => participants!.barrier(tx.handoverId),
          abort: (tx: any) => participants!.abort(tx.handoverId),
          freeze: (_payload: any, tx: any) => participants!.freeze(tx.handoverId),
          checkpoint: (_payload: any, tx: any) => participants!.checkpoint(tx.handoverId),
          commit: () => participants!.commit()
        } : {}),
        ...(installation && !options.precheck ? {
          authorizeTarget: (target: any, epoch: number) => verifyTarget(installation, target, epoch),
          verifyEntry: (phase: string) => checkManagedEntry(installation, managedEntry, phase),
          verifyPrecheck: (evidence: string, target: any) => verifyPrecheckEvidence(stateDirectory, evidence, target,
            resolveSelectedEntry(installation).selection.selectionEpoch)
        } : {}),
        close() { setImmediate(() => void stopServer()); } });
      if (participants) participants.registry.onIndeterminate = () => { administration!.indeterminate = true; };
      await options.beforeExclusiveMarkerPublish?.();
      await options.afterMarkerClaim?.();
      return marker;
    }, (published: NonNullable<ReturnType<typeof readMarkerObservation>>) => {
      claim = published;
      if (options.successor && plan.transactionPath) readySuccessor(plan.transactionPath, options.successor, identity);
      markStartupReady(stateDirectory, identity);
      application!.ready(selectedCatalogue);
      (authentication as any).ready = true;
      if (!options.precheck) {
        // Storm 4: a central that was SIGKILLed leaves identity workers behind,
        // each holding a V8 heap in a scope nothing will ever tear down. Reap
        // them here, once the marker is ours — and ONLY them: never a scope,
        // never a process that is not an h2a identity worker of a dead central
        // (agent lanes live in central scopes; stopping one would SIGKILL them).
        try {
          const outcome = (options.reapOrphanIdentityWorkers ?? reapOrphanIdentityWorkers)({
            log: (line) => {
              try { process.stderr.write(`h2a central: ${line}\n`); } catch { /* diagnostics only */ }
            }
          });
          if (outcome.reaped.length > 0) {
            try { process.stderr.write(`h2a central: reaped ${outcome.reaped.length} orphaned identity worker(s) of dead centrals: ${outcome.reaped.join(", ")}\n`); } catch { /* diagnostics only */ }
          }
        } catch (error) {
          // Never fatal: a failed cleanup must not stop a central from serving.
          try { process.stderr.write(`h2a central: identity worker reap failed: ${(error as Error)?.message ?? String(error)}\n`); } catch { /* diagnostics only */ }
        }
        const pollFromEnv = Number(env.H2A_CENTRAL_DRIFT_POLL_MS);
        drift = new DriftSensor({ entry: entrypoint, servedVersion: marker.packageVersion,
          pollMs: options.driftPollMs ?? (Number.isSafeInteger(pollFromEnv) && pollFromEnv >= 100 ? pollFromEnv : 30_000),
          onObserve: (snapshot: ReturnType<DriftSensor["snapshot"]>) => { void maybeAutoHandover(snapshot); } }).start();
      }
    }, {
      evictUnresponsive: true,
      startupCandidate: Boolean(options.automatic || options.handoverFrom),
      ...(options.handoverFrom ? { handoverFrom: options.handoverFrom } : {}),
      ...(options.probeOptions ? { probeOptions: options.probeOptions } : {}),
      ...(options.evictionOptions ? { evictionOptions: options.evictionOptions } : {})
    });
  } catch (error) {
    if (httpServer) { httpServer.closeAllConnections(); await new Promise<void>(resolve => httpServer!.close(() => resolve())); }
    await application?.close();
    if (claim) removeMarker(markerPath, claim);
    if ((error as Error)?.message === "owner_alive") {
      const fresh = readMarkerObservation(markerPath);
      if (fresh) {
        return reuseCompatibleMarker(fresh.value);
      }
    }
    throw error;
  }
  let stopping: Promise<void> | undefined;
  stopServer = () => {
    stopping ??= (async () => {
      try {
        participants?.ledger.stopMigration?.();
        drift?.stop();
        if (standbyTimer) clearTimeout(standbyTimer);
        // A stop that is not a committed swap reopens held work as refusals.
        if (gate.state !== "OPEN" && gate.state !== "COMMITTED") gate.commit(null);
        if (handedOver) {
          await application!.close();
          // Give held and late requests the full drain window after teardown
          // to receive authenticated not_started refusals before sockets close.
          const quiet = performance.now() + 2_000;
          while ((gate.held() > 0 || application!.inFlight() > 0) && performance.now() < quiet) await sleep(25);
          httpServer!.closeIdleConnections();
          await sleep(50);
        } else {
          // Keep attachments and sockets alive while admitted calls finish and
          // pre-challenged clients receive signed non-admission refusals.
          application!.beginClose();
          (authentication as any).ready = false;
          const drainBusy = () => gate.held() > 0 || application!.inFlight() > 0 ||
            httpServer!.inFlightResponses() > 0 || httpServer!.pendingChallenges() > 0;
          const quiet = performance.now() + 5_000;
          let hadInFlight = drainBusy();
          while (drainBusy() && performance.now() < quiet) await sleep(15);
          httpServer!.closeIdleConnections();
          await application!.close();
          if (drainBusy()) hadInFlight = true;
          while (drainBusy() && performance.now() < quiet) await sleep(15);
          if (hadInFlight) {
            httpServer!.closeIdleConnections();
            await sleep(50);
          }
        }
        httpServer!.closeAllConnections();
        await new Promise<void>((resolve, reject) => httpServer!.close(error => error ? reject(error) : resolve()));
        let drained: { calls: number; children: number; briefs: number; callbacks: number; effects: number } | undefined;
        try {
          if (participants) {
            await participants.flushPendingFinishesAsync({ nonBlocking: true });
            drained = await participants.drainAsync({ timeoutMs: 1000 });
          } else {
            drained = application!.drain();
          }
        } catch (error) {
          if (!isLockUnavailableError(error)) {
            process.stderr.write(`h2a central: stop_drain_error: ${error instanceof Error ? error.message : String(error)}\n`);
          }
        }
        if (drained && ['calls', 'children', 'briefs', 'callbacks', 'effects'].every(k => drained[k as keyof typeof drained] === 0)) recordGenerationEnd(authentication!.marker, authority.rootKey);
        const retiring = administration?.transaction()?.value;
        // After a committed unmanaged swap the marker belongs to the successor.
        if (claim && !handedOver && !(retiring?.mode === 'live-transfer' && retiring.state === 'RETIRED')) removeMarker(markerPath, claim);
        const closeOwnControl = () => {
          const stoppedControl = administration!.control()!;
          if (stoppedControl.value.sourceGeneration !== marker.generation ||
              digest(stoppedControl.value.ownerIdentity) !== digest(identity)) return;
          replaceState(join(stateDirectory, "component-control.json"), {
            ...stoppedControl.value, revision: stoppedControl.value.revision + 1, ownerState: "CLOSED",
            operatorStopped: stoppedControl.value.operatorStopCommitted }, "componentControl", stoppedControl);
        };
        try {
          if (participants) await participants.registry.withLockAsync(closeOwnControl);
          else closeOwnControl();
        } catch (error) {
          process.stderr.write(`h2a central: stop_control_error: ${error instanceof Error ? error.message : String(error)}\n`);
        }
        const transaction = administration?.transaction();
        if (transaction?.value.state === "STOP_COMMITTED") {
          const control = administration!.control()!.value;
          replaceState(join(stateDirectory, control.activeTransaction!), { ...transaction.value,
            revision: transaction.value.revision + 1, state: "STOPPED" }, "componentTransaction", transaction);
        }
      } finally { finish(); }
    })();
    return stopping;
  };
  return { kind: "started", endpoint: marker.endpoint, generation: marker.generation, markerPath, closed, stop: stopServer,
    handoverCommitted: () => handedOver,
    progress: () => application!.progress(),
    // Test-only hook (injected-clock suites): lets B-1 indeterminate/pause
    // tests observe and set the in-memory flags without touching prod paths.
    __test: { administration: () => administration, participants: () => participants } } as unknown as
    { kind: "started"; endpoint: string; generation: string; markerPath: string; closed: Promise<void>; stop: () => Promise<void>;
      progress: () => CentralProgressSnapshot };
}
