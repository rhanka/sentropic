import { HANDOVER_CALL_CANCELLED, type WaitFor } from "../central-call-drain.js";
import { REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS } from "../remote-agent/runner-session.js";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

import { H2A_ATTESTER_COMPREHENSION_RIGHT } from "../../authority.js";
import { computeHash } from "../../canonical.js";
import {
  H2A_COMPREHENSION_ATTESTATION_BODY_KIND,
  buildComprehensionAttestation,
  canAttestComprehension,
  isComprehensionAttestation
} from "../../comprehension-attestation.js";
import { H2A_DECLARATION_INTERET_BODY_KIND } from "../../conflit-interet.js";
import { createEnvelope, signEnvelope } from "../../envelope.js";
import { slugify, type H2AWorkspaceRef } from "../../identity.js";
import type { H2AJournalPayload } from "../../journal.js";
import { nhiTrustBundle } from "../../nhi-export.js";
import {
  auditNhiPosture,
  nhiAttestationEnvelope,
  nhiInventory
} from "../../nhi.js";
import { effectiveOrgInstances } from "../../org.js";
import {
  H2A_ACTIVITY_WINDOW_DEFAULT_MS,
  H2A_SESSION_NOTIFICATION_TOPICS,
  H2A_SESSION_STATES,
  deriveConnectionConfidence,
  type H2AConnectionConfidence,
  type H2ASession,
  type H2ASessionInterests,
  type H2ASessionNotificationTopic,
  type H2ASessionState
} from "../../session.js";
import { signCanonical } from "../../signature.js";
import {
  H2A_ROLES,
  type H2AActorRegistration,
  type H2AActorRef,
  type H2AEnvelope,
  type H2ANegotiationRecord,
  type H2ARole
} from "../../types.js";

import {
  listBlockages,
  raiseBlockage,
  resolveBlockage
} from "../blockage/registry.js";
import { conductorFor, conductorRootForPath, uniqueConductorPath } from "../governance/conductor.js";
import { grantConductorSeat, revokeConductorSeat } from "../governance/operator-seat-grant.js";
import { durableWorkspaceId, resolveLocalRepoBinding, resolveLocalWorkspace, resolveLocalWorkspaceAsync } from "../identity/workspace-id.js";
import { readTrustMachineId, safeRealpath } from "../onboarding-core.js";
import { appendDurable } from "../identity/durable.js";
import { claimJournal, normalizeGitCommonDir, RECONCILE_SWITCH_PREFIX, rowMatchesGitCommonDir } from "../governance/claims.js";
import {
  conductorLaunchCheck,
  conductorLaunchCheckAsync,
  runTrackActivityAsync,
  type ConductorLaunchCheckOpts
} from "../governance/launch-check.js";
import { observeProcess } from "../handover/admission.js";
import { canonicalAddress, isHostQualifiedAddress, listPresence, resolveRecipient, writePresence } from "../local-files/index.js";
import { hasLivePresenceOwner, SessionSealRetryError, withGovernanceLock } from "../local-files/presence.js";
import { createLocalStore } from "../local-files/store.js";
import type { LocalStore } from "../local-files/store.js";
import { H2ASendError, messageBackend, sendMessage, type H2ASendSigner, type H2AMessageBackend } from "../send.js";
import { mainRootMessage } from "../trust/main-root-message.js";
import { BACKGROUND_REMEDY, CHILD_MARKERS } from "../trust/role-proof.js";
import type { H2aClusterMeshMessaging } from "../cluster-mesh-messaging.js";
import { lastSpawnRequestAt, recordSpawnRequest, spawnAllowed } from "../governance/spawns.js";
import { gatherNhiSnapshot } from "../nhi.js";
import { agentVersion } from "../version/agent-version.js";
import type { SessionRegistry } from "./sessions.js";
import type { DiscoveryPager } from "./discovery-pagination.js";
import type { McpTransportResult } from "./server.js";
import { GOVERNANCE_MUTATION_LOCK_WAIT_MS, MutationLockUnavailableError, mutationLockAsync, withWriterMutation, writerDirectory } from "../handover/mutation.js";
import { LockTimeoutError, lockTimeoutMessage, withLockSync } from "../local-files/locks.js";
import { runRemoteControlVerb, runRemoteControlVerbAsync } from "../remote-agent/service.js";
import { resolveNodeKeyDir } from "../remote-agent/keyring.js";
import { remoteLinkGate } from "../remote-agent/link-port.js";
import {
  captureDetachedRunnerStopTarget,
  reachDetachedRunnerOff,
  reachDetachedRunnerStatus,
  reachDetachedRunnerStop
} from "../remote-agent/runner-verbs.js";
import {
  createObjectiveLoop,
  declareObjectiveLoopDone,
  joinObjectiveLoop,
  listLoopEvents,
  listObjectiveLoops,
  readObjectiveLoop,
  reportObjectiveLoop,
  stopObjectiveLoop,
  validateLoopLaunchSpec,
  type H2ALoopAgent,
  type H2ALoopLaunchSpec
} from "../loop/index.js";

export interface McpToolResult {
  [key: string]: unknown;
}

export interface McpErrorResult {
  error: string;
  code?: string;
  retryable?: boolean;
}

const ESCALATION_CHANNELS = new Set(["advise", "decide", "alert"]);

function safeError(reason: unknown): McpErrorResult {
  if (reason instanceof SessionSealRetryError) {
    return { error: reason.message, code: reason.code, retryable: reason.retryable };
  }
  if (reason instanceof LockTimeoutError) {
    return { error: lockTimeoutMessage(reason), code: "lock_timeout", retryable: true };
  }
  if (
    reason instanceof MutationLockUnavailableError ||
    (reason as { code?: string } | undefined)?.code === "mutation_lock_unavailable"
  ) {
    const lock = reason as { holder?: unknown; holderAgeMs?: unknown; source?: unknown };
    return {
      error: reason instanceof Error ? reason.message : String(reason),
      code: "mutation_lock_unavailable",
      retryable: true,
      ...(lock.holder != null ? { holder: lock.holder } : {}),
      ...(lock.holderAgeMs != null ? { holderAgeMs: lock.holderAgeMs } : {}),
      ...(lock.source != null ? { source: lock.source } : {})
    };
  }
  if (reason instanceof Error) return { error: reason.message };
  return { error: String(reason) };
}

function nowIso(): string {
  return new Date().toISOString();
}

export function handleRegisterInstance(
  store: LocalStore,
  args: { registration?: H2AActorRegistration } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.registration !== "object" || args.registration === null) {
    return { error: "h2a_register_instance: missing 'registration' object" };
  }
  if (store.findInstance(args.registration.id)) {
    return { error: `Instance already registered: ${args.registration.id}` };
  }
  try {
    store.registerInstance(args.registration);
    return { ok: true, instance: args.registration.id };
  } catch (err) {
    return safeError(err);
  }
}

// ---------------------------------------------------------------------------
// WP-F (presence-honesty): connection-confidence helpers — ADVISORY surfacing
// only; nothing here gates routing (that change is parked).
// ---------------------------------------------------------------------------

/** Clock-skew margin (ms) for a mirrored session's cross-machine timestamp. */
const ACTIVITY_SKEW_MARGIN_MS = 120_000;

/** Activity window (ms): `H2A_ACTIVITY_WINDOW_MS` env override, else the default. */
function activityWindowMs(): number {
  const raw = process.env.H2A_ACTIVITY_WINDOW_MS;
  if (raw !== undefined) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return H2A_ACTIVITY_WINDOW_DEFAULT_MS;
}

/** Confidence of one session, adding a skew margin for mirrored records. */
function confidenceOf(session: H2ASession, now: number): H2AConnectionConfidence {
  return deriveConnectionConfidence(session, {
    now,
    activityWindowMs: activityWindowMs(),
    ...(session.mirroredAt ? { skewMarginMs: ACTIVITY_SKEW_MARGIN_MS } : {})
  });
}

/** Best confidence across sessions: active > idle-uncertain > unknown. */
function bestConfidence(
  sessions: readonly H2ASession[],
  now: number
): H2AConnectionConfidence | undefined {
  if (sessions.length === 0) return undefined;
  const set = new Set(sessions.map((s) => confidenceOf(s, now)));
  if (set.has("active")) return "active";
  if (set.has("idle-uncertain")) return "idle-uncertain";
  return "unknown";
}

/**
 * L1: bounded, paginated discovery. With a `pager` (always supplied by the live
 * server) the result is the 200-most-recent page (default), a byte-budgeted page,
 * or a typed error result (`isError:true`, JSON body). Without a pager — a legacy
 * in-process direct call — it falls back to the historical exhaustive result so
 * unit tests that never construct a server keep working.
 */
export function handleDiscoverInstances(
  store: LocalStore,
  args: { role?: string; scope?: string; limit?: number; cursor?: string } | undefined,
  pager?: DiscoveryPager
): McpToolResult | McpErrorResult | McpTransportResult {
  if (pager) {
    const outcome = pager.discover(args);
    // Spread into an object literal so the concrete page type satisfies the
    // index-signature McpToolResult; `.instances` stays readable in-process.
    if (outcome.kind === "page") return { ...outcome.page };
    const { code, message, data } = outcome.error;
    return {
      content: [
        { type: "text", text: JSON.stringify({ code, message, ...(data ?? {}) }) }
      ],
      isError: true
    };
  }
  try {
    let instances = store.listInstances();
    // DEC-110: gate discovery on the effective org view (registration ∪
    // provisioned membership grants), matching the CLI `discover` verb.
    const effective = effectiveOrgInstances(instances, store.listOrgMembership());
    const effByInstance = new Map(effective.map((e) => [e.instance, e]));
    if (args?.role) {
      const wanted = args.role;
      instances = instances.filter((reg) => effByInstance.get(reg.instance)?.roles.includes(wanted));
    }
    if (args?.scope) {
      const wanted = args.scope;
      instances = instances.filter((reg) => effByInstance.get(reg.instance)?.scopes.includes(wanted));
    }
    return { instances };
  } catch (err) {
    return safeError(err);
  }
}

export function handleInbox(
  store: LocalStore,
  args:
    | {
        action?: "read" | "put" | "pop";
        instance?: string;
        envelope?: H2AEnvelope;
        envelopeId?: string;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_inbox: missing 'instance'" };
  }
  try {
    switch (args.action) {
      case "read": {
        const liveSessions = listPresence(store.paths.root);
        const registeredIds = store.listInstances().map((i) => i.instance ?? i.id);
        const resolution = resolveRecipient({
          target: args.instance,
          liveInstances: liveSessions,
          registeredInstances: registeredIds,
          operation: "read"
        });
        if (resolution.kind === "list") {
          return { candidates: resolution.candidates, reason: resolution.reason };
        }
        if (resolution.kind === "refuse") {
          return {
            error: resolution.reason,
            ...(resolution.candidates ? { candidates: resolution.candidates } : {})
          };
        }
        const recipient =
          resolution.kind === "deliver-resolved" ? resolution.recipient : args.instance;
        return { envelopes: store.readInbox(recipient) };
      }
      case "put": {
        if (!args.envelope) return { error: "h2a_inbox put: missing 'envelope'" };
        // WP-2/DOC-03: resolve-before-send legibility gate. A human display
        // name may become only the recorded full instance, never an inbox key.
        let recipient = args.instance;
        let resolution: ReturnType<typeof resolveRecipient>;
        {
          const liveSessions = listPresence(store.paths.root);
          const registeredIds = store.listInstances().map((i) => i.instance ?? i.id);
          resolution = resolveRecipient({
            target: args.instance,
            liveInstances: liveSessions,
            registeredInstances: registeredIds
          });
          if (resolution.kind === "refuse") {
            return {
              error: resolution.reason,
              ...(resolution.candidates ? { candidates: resolution.candidates } : {})
            };
          }
          if (resolution.kind === "deliver-resolved") {
            recipient = resolution.recipient;
          }
        }
        if (!isHostQualifiedAddress(recipient)) {
          return {
            error: `h2a: recipient "${args.instance}" is not host-qualified — address it as <host>:<label> (e.g. claude:${String(args.instance).replace(/^:+/, "") || "agent"}). A bare label is ambiguous (the same label can exist on several hosts) and routes to an orphan inbox nobody reads. Resolve the exact peer via discover.`
          };
        }
        store.putInboxMessage(recipient, args.envelope);
        // Bug-2 backstop: report whether the recipient actually has a fresh
        // session. The write always succeeds (a dormant deposit-for-wake is
        // legitimate), but the caller must know live vs dormant rather than
        // assuming delivery. Exact-instance match — a live agent is addressed by
        // its full perennial id; the bare channel/alias form reads as dormant.
        const allFresh = listPresence(store.paths.root);
        const matchingFresh = allFresh.filter(
          (s) => canonicalAddress(s.instance) === canonicalAddress(recipient)
        );
        const freshSessions = matchingFresh.length;
        // WP-F: honest at-send connection confidence for the recipient —
        // recipientLive is heartbeat-based (which the keepalive prober can also
        // refresh); recipientConfidence reflects ACTUAL MCP-channel traffic, so
        // an "idle-uncertain" recipient may be silently disconnected even while
        // recipientLive is true. Advisory — the put still delivers (dormant
        // deposit-for-wake stays legitimate).
        const recipientConfidence = bestConfidence(matchingFresh, Date.now());
        return {
          ok: true,
          envelopeId: args.envelope.id,
          recipientLive: freshSessions > 0,
          freshSessions,
          ...(recipientConfidence ? { recipientConfidence } : {}),
          resolution: resolution.kind,
          ...(resolution.kind === "deliver-hint" ? { liveCandidate: resolution.liveCandidate, reason: resolution.reason } : {}),
          ...(resolution.kind === "deliver-resolved" ? { recipient: resolution.recipient, reason: resolution.reason } : {}),
          ...(resolution.kind === "deliver-dormant" ? { reason: resolution.reason, dormant: true } : {})
        };
      }
      case "pop": {
        if (typeof args.envelopeId !== "string" || args.envelopeId.length === 0) {
          return { error: "h2a_inbox pop: missing 'envelopeId'" };
        }
        const liveSessions = listPresence(store.paths.root);
        const registeredIds = store.listInstances().map((i) => i.instance ?? i.id);
        const resolution = resolveRecipient({
          target: args.instance,
          liveInstances: liveSessions,
          registeredInstances: registeredIds,
          operation: "read"
        });
        if (resolution.kind === "refuse") {
          return {
            error: resolution.reason,
            ...(resolution.candidates ? { candidates: resolution.candidates } : {})
          };
        }
        const recipient =
          resolution.kind === "deliver-resolved" ? resolution.recipient : args.instance;
        const envelope = store.popInboxMessage(recipient, args.envelopeId);
        if (!envelope) {
          return { error: `h2a_inbox pop: no envelope ${args.envelopeId} for ${args.instance}` };
        }
        return { envelope };
      }
      default:
        return {
          error: `h2a_inbox: unknown action '${String(args.action)}', expected read|put|pop`
        };
    }
  } catch (err) {
    return safeError(err);
  }
}

export function handleSend(
  store: LocalStore,
  signer: H2ASendSigner | undefined,
  args: { to?: unknown; message?: unknown; backend?: unknown } | undefined,
  options: { backend?: H2AMessageBackend; clusterMesh?: H2aClusterMeshMessaging; timeoutMs?: number } = {}
): McpToolResult | McpErrorResult | Promise<McpToolResult | McpErrorResult> {
  if (!signer) {
    return { error: "h2a_send: unavailable without a trusted auto-open signing identity" };
  }
  if (!args || typeof args.to !== "string" || typeof args.message !== "string") {
    return { error: "h2a_send: 'to' and 'message' strings are required" };
  }
  const unknown = Object.keys(args).filter((key) => key !== "to" && key !== "message" && key !== "backend");
  if (unknown.length > 0) {
    return { error: `h2a_send: unsupported argument(s): ${unknown.join(", ")}` };
  }
  const sendError = (error: unknown) => error instanceof H2ASendError
    ? { error: error.message, code: error.code, retryable: error.retryable }
    : safeError(error);
  try {
    const result = sendMessage({
      store, to: args.to, message: args.message, signer,
      backend: messageBackend(args.backend === undefined ? options.backend : args.backend),
      clusterMesh: options.clusterMesh, requireLive: true, timeoutMs: options.timeoutMs
    });
    return result instanceof Promise ? result.then((value) => ({ ...value })).catch(sendError) : { ...result };
  } catch (error) {
    return sendError(error);
  }
}

export function handleAppendJournal(
  store: LocalStore,
  args: { negotiationId?: string; payload?: H2AJournalPayload<unknown> } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_append_journal: missing 'negotiationId'" };
  }
  if (!args.payload || typeof args.payload !== "object") {
    return { error: "h2a_append_journal: missing 'payload'" };
  }
  try {
    const entry = store.appendNegotiationEvent(args.negotiationId, args.payload);
    return { entry };
  } catch (err) {
    return safeError(err);
  }
}

export function handleOpenNegotiation(
  store: LocalStore,
  args: { record?: H2ANegotiationRecord } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.record !== "object" || args.record === null) {
    return { error: "h2a_open_negotiation: missing 'record' object" };
  }
  try {
    const persisted = store.openNegotiation(args.record);
    return { record: persisted };
  } catch (err) {
    return safeError(err);
  }
}

interface OfferLikeArgs {
  negotiationId?: string;
  instance?: string;
  artifact?: unknown;
  eventId?: string;
  causationId?: string;
  correlationId?: string;
}

/**
 * Resolve causation/correlation for an MCP-driven journal append, mirroring
 * the CLI semantics (DEC-033): explicit args always win, otherwise inherit
 * from the previous journal entry — `causationId` defaults to the previous
 * entry's `id`, `correlationId` is propagated as-is.
 */
function resolveChain(
  store: LocalStore,
  negotiationId: string,
  explicit: { causationId?: string; correlationId?: string }
): { causationId?: string; correlationId?: string } {
  const entries = store.readNegotiationJournal(negotiationId);
  const previous = entries[entries.length - 1] as
    | { id: string; correlationId?: string }
    | undefined;
  const out: { causationId?: string; correlationId?: string } = {};
  if (explicit.causationId) {
    out.causationId = explicit.causationId;
  } else if (previous) {
    out.causationId = previous.id;
  }
  if (explicit.correlationId) {
    out.correlationId = explicit.correlationId;
  } else if (previous && previous.correlationId !== undefined) {
    out.correlationId = previous.correlationId;
  }
  return out;
}

function handleOfferLike(
  store: LocalStore,
  toolName: "h2a_offer" | "h2a_counteroffer",
  args: OfferLikeArgs | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: `${toolName}: missing 'negotiationId'` };
  }
  if (typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: `${toolName}: missing 'instance'` };
  }
  if (args.artifact === undefined) {
    return { error: `${toolName}: missing 'artifact'` };
  }
  const record = store.readNegotiation(args.negotiationId);
  if (!record) {
    return { error: `${toolName}: negotiation ${args.negotiationId} not found` };
  }
  const type = toolName === "h2a_offer" ? "propose" : "counter";
  const chain = resolveChain(store, args.negotiationId, {
    causationId: args.causationId,
    correlationId: args.correlationId
  });
  const payload: H2AJournalPayload<{ artifact: unknown }> = {
    id: args.eventId ?? `evt-${type}-${Date.now().toString(36)}`,
    type,
    actor: { instance: args.instance, role: "CONDUCTOR", scope: record.scope },
    body: { artifact: args.artifact },
    createdAt: nowIso(),
    ...chain
  };
  try {
    const entry = store.appendNegotiationEvent(args.negotiationId, payload);
    return { entry };
  } catch (err) {
    return safeError(err);
  }
}

export function handleOffer(
  store: LocalStore,
  args: OfferLikeArgs | undefined
): McpToolResult | McpErrorResult {
  return handleOfferLike(store, "h2a_offer", args);
}

export function handleCounteroffer(
  store: LocalStore,
  args: OfferLikeArgs | undefined
): McpToolResult | McpErrorResult {
  return handleOfferLike(store, "h2a_counteroffer", args);
}

export function handleSign(
  store: LocalStore,
  args:
    | {
        negotiationId?: string;
        instance?: string;
        artifact?: unknown;
        privateKeyPem?: string;
        eventId?: string;
        causationId?: string;
        correlationId?: string;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_sign: missing 'negotiationId'" };
  }
  if (typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_sign: missing 'instance'" };
  }
  if (args.artifact === undefined) {
    return { error: "h2a_sign: missing 'artifact'" };
  }
  if (typeof args.privateKeyPem !== "string" || args.privateKeyPem.length === 0) {
    return { error: "h2a_sign: missing 'privateKeyPem'" };
  }
  const record = store.readNegotiation(args.negotiationId);
  if (!record) {
    return { error: `h2a_sign: negotiation ${args.negotiationId} not found` };
  }
  try {
    const artifactHash = computeHash(args.artifact);
    const signature = signCanonical(
      { artifactHash },
      { by: args.instance, privateKeyPem: args.privateKeyPem }
    );
    const chain = resolveChain(store, args.negotiationId, {
      causationId: args.causationId,
      correlationId: args.correlationId
    });
    const payload: H2AJournalPayload<{
      kind: "signature";
      artifactHash: string;
      signature: typeof signature;
    }> = {
      id: args.eventId ?? `evt-sign-${Date.now().toString(36)}`,
      type: "event",
      actor: { instance: args.instance, role: "CONDUCTOR", scope: record.scope },
      body: { kind: "signature", artifactHash, signature },
      createdAt: nowIso(),
      ...chain
    };
    const entry = store.appendNegotiationEvent(args.negotiationId, payload);
    return { entry };
  } catch (err) {
    return safeError(err);
  }
}

export function handleStabilize(
  store: LocalStore,
  args: { negotiationId?: string; eventId?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_stabilize: missing 'negotiationId'" };
  }
  try {
    const result = store.stabilizeNegotiation(args.negotiationId, { eventId: args.eventId });
    return {
      record: result.record,
      artifactHash: result.artifactHash,
      signers: result.signers,
      artifactPath: result.artifactPath,
      advisoryEvents: result.advisoryEvents.map((entry) => ({
        id: entry.id,
        sequence: entry.sequence
      })),
      finalEvent: { id: result.finalEvent.id, sequence: result.finalEvent.sequence }
    };
  } catch (err) {
    return safeError(err);
  }
}

function findRegisteredInstance(
  store: LocalStore,
  instance: string
): H2AActorRegistration | undefined {
  return store.findInstance(instance) ?? store.listInstances().find((entry) => entry.instance === instance);
}

function roleFromArg(value: unknown): H2ARole | undefined {
  if (typeof value !== "string") return undefined;
  return H2A_ROLES.includes(value as H2ARole) ? (value as H2ARole) : undefined;
}

export function handleAttestComprehension(
  store: LocalStore,
  args:
    | {
        negotiationId?: string;
        instance?: string;
        dossier?: unknown;
        dossierHash?: string;
        privateKeyPem?: string;
        role?: string;
        scope?: string;
        eventId?: string;
        at?: string;
        causationId?: string;
        correlationId?: string;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_attest_comprehension: missing 'instance'" };
  }
  if (typeof args.privateKeyPem !== "string" || args.privateKeyPem.length === 0) {
    return { error: "h2a_attest_comprehension: missing 'privateKeyPem'" };
  }
  if (args.dossierHash === undefined && args.dossier === undefined) {
    return { error: "h2a_attest_comprehension: missing 'dossierHash' or 'dossier'" };
  }
  const registration = findRegisteredInstance(store, args.instance);
  if (!registration) {
    return { error: `h2a_attest_comprehension: instance ${args.instance} not registered` };
  }
  const record = args.negotiationId ? store.readNegotiation(args.negotiationId) : undefined;
  if (args.negotiationId && !record) {
    return { error: `h2a_attest_comprehension: negotiation ${args.negotiationId} not found` };
  }
  const role = args.role === undefined ? registration.roles[0] : roleFromArg(args.role);
  if (!role) {
    return { error: `h2a_attest_comprehension: unknown or missing role ${String(args.role ?? "")}` };
  }
  const scope = args.scope ?? record?.scope ?? registration.scopes[0];
  if (!scope) {
    return { error: `h2a_attest_comprehension: ${args.instance} has no scope` };
  }
  if (!canAttestComprehension(role, registration.capabilities)) {
    return {
      error: `h2a_attest_comprehension: role ${role} for ${args.instance} cannot attest comprehension; AGENTS require ${H2A_ATTESTER_COMPREHENSION_RIGHT}`
    };
  }

  try {
    const body = buildComprehensionAttestation({
      subject: args.instance,
      dossierHash: args.dossierHash ?? computeHash(args.dossier),
      ...(args.at ? { at: args.at } : {})
    });
    if (
      body.kind !== H2A_COMPREHENSION_ATTESTATION_BODY_KIND ||
      !isComprehensionAttestation(body)
    ) {
      return { error: "h2a_attest_comprehension: invalid comprehension-attestation body" };
    }
    const actor: H2AActorRef = { instance: args.instance, role, scope };
    const signature = signCanonical(body, { by: args.instance, privateKeyPem: args.privateKeyPem });
    if (args.negotiationId) {
      const chain = resolveChain(store, args.negotiationId, {
        causationId: args.causationId,
        correlationId: args.correlationId
      });
      const payload: H2AJournalPayload<typeof body> = {
        id: args.eventId ?? `evt-comprehension-${Date.now().toString(36)}`,
        type: "event",
        actor,
        body,
        signatures: [signature],
        createdAt: body.at,
        ...chain
      };
      const entry = store.appendNegotiationEvent(args.negotiationId, payload);
      return { entry };
    }
    const envelope = createEnvelope({
      id: args.eventId ?? `env-comprehension-${Date.now().toString(36)}`,
      type: "event",
      actor,
      body,
      signatures: [signature],
      createdAt: body.at
    });
    return { envelope };
  } catch (err) {
    return safeError(err);
  }
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return undefined;
  }
  return value.map((item) => item.trim()).filter((item) => item.length > 0);
}

export function handleDeclareConflitInteret(
  store: LocalStore,
  args:
    | {
        negotiationId?: string;
        instance?: string;
        interets?: unknown;
        bindings?: unknown;
        masqueImpactCollectif?: boolean;
        eventId?: string;
        at?: string;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_declare_conflit_interet: missing 'negotiationId'" };
  }
  if (typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_declare_conflit_interet: missing 'instance'" };
  }
  const interets = stringList(args.interets);
  if (!interets || interets.length === 0) {
    return { error: "h2a_declare_conflit_interet: 'interets' must be a non-empty string array" };
  }
  const bindings = args.bindings === undefined ? [] : stringList(args.bindings);
  if (bindings === undefined) {
    return { error: "h2a_declare_conflit_interet: 'bindings' must be a string array when provided" };
  }
  try {
    const entry = store.declareConflitInteret(
      args.negotiationId,
      {
        kind: H2A_DECLARATION_INTERET_BODY_KIND,
        subject: args.instance,
        interets,
        ...(bindings.length > 0 ? { bindings } : {}),
        ...(args.masqueImpactCollectif === true ? { masqueImpactCollectif: true } : {}),
        at: args.at ?? nowIso()
      },
      { eventId: args.eventId }
    );
    return { entry };
  } catch (err) {
    return safeError(err);
  }
}

export function handleConflictPosture(
  store: LocalStore,
  args: { negotiationId?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_conflict_posture: missing 'negotiationId'" };
  }
  try {
    return {
      negotiationId: args.negotiationId,
      postures: store.derivePosturesConflit(args.negotiationId)
    };
  } catch (err) {
    return safeError(err);
  }
}

export function handleEscalate(
  store: LocalStore,
  args:
    | {
        negotiationId?: string;
        instance?: string;
        channel?: string;
        payload?: unknown;
        causationId?: string;
        correlationId?: string;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.negotiationId !== "string" || args.negotiationId.length === 0) {
    return { error: "h2a_escalate: missing 'negotiationId'" };
  }
  if (typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_escalate: missing 'instance'" };
  }
  if (typeof args.channel !== "string" || !ESCALATION_CHANNELS.has(args.channel)) {
    return { error: "h2a_escalate: channel must be advise|decide|alert" };
  }
  const record = store.readNegotiation(args.negotiationId);
  if (!record) {
    return { error: `h2a_escalate: negotiation ${args.negotiationId} not found` };
  }
  const channel = args.channel as "advise" | "decide" | "alert";
  const chain = resolveChain(store, args.negotiationId, {
    causationId: args.causationId,
    correlationId: args.correlationId
  });
  const payload: H2AJournalPayload<{
    kind: "escalation";
    channel: "advise" | "decide" | "alert";
    payload: unknown;
  }> = {
    id: `evt-escalate-${Date.now().toString(36)}`,
    type: "escalate",
    actor: { instance: args.instance, role: "MANDATAIRE", scope: record.scope },
    body: { kind: "escalation", channel, payload: args.payload ?? null },
    createdAt: nowIso(),
    ...chain
  };
  try {
    const entry = store.appendNegotiationEvent(args.negotiationId, payload);
    return { entry };
  } catch (err) {
    return safeError(err);
  }
}

/**
 * The caller identity as `h2a_session_open` may see it: the workspace root the
 * MCP server was started for, and the instance it resolved (absent while the
 * identity is disabled — the explicit tool-only mode).
 */
export interface SessionOpenBinding {
  readonly workspaceRoot?: string | undefined;
  readonly instance?: string | undefined;
}

export interface SessionOpenArgs {
  instance?: string;
  host?: string;
  workspace?: H2AWorkspaceRef;
  name?: string;
  pid?: number;
  /** Agent process start-time (conv-guard epoch); stamped when the bridge knows it. */
  startTime?: number;
  interests?: Partial<H2ASessionInterests>;
  subscribedTopics?: readonly string[];
  sessionId?: string;
}

/**
 * Derive the workspace ref a session presence must carry from the caller's
 * IDENTITY, never from an arbitrary `workspace.path` argument. Delegates to
 * `resolveLocalWorkspace(workspaceRoot)`: the same derivation `h2a_conductor
 * workspacePath` and the auto-open path use, so presence, claims and the
 * conductor election agree on one id. The host/label fields come from the
 * identity the caller resolved when it is this instance's, otherwise from the
 * request.
 */
export function sessionOpenWorkspaceRef(
  binding: SessionOpenBinding | undefined,
  args: { readonly instance: string; readonly host?: string | undefined; readonly workspace?: H2AWorkspaceRef | undefined },
  preResolved?: { id: string; path: string }
): H2AWorkspaceRef | undefined {
  if (binding?.workspaceRoot === undefined) return undefined;
  if (binding.instance !== undefined && canonicalAddress(binding.instance) !== canonicalAddress(args.instance)) return undefined;
  const resolved = preResolved ?? resolveLocalWorkspace(binding.workspaceRoot);
  const supplied = args.workspace;
  const host = args.host ?? (supplied?.id === resolved.id ? supplied.host : undefined) ?? "agent";
  const label = supplied?.id === resolved.id && supplied.label ? supplied.label : basename(resolved.path);
  return {
    id: resolved.id,
    path: resolved.path,
    host,
    label,
    ...(supplied?.id === resolved.id && supplied.repo !== undefined ? { repo: supplied.repo } : {})
  };
}

export function sessionOpenRequest(args: SessionOpenArgs, binding: SessionOpenBinding | undefined, identityRefOverride?: H2AWorkspaceRef | undefined) {
  // The identity ref is BOTH the binding (authority) and the default workspace;
  // a caller-supplied workspace is passed through so the registry can refuse a
  // ref that names another path instead of silently publishing it.
  const identityRef = identityRefOverride ?? sessionOpenWorkspaceRef(binding, {
    instance: args.instance!,
    ...(args.host !== undefined ? { host: args.host } : {}),
    ...(args.workspace !== undefined ? { workspace: args.workspace } : {})
  });
  const workspace = args.workspace ?? identityRef;
  return {
    instance: args.instance!,
    ...(args.host !== undefined ? { host: args.host } : {}),
    ...(workspace !== undefined ? { workspace } : {}),
    ...(identityRef !== undefined ? { workspaceBinding: identityRef } : {}),
    ...(args.name !== undefined ? { name: args.name } : {}),
    version: agentVersion(typeof args.host === "string" ? args.host : undefined),
    ...(args.pid !== undefined ? { pid: args.pid } : {}),
    ...(args.startTime !== undefined ? { startTime: args.startTime } : {}),
    ...(args.interests !== undefined ? { interests: args.interests } : {}),
    ...(args.subscribedTopics !== undefined
      ? { subscribedTopics: args.subscribedTopics as readonly H2ASessionNotificationTopic[] }
      : {}),
    ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {})
  };
}

export async function sessionOpenRequestAsync(args: SessionOpenArgs, binding: SessionOpenBinding | undefined) {
  const refCall = { instance: args.instance!, ...(args.host !== undefined ? { host: args.host } : {}), ...(args.workspace !== undefined ? { workspace: args.workspace } : {}) };
  return sessionOpenRequest(args, binding, binding?.workspaceRoot === undefined ? undefined : sessionOpenWorkspaceRef(binding, refCall, await resolveLocalWorkspaceAsync(binding.workspaceRoot)));
}

/** Launch parentage, hence delegation, anchors on the row's process: a tool
 * caller never declares it. The registry keeps or stamps the observed one. */
const withoutDeclaredProcess = (args: SessionOpenArgs): SessionOpenArgs => ({ ...args, pid: undefined, startTime: undefined });

export function handleSessionOpen(
  sessions: SessionRegistry,
  args: SessionOpenArgs | undefined,
  binding?: SessionOpenBinding
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_session_open: missing 'instance'" };
  }
  if (
    args.subscribedTopics !== undefined &&
    (!Array.isArray(args.subscribedTopics) ||
      args.subscribedTopics.some(
        (topic) =>
          typeof topic !== "string" ||
          !(H2A_SESSION_NOTIFICATION_TOPICS as readonly string[]).includes(topic)
      ))
  ) {
    return {
      error:
        "h2a_session_open: 'subscribedTopics' must be a subset of the canonical topic list"
    };
  }
  try {
    const session = sessions.open(sessionOpenRequest(withoutDeclaredProcess(args), binding));
    const peers = sessions
      .scanFresh()
      .filter((peer) => peer.sessionId !== session.sessionId);
    return { session, peers };
  } catch (err) {
    return safeError(err);
  }
}

export function handleSessionClose(
  sessions: SessionRegistry,
  args: { sessionId?: string; state?: H2ASessionState } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.sessionId !== "string" || args.sessionId.length === 0) {
    return { error: "h2a_session_close: missing 'sessionId'" };
  }
  if (
    args.state !== undefined &&
    !H2A_SESSION_STATES.includes(args.state)
  ) {
    return {
      error: `h2a_session_close: unknown state '${String(args.state)}'`
    };
  }
  try {
    const closed = sessions.close(args.sessionId, args.state ?? "closed");
    return { ok: true, sessionId: args.sessionId, session: closed };
  } catch (err) {
    return safeError(err);
  }
}

export async function handleSessionOpenAsync(
  sessions: SessionRegistry,
  args: SessionOpenArgs | undefined,
  binding?: SessionOpenBinding
): Promise<McpToolResult | McpErrorResult> {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_session_open: missing 'instance'" };
  }
  if (
    args.subscribedTopics !== undefined &&
    (!Array.isArray(args.subscribedTopics) ||
      args.subscribedTopics.some(
        (topic) =>
          typeof topic !== "string" ||
          !(H2A_SESSION_NOTIFICATION_TOPICS as readonly string[]).includes(topic)
      ))
  ) {
    return {
      error:
        "h2a_session_open: 'subscribedTopics' must be a subset of the canonical topic list"
    };
  }
  try {
    const session = await sessions.openAsync(await sessionOpenRequestAsync(withoutDeclaredProcess(args), binding));
    const peers = sessions
      .scanFresh()
      .filter((peer) => peer.sessionId !== session.sessionId);
    return { session, peers };
  } catch (err) {
    return safeError(err);
  }
}

export async function handleSessionCloseAsync(
  sessions: SessionRegistry,
  args: { sessionId?: string; state?: H2ASessionState } | undefined
): Promise<McpToolResult | McpErrorResult> {
  if (!args || typeof args.sessionId !== "string" || args.sessionId.length === 0) {
    return { error: "h2a_session_close: missing 'sessionId'" };
  }
  if (
    args.state !== undefined &&
    !H2A_SESSION_STATES.includes(args.state)
  ) {
    return {
      error: `h2a_session_close: unknown state '${String(args.state)}'`
    };
  }
  try {
    const closed = await sessions.closeAsync(args.sessionId, args.state ?? "closed");
    return { ok: true, sessionId: args.sessionId, session: closed };
  } catch (err) {
    return safeError(err);
  }
}

function discoveryNameKey(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? slugify(trimmed) : undefined;
}

export function handleDiscoverSessions(
  sessions: SessionRegistry,
  args: { scope?: string; instance?: string; name?: string } | undefined,
  nativeInstances: readonly Pick<H2AActorRegistration, "instance" | "name">[] = []
): McpToolResult | McpErrorResult {
  try {
    let fresh = sessions.scanFresh().filter(session => session.pid === undefined || hasLivePresenceOwner(session));
    if (args?.scope) {
      const wanted = args.scope;
      fresh = fresh.filter((session) =>
        session.interests.scopes.includes(wanted)
      );
    }
    if (args?.instance) {
      const wanted = args.instance;
      fresh = fresh.filter((session) => session.instance === wanted);
    }
    if (args?.name && typeof args.name === "string" && args.name.length > 0) {
      const needle = discoveryNameKey(args.name);
      if (!needle) {
        fresh = [];
      } else {
        const nativeNameByInstance = new Map(
          nativeInstances
            .filter((instance) => typeof instance.name === "string")
            .map((instance) => [canonicalAddress(instance.instance), instance.name])
        );
        fresh = fresh.filter(
          (session) =>
            [session.name, nativeNameByInstance.get(canonicalAddress(session.instance))].some(
              (name) => typeof name === "string" && discoveryNameKey(name)?.includes(needle)
            )
        );
      }
    }
    // WP-F: surface connection-confidence per session (advisory). "active" =
    // the MCP channel carried traffic within the window; "idle-uncertain" =
    // process alive but channel silent (idle OR silently disconnected);
    // "unknown" = legacy/mirrored record with no activity stamp.
    const now = Date.now();
    const enriched = fresh.map((session) => ({
      ...session,
      connectionConfidence: confidenceOf(session, now)
    }));
    return { sessions: enriched };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-087: NHI posture over the registry. Mirrors `h2a nhi report` — same
// snapshot gatherer + core `auditNhiPosture`, so CLI and MCP agree.
export function handleNhiReport(
  store: LocalStore,
  args: { longLivedKeyMaxDays?: number } | undefined
): McpToolResult | McpErrorResult {
  try {
    const { instances, subagents, keyEvents } = gatherNhiSnapshot(store);
    const report = auditNhiPosture({
      instances,
      subagents,
      keyEvents,
      ...(typeof args?.longLivedKeyMaxDays === "number"
        ? { longLivedKeyMaxDays: args.longLivedKeyMaxDays }
        : {})
    });
    return { report };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-090 (P2): per-identity inventory of the estate. Same snapshot gatherer.
export function handleNhiInventory(
  store: LocalStore,
  args: { longLivedKeyMaxDays?: number } | undefined
): McpToolResult | McpErrorResult {
  try {
    const { instances, subagents, keyEvents, offboards } = gatherNhiSnapshot(store);
    const inventory = nhiInventory({
      instances,
      subagents,
      keyEvents,
      offboards,
      ...(typeof args?.longLivedKeyMaxDays === "number"
        ? { longLivedKeyMaxDays: args.longLivedKeyMaxDays }
        : {})
    });
    return { inventory };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-087 (P1b): sign the current posture into an attestation envelope. Same
// snapshot + classifier + envelope builder as `h2a nhi attest`.
export function handleNhiAttest(
  store: LocalStore,
  args:
    | {
        instance?: string;
        privateKeyPem?: string;
        role?: string;
        scope?: string;
        longLivedKeyMaxDays?: number;
      }
    | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_nhi_attest: missing 'instance'" };
  }
  if (typeof args.privateKeyPem !== "string" || args.privateKeyPem.length === 0) {
    return { error: "h2a_nhi_attest: missing 'privateKeyPem'" };
  }
  try {
    const registration = store.findInstance(args.instance);
    const role = args.role ?? registration?.roles?.[0];
    const scope = args.scope ?? registration?.scopes?.[0];
    if (!role || !scope) {
      return {
        error: `h2a_nhi_attest: cannot resolve actor for "${args.instance}" — register it first, or pass role and scope`
      };
    }
    if (!(H2A_ROLES as readonly string[]).includes(role)) {
      return { error: `h2a_nhi_attest: invalid role "${role}"` };
    }
    const { instances, subagents, keyEvents } = gatherNhiSnapshot(store);
    const report = auditNhiPosture({
      instances,
      subagents,
      keyEvents,
      ...(typeof args.longLivedKeyMaxDays === "number"
        ? { longLivedKeyMaxDays: args.longLivedKeyMaxDays }
        : {})
    });
    const envelope = nhiAttestationEnvelope({
      report,
      actor: { instance: args.instance, role: role as H2ARole, scope }
    });
    const attestation = signEnvelope(envelope, {
      by: args.instance,
      privateKeyPem: args.privateKeyPem
    });
    return { attestation };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-089 (P1c): coordinated decommission — revoke keys + subagents + tombstone.
export function handleNhiOffboard(
  store: LocalStore,
  args: { instance?: string; reason?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_nhi_offboard: missing 'instance'" };
  }
  try {
    const tombstone = store.offboardInstance(args.instance, args.reason);
    return { tombstone };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-094 (NHI P3): SPIFFE-trust-bundle export of an instance's active keys.
export function handleNhiExport(
  store: LocalStore,
  args: { instance?: string; trustDomain?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_nhi_export: missing 'instance'" };
  }
  if (typeof args.trustDomain !== "string" || args.trustDomain.length === 0) {
    return { error: "h2a_nhi_export: missing 'trustDomain'" };
  }
  try {
    const bundle = nhiTrustBundle({
      instance: args.instance,
      trustDomain: args.trustDomain,
      activeKeys: store.listInstanceKeys(args.instance)
    });
    return { bundle };
  } catch (err) {
    return safeError(err);
  }
}

// DEC-092 (EVO-3): blockage feedback loop. The dispatcher turns the registry
// changes these write into peer.blocked/peer.unblocked pushes.
export function handleBlockageRaise(
  store: LocalStore,
  args: { instance?: string; reason?: string; scope?: string; needs?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_blockage_raise: missing 'instance'" };
  }
  if (typeof args.reason !== "string" || args.reason.length === 0) {
    return { error: "h2a_blockage_raise: missing 'reason'" };
  }
  try {
    const blockage = raiseBlockage(store.paths.root, {
      instance: args.instance,
      scope: typeof args.scope === "string" ? args.scope : "",
      reason: args.reason,
      ...(typeof args.needs === "string" ? { needs: args.needs } : {})
    });
    return { blockage };
  } catch (err) {
    return safeError(err);
  }
}

export function handleBlockageList(
  store: LocalStore,
  args: { scope?: string; active?: boolean } | undefined
): McpToolResult | McpErrorResult {
  try {
    let blockages = listBlockages(store.paths.root);
    if (typeof args?.scope === "string") blockages = blockages.filter((b) => b.scope === args.scope);
    if (args?.active === true) blockages = blockages.filter((b) => b.resolvedAt === undefined);
    return { blockages };
  } catch (err) {
    return safeError(err);
  }
}

export function handleBlockageResolve(
  store: LocalStore,
  args: { instance?: string; by?: string } | undefined
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_blockage_resolve: missing 'instance'" };
  }
  try {
    const resolved = resolveBlockage(
      store.paths.root,
      args.instance,
      typeof args.by === "string" ? { by: args.by } : {}
    );
    if (!resolved) {
      return { error: `h2a_blockage_resolve: no blockage recorded for "${args.instance}"` };
    }
    return { blockage: resolved };
  } catch (err) {
    return safeError(err);
  }
}

function conductorWorkspaceId(args?: { workspaceId?: string; workspacePath?: string }): string | undefined {
  if (typeof args?.workspaceId === "string" && args.workspaceId.length > 0) return args.workspaceId;
  if (typeof args?.workspacePath === "string" && args.workspacePath.length > 0) {
    return resolveLocalWorkspace(args.workspacePath).id;
  }
  return undefined;
}

async function conductorWorkspaceIdAsync(args?: { workspaceId?: string; workspacePath?: string }): Promise<string | undefined> {
  if (typeof args?.workspaceId === "string" && args.workspaceId.length > 0) return args.workspaceId;
  return typeof args?.workspacePath === "string" && args.workspacePath.length > 0 ? (await resolveLocalWorkspaceAsync(args.workspacePath)).id : undefined;
}

/** Answer a fail-closed workspace lookup with an error result, never a rejection (review #947 B4). */
async function conductorResult<T>(fn: () => Promise<T>): Promise<T | McpErrorResult> {
  try { return await fn(); } catch (err) { return safeError(err); }
}

/**
 * Run one synchronous governance write under a writer turn taken WITHOUT
 * blocking the event loop. The write's own `mutationLock` is synchronous: on
 * the central loop it can wait for a flock that a queued async turn of this
 * same process only releases once the loop runs again, so it always timed out
 * (and froze every other process behind it). Here the wait is async and the
 * inner lock re-enters the turn. The wait covers acquisition only: `fn` runs
 * once, or never when the budget is spent. Both locks share one deadline equal
 * to the synchronous worst case, still capped by the request budget.
 */
async function withGovernanceTurn<T>(root: string, label: string, fn: () => T): Promise<T> {
  const canonical = safeRealpath(root);
  const directory = canonical === undefined ? undefined : writerDirectory(canonical);
  if (directory === undefined || !existsSync(directory)) return fn();
  return mutationLockAsync(directory, fn, { bothLocks: true, timeoutMs: 2 * GOVERNANCE_MUTATION_LOCK_WAIT_MS, label });
}

/**
 * h2a_conductor — resolve the live conductor/owner of a workspace (WP-G1).
 * Mirrors `h2a conductor` CLI. Read-only.
 */
export function handleConductor(
  root: string,
  args: { workspaceId?: string; workspacePath?: string } | undefined
): McpToolResult | McpErrorResult {
  const workspaceId = conductorWorkspaceId(args);

  if (!workspaceId) {
    return { error: "h2a_conductor: provide workspaceId or workspacePath" };
  }

  try {
    // Keep an unverified explicit path intact for conductorFor to refuse.
    const workspacePath = conductorRootForPath(workspaceId, args?.workspacePath) ?? args?.workspacePath;
    const result = conductorFor({ root, workspaceId, workspacePath });
    return result as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

export async function handleConductorAsync(root: string, args: { workspaceId?: string; workspacePath?: string } | undefined): Promise<McpToolResult | McpErrorResult> { return conductorResult(async () => handleConductor(root, { workspacePath: args?.workspacePath, workspaceId: await conductorWorkspaceIdAsync(args) })); }

/**
 * h2a_conductor_claim — append a conductor claim for (workspaceId, instance)
 * and return the post-claim conductorFor resolution (WP-G1b).
 */
type ClaimArgs = Parameters<typeof checkConductorClaim>;
export function handleConductorClaim(root: string, args: ClaimArgs[1], options?: ClaimArgs[2]) { return checkConductorClaim(root, args, options, true); }
export function checkConductorClaim(
  root: string,
  args: { instance?: string; workspaceId?: string; workspacePath?: string } | undefined,
  options?: { identity?: { state?: string; instance?: string; sessionId?: string }; env?: Readonly<Record<string, string | undefined>>;
    provider?: import("../governance/claims.js").ProviderProof; transport?: H2ASession["providerTransport"];
    transfer?: { id: string; actorKeys: readonly string[]; ref: string; receiver: string; participants: H2ASession[] } }, append = false, release = false
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_conductor_claim: missing 'instance'" };
  }
  const claimInstance = args.instance;
  const env = options?.env ?? process.env;
  if (args.instance.includes("~")) {
    return { error: "h2a_conductor_claim: trust-caller-subagent-forbidden: subagent instances cannot claim the conductor role" };
  }
  if (env.H2A_SESSION_CLASS === "background") {
    return { error: `h2a_conductor_claim: trust-caller-subagent-forbidden: background sessions cannot claim the conductor role; ${BACKGROUND_REMEDY}` };
  }
  if (CHILD_MARKERS.some((k) => env[k]?.trim())) {
    return { error: "h2a_conductor_claim: trust-caller-subagent-forbidden: child sessions cannot claim the conductor role" };
  }
  const identity = options?.identity;
  if (identity && identity.state !== "identity_disabled" && (!identity.instance || canonicalAddress(identity.instance) !== canonicalAddress(claimInstance))) {
    return { error: "h2a_conductor_claim: trust-caller-unverified: caller instance does not match the claimed instance" };
  }

  if (options?.transport === "central") return { ok: false, error: "attachment-provider-unverified", transport: "central", changed: false,
    refusals: ["Central cannot tie this connection to the provider. Keep the session open and use verified direct stdio (explicit opt-in H2A_BRIDGE_DIRECT_STDIO=1 with h2a spawned directly by the provider, no relay) or reconcile a proven-dead claim with the operator: h2a conductor reconcile --workspace <id|path> --instance <holder> --release-dead."] };
  const workspaceId = conductorWorkspaceId(args);

  if (!workspaceId) {
    return { error: "h2a_conductor_claim: provide workspaceId or workspacePath" };
  }

  // #913 gate: a git binding requires exactly ONE live main-root presence of the
  try {
    const now = Date.now(), machineId = readTrustMachineId();
    const sessions = listPresence(root, { sweep: false, now });
    const candidates = sessions.filter((s) => s.mirroredAt === undefined && s.state !== "closed" && s.state !== "expired" && Date.parse(s.heartbeatAt) <= now && s.workspace?.path !== undefined && s.workspace?.id !== undefined && canonicalAddress(s.instance) === canonicalAddress(claimInstance) && canonicalAddress(s.workspace.id) === canonicalAddress(workspaceId) && (s.pid === undefined || (hasLivePresenceOwner(s) && (s.startTime === undefined || observeProcess(s.pid).startTime === s.startTime))));
    // Keep a lone caller's actual path for Git validation and the main-root diagnostic.
    const claimPath = args.workspacePath ?? (candidates.length === 1 ? candidates[0].workspace?.path : uniqueConductorPath(workspaceId, candidates));
    const binding = claimPath && machineId ? resolveLocalRepoBinding(claimPath, machineId, env) : undefined;
    const atRoot = binding ? candidates.filter((s) => safeRealpath(s.workspace!.path!) === binding.repoMainRoot) : candidates;
    const presence = atRoot.length === 1 ? atRoot[0]! : undefined;
    if (binding && (binding.isLinkedWorktree || binding.targetReal !== binding.repoMainRoot)) {
      // A linked claim can have a different workspace id from the caller's presence.
      const matches = candidates.length ? candidates : sessions.filter((s) =>
        s.mirroredAt === undefined && s.state !== "closed" && s.state !== "expired" &&
        Date.parse(s.heartbeatAt) <= now && canonicalAddress(s.instance) === canonicalAddress(claimInstance) &&
        (identity?.sessionId === undefined || s.sessionId === identity.sessionId));
      const caller = presence ?? (matches.length === 1 ? matches[0] : undefined);
      return { error: mainRootMessage("h2a_conductor_claim: trust-not-main-root: claims require the main worktree, not a linked worktree",
        env, caller?.workspace?.path, binding, claimPath) };
    }
    if (binding && (!presence || presence.pid === undefined || canonicalAddress(presence.workspace!.id!) !== canonicalAddress(binding.workspaceId))) return { error: "h2a_conductor_claim: trust-presence-not-live: no live main-root presence for this instance" };
    if (binding && presence && identity?.sessionId !== undefined && presence.sessionId !== identity.sessionId) return { error: "h2a_conductor_claim: trust-caller-unverified: caller sessionId does not match the live presence" };
    if (!binding && (atRoot.length > 1 || /^ws:[a-f0-9]{64}$/i.test(workspaceId) || (claimPath !== undefined && durableWorkspaceId(claimPath) !== undefined))) return { error: "h2a_conductor_claim: trust-presence-not-live: no live main-root presence for this instance" };
    if (!append) return { ok: true };
    if (!binding || !presence || identity?.state !== "identity_ready" || identity.sessionId !== presence.sessionId || env.H2A_SESSION_CLASS !== "human")
      return { error: "trust-caller-unverified" };
    const { gitCommonDir, legacyWorkspaceId } = binding, transfer = options?.transfer;
    // A bare direct claim already selected one live main-root session of this
    // caller. The stdio proof below must still match it. Keep transfers strict.
    const directClaim = !release && !transfer && presence.providerTransport === "stdio" && presence.providerEvidence;
    if (workspaceId !== binding.workspaceId || claimInstance !== presence.instance || (!directClaim && !args.workspacePath && sessions.some(s =>
      s.mirroredAt === undefined && s.workspace && canonicalAddress(s.workspace.id) === workspaceId && s.workspace.path !== binding.repoMainRoot &&
      conductorRootForPath(workspaceId, s.workspace.path) !== binding.repoMainRoot))) return { error: "claim-clone-ambiguous" };
    const scope = { root, workspaceId, gitCommonDir, workspacePath: binding.repoMainRoot }, canonical = safeRealpath(root)!;
    const before = conductorFor(scope);
    if (before.reason || !before.standing) return { error: before.reason ?? "claim-journal-unavailable" };
    const upgradingOwnLegacy = !release && before.assurance === "legacy-claim" &&
      before.standing.length === 1 && canonicalAddress(before.standing[0]!.instance) === canonicalAddress(claimInstance);
    if (release ? !transfer || before.claimedBy !== claimInstance || before.standing[0]?.at !== transfer.ref : (before.standing.length > 0 && !upgradingOwnLegacy))
      return { error: "conductor-claim-conflict" };
    const providerEvidence = options?.provider?.(presence);
    if (!providerEvidence || presence.providerTransport !== "stdio" || JSON.stringify(providerEvidence) !== JSON.stringify(presence.providerEvidence)) return { error: "attachment-provider-unverified", changed: false };
    withWriterMutation(canonical, "governance", () => withGovernanceLock(canonical, () =>
      withLockSync(join(canonical, "registry", ".lock"), () => {
        const { events, file, revision, cutoff } = claimJournal(canonical);
        if (revision !== before.revision) throw new Error("claim-revision-changed");
        const last = events.filter((e, i) => rowMatchesGitCommonDir(e, i, gitCommonDir, cutoff?.lineCount) && [workspaceId, legacyWorkspaceId].includes(canonicalAddress(e.workspaceId))).at(-1);
        if (transfer && (transfer.participants.length !== 2 || !transfer.participants.some(p => p.sessionId === presence.sessionId) ||
            JSON.stringify(transfer.actorKeys) !== JSON.stringify(createLocalStore({ root: canonical, initialize: false, disableConsentHistoryMaintenance: true }).listInstanceKeys(claimInstance))))
          throw new Error("claim-signer-changed");
        // A release row with a receiver reserves the vacancy for the attended
        // handover transfer that names it (switchId = transfer id, a strict
        // UUID per agent-switch). An operator dead-claim reconcile release is
        // NOT a transfer reservation: reconcileDeadConductorClaim marks its
        // rows with the RECONCILE_SWITCH_PREFIX switchId, which no handover id
        // can take (UUID-validated), so the vacancy it proves dead stays
        // claimable by a verified session.
        const reserved = last?.receiver !== undefined && !last.switchId?.startsWith(RECONCILE_SWITCH_PREFIX);
        if (!release && (transfer || reserved) && (!transfer || last?.switchId !== transfer.id || last?.at !== transfer.ref || last.receiver !== claimInstance))
          throw new Error("claim-transfer-reserved");
        const fresh = listPresence(canonical, { sweep: false });
        for (const p of transfer?.participants ?? [presence]) {
          const rows = fresh.filter(s => s.mirroredAt === undefined && s.instance === p.instance && s.workspace?.path === binding.repoMainRoot), row = rows[0];
          if (row && (row.providerTransport !== "stdio" || !row.providerEvidence?.attemptId || row.providerEvidence.sessionClass !== "human" ||
              JSON.stringify(row.providerEvidence) !== JSON.stringify(p.providerEvidence))) throw new Error("claim-participant-changed");
          if (rows.length !== 1 || row.state !== "live" || row.sessionId !== p.sessionId || row.workspace?.id !== workspaceId || Date.parse(row.heartbeatAt) > Date.now() ||
              !row.pid || row.pid !== p.pid || row.startTime !== p.startTime || !hasLivePresenceOwner(row) ||
              (row.startTime === undefined ? row.pid !== process.pid : observeProcess(row.pid).startTime !== row.startTime)) throw new Error("claim-participant-changed");
        }
        const at = nowIso(), decisionId = crypto.randomUUID();
        if (last && at <= last.at) throw new Error("claim-order-ambiguous");
        const decision = { version: 1, providerEvidence, decisionId, revision, type: release ? "release" : "claim", workspaceId, gitCommonDir,
          instance: claimInstance, at, sessionId: presence.sessionId, switchId: transfer?.id, receiver: release ? transfer?.receiver : undefined };
        try { appendDurable(file, JSON.stringify(decision) + "\n", () => claimJournal(canonical).revision === revision &&
          JSON.stringify(options?.provider?.(presence)) === JSON.stringify(providerEvidence)); }
        catch (error) {
          throw claimJournal(canonical).events.at(-1)?.decisionId === decisionId ? new Error("claim-durability-uncertain " + decisionId) : error;
        }
      }, { timeoutMs: 0 })), { bothLocks: true, timeoutMs: GOVERNANCE_MUTATION_LOCK_WAIT_MS });
    const result = conductorFor(scope);
    return result as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

export async function handleConductorClaimAsync(root: string, args: ClaimArgs[1], options?: ClaimArgs[2]): Promise<McpToolResult | McpErrorResult> {
  if (!args?.instance || typeof args.instance !== "string") return { error: "h2a_conductor_claim: missing 'instance'" };
  return conductorResult(async () => {
    const resolved = { ...args, workspaceId: await conductorWorkspaceIdAsync(args) };
    return withGovernanceTurn(root, "h2a_conductor_claim", () => handleConductorClaim(root, resolved, options));
  });
}

/**
 * h2a_conductor_release — append a conductor release for (workspaceId, instance)
 * and return the post-release conductorFor resolution (WP-G1b).
 */
export function handleConductorRelease(root: string, args: ClaimArgs[1], options?: ClaimArgs[2]): McpToolResult | McpErrorResult {
  return options?.transfer ? checkConductorClaim(root, args, options, true, true) : { error: "conductor-unverified-release" };
}

export async function handleConductorReleaseAsync(root: string, args: ClaimArgs[1], options?: ClaimArgs[2]): Promise<McpToolResult | McpErrorResult> {
  if (!args?.instance || typeof args.instance !== "string") return { error: "h2a_conductor_release: missing 'instance'" };
  return conductorResult(async () => {
    const resolved = { ...args, workspaceId: await conductorWorkspaceIdAsync(args) };
    const release = () => handleConductorRelease(root, resolved, options);
    // Without a transfer the release is refused before any write: no turn to wait for.
    return options?.transfer ? withGovernanceTurn(root, "h2a_conductor_release", release) : release();
  });
}

export type ConductorGrantArgs = {
  instance?: string;
  workspaceId?: string;
  workspacePath?: string;
  reason?: string;
  ttlMs?: number;
  expiresAt?: string;
  sessionId?: string;
  keyId?: string;
  attachmentId?: string;
};

export type ConductorRevokeArgs = {
  grantId?: string;
  workspaceId?: string;
  workspacePath?: string;
  reason?: string;
};

export type ConductorGrantOptions = {
  grantor?: H2ASendSigner;
  env?: Readonly<Record<string, string | undefined>>;
};

export function handleConductorGrant(
  root: string,
  args: ConductorGrantArgs | undefined,
  options?: ConductorGrantOptions
): McpToolResult | McpErrorResult {
  if (!args || typeof args.instance !== "string" || !args.instance.trim()) {
    return { error: "h2a_conductor_grant: missing 'instance'" };
  }
  try {
    return grantConductorSeat({
      root,
      grantor: options?.grantor,
      instance: args.instance,
      ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}),
      ...(args.workspacePath !== undefined ? { workspacePath: args.workspacePath } : {}),
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
      ...(args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : {}),
      ...(args.expiresAt !== undefined ? { expiresAt: args.expiresAt } : {}),
      ...(args.sessionId !== undefined ? { sessionId: args.sessionId } : {}),
      ...(args.keyId !== undefined ? { keyId: args.keyId } : {}),
      ...(args.attachmentId !== undefined ? { attachmentId: args.attachmentId } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {})
    }) as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

export async function handleConductorGrantAsync(
  root: string,
  args: ConductorGrantArgs | undefined,
  options?: ConductorGrantOptions
): Promise<McpToolResult | McpErrorResult> {
  if (!args || typeof args.instance !== "string" || !args.instance.trim()) {
    return { error: "h2a_conductor_grant: missing 'instance'" };
  }
  return conductorResult(async () => {
    const resolved = {
      ...args,
      ...(args.workspaceId || args.workspacePath ? { workspaceId: await conductorWorkspaceIdAsync(args) } : {})
    };
    return withGovernanceTurn(root, "h2a_conductor_grant", () => handleConductorGrant(root, resolved, options));
  });
}

export function handleConductorRevoke(
  root: string,
  args: ConductorRevokeArgs | undefined,
  options?: ConductorGrantOptions
): McpToolResult | McpErrorResult {
  if (!args || typeof args.grantId !== "string" || !args.grantId.trim()) {
    return { error: "h2a_conductor_revoke: missing 'grantId'" };
  }
  try {
    return revokeConductorSeat({
      root,
      grantor: options?.grantor,
      grantId: args.grantId,
      ...(args.workspaceId !== undefined ? { workspaceId: args.workspaceId } : {}),
      ...(args.workspacePath !== undefined ? { workspacePath: args.workspacePath } : {}),
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {})
    }) as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

export async function handleConductorRevokeAsync(
  root: string,
  args: ConductorRevokeArgs | undefined,
  options?: ConductorGrantOptions
): Promise<McpToolResult | McpErrorResult> {
  if (!args || typeof args.grantId !== "string" || !args.grantId.trim()) {
    return { error: "h2a_conductor_revoke: missing 'grantId'" };
  }
  return conductorResult(async () => {
    const resolved = {
      ...args,
      ...(args.workspaceId || args.workspacePath ? { workspaceId: await conductorWorkspaceIdAsync(args) } : {})
    };
    return withGovernanceTurn(root, "h2a_conductor_revoke", () => handleConductorRevoke(root, resolved, options));
  });
}

/**
 * h2a_conductor_launch_check — DRY-RUN conductor launch recommendation (D3).
 *
 * Polls `track workspace-activity` and returns a recommendation to launch a
 * conductor if work is durably stalled and no conductor is live.
 * h2a does NOT spawn anything. This is advisory only; the launch is parked
 * pending a spawn policy and remote-trigger support.
 */
export function handleConductorLaunchCheck(
  root: string,
  args: { workspaceId?: string; workspacePath?: string; idleMs?: number } | undefined
): McpToolResult | McpErrorResult {
  const workspaceId = conductorWorkspaceId(args);

  if (!workspaceId) {
    return { error: "h2a_conductor_launch_check: provide workspaceId or workspacePath" };
  }

  let idleMs: number | undefined;
  if (args?.idleMs !== undefined) {
    const parsed = Number(args.idleMs);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: `h2a_conductor_launch_check: idleMs must be a positive number (got ${args.idleMs})` };
    }
    idleMs = parsed;
  }

  try {
    const result = conductorLaunchCheck({ root, workspaceId, workspacePath: args?.workspacePath, ...(idleMs !== undefined ? { idleMs } : {}) });
    return result as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

/** Non-blocking counterpart to `handleConductorLaunchCheck` for the central MCP server. */
export async function handleConductorLaunchCheckAsync(
  root: string,
  args: { workspaceId?: string; workspacePath?: string; idleMs?: number } | undefined
): Promise<McpToolResult | McpErrorResult> {
  const workspaceId = await conductorResult(() => conductorWorkspaceIdAsync(args));
  if (typeof workspaceId !== "string") return workspaceId ?? { error: "h2a_conductor_launch_check: provide workspaceId or workspacePath" };

  let idleMs: number | undefined;
  if (args?.idleMs !== undefined) {
    const parsed = Number(args.idleMs);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: `h2a_conductor_launch_check: idleMs must be a positive number (got ${args.idleMs})` };
    }
    idleMs = parsed;
  }

  try {
    const result = await conductorLaunchCheckAsync({ root, workspaceId, workspacePath: args?.workspacePath, ...(idleMs !== undefined ? { idleMs } : {}) });
    return result as unknown as McpToolResult;
  } catch (err) {
    return safeError(err);
  }
}

/**
 * Pre-fetch `track workspace-activity` asynchronously before acquiring store or
 * inbox locks for `h2a_conductor_launch`, so the synchronous critical section
 * never invokes `execFileSync("track", ...)`.
 */
export async function prefetchConductorTrackActivityAsync(
  args: { workspaceId?: string; workspacePath?: string; idleMs?: number } | undefined
): Promise<{ workspaceId: string; runTrackActivity: NonNullable<ConductorLaunchCheckOpts["runTrackActivity"]> } | undefined> {
  const workspaceId = await conductorWorkspaceIdAsync(args);
  if (!workspaceId) return undefined;

  let idleMs = 86_400_000;
  if (args?.idleMs !== undefined) {
    const parsed = Number(args.idleMs);
    if (!Number.isFinite(parsed) || parsed <= 0) return { workspaceId, runTrackActivity: () => undefined };
    idleMs = parsed;
  }

  const activity = await runTrackActivityAsync(workspaceId, idleMs);
  return { workspaceId, runTrackActivity: () => activity };
}

/**
 * h2a_conductor_launch — D3 EMISSION: emit a conductor-launch-request envelope
 * to a live remote agent when work is stalled and no conductor is live.
 *
 * Gated by --confirm (boolean) and a 1/30min/workspace cap.
 * h2a NEVER spawns a process — it only puts a request envelope to remote.
 */
export function handleConductorLaunch(
  storeOrRoot: LocalStore | string,
  args:
    | {
        workspaceId?: string;
        workspacePath?: string;
        idleMs?: number;
        confirm?: boolean;
        remote?: string;
        instance?: string;
      }
    | undefined,
  deps?: { workspaceId?: string; runTrackActivity?: ConductorLaunchCheckOpts["runTrackActivity"] }
): McpToolResult | McpErrorResult {
  const root = typeof storeOrRoot === "string" ? storeOrRoot : storeOrRoot.paths.root;
  const workspaceId = deps?.workspaceId ?? conductorWorkspaceId(args);

  if (!workspaceId) {
    return { error: "h2a_conductor_launch: provide workspaceId or workspacePath" };
  }

  let idleMs: number | undefined;
  if (args?.idleMs !== undefined) {
    const parsed = Number(args.idleMs);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: `h2a_conductor_launch: idleMs must be a positive number (got ${args.idleMs})` };
    }
    idleMs = parsed;
  }

  // 1. Compute the launch recommendation.
  const check = conductorLaunchCheck({
    root,
    workspaceId,
    workspacePath: args?.workspacePath,
    ...(idleMs !== undefined ? { idleMs } : {}),
    ...(deps?.runTrackActivity ? { runTrackActivity: deps.runTrackActivity } : {})
  });

  if (check.recommendation !== "launch") {
    return { action: "none", ...check } as McpToolResult;
  }

  // 2. Cooldown gate.
  const last = lastSpawnRequestAt(root, workspaceId);
  if (!spawnAllowed({ lastSpawnAt: last, now: Date.now() })) {
    return {
      action: "cooldown",
      reason: "a launch request was emitted < 30min ago for this workspace",
      lastSpawnAt: last
    };
  }

  // 3. Build request object.
  const request = {
    kind: "conductor-launch-request" as const,
    workspaceId,
    hostPref: ["claude", "codex", "agy"],
    stalled: check.stalled,
    reason: check.reason
  };

  // 4. Without confirm → preview only.
  if (!args?.confirm) {
    return {
      action: "would-emit",
      request,
      note: "DRY-RUN — pass confirm:true to emit this launch request to remote (h2a never spawns; remote does)"
    };
  }

  // 5. confirm=true: instance required.
  if (typeof args?.instance !== "string" || args.instance.length === 0) {
    return { error: "h2a_conductor_launch: 'instance' (self/sender) is required when confirm=true" };
  }
  const selfInstance = args.instance;

  // 6. Resolve remote instance.
  let remoteInstance: string;
  if (typeof args.remote === "string" && args.remote.length > 0) {
    remoteInstance = args.remote;
  } else {
    const sessions = listPresence(root);
    const remoteSessions = sessions.filter(
      (s) => s.host === "remote" || (s.instance && s.instance.startsWith("remote:"))
    );
    if (remoteSessions.length === 0) {
      return {
        action: "no-remote",
        reason: "no live remote agent to receive the launch request"
      };
    }
    const withPane = remoteSessions.filter((s) => s.launchContext?.tmux?.pane);
    const chosen = withPane.length > 0 ? withPane[0] : remoteSessions[0];
    remoteInstance = chosen.instance;
  }

  // 7. Compose envelope and deliver using the shared store when supplied.
  const store = typeof storeOrRoot === "string" ? createLocalStore({ root, disableConsentHistoryMaintenance: true }) : storeOrRoot;
  const envelope = createEnvelope({
    id: `env-conductor-launch-${Date.now().toString(36)}`,
    type: "event" as const,
    actor: { instance: selfInstance, role: "CONDUCTOR" as const, scope: "scope:default" },
    target: { instance: remoteInstance },
    body: {
      kind: "message" as const,
      topic: "conductor-launch-request",
      text: `Conductor-launch request for workspace ${workspaceId}: ${check.reason}`,
      request
    },
    createdAt: nowIso()
  });

  try {
    store.putInboxMessage(remoteInstance, envelope);
  } catch (err) {
    return safeError(err);
  }

  // 8. Record spawn marker.
  recordSpawnRequest(root, {
    workspaceId,
    at: nowIso(),
    to: remoteInstance
  });

  return { action: "emitted", to: remoteInstance, request };
}

export function notImplemented(toolName: string): McpErrorResult {
  return { error: `${toolName}: not implemented in this slice` };
}

const LOOP_AGENT_HOSTS: ReadonlySet<H2ALoopAgent["host"]> = new Set([
  "claude", "codex", "agy", "gemini", "mistral", "hermes", "opencode", "shell", "muse", "vibe"
]);

/** Resolve host from fresh presence instead of guessing from an instance label. */
function loopHostFromPresence(root: string, instance: string): H2ALoopAgent["host"] | undefined {
  const session = listPresence(root)
    .filter((candidate) => candidate.instance.toLowerCase() === instance.toLowerCase())
    .sort((a, b) => Date.parse(b.heartbeatAt) - Date.parse(a.heartbeatAt))[0];
  const host = session?.host as H2ALoopAgent["host"] | undefined;
  return host !== undefined && LOOP_AGENT_HOSTS.has(host) ? host : undefined;
}

export function handleLoopCreate(
  root: string,
  args: {
    id?: string;
    name?: string;
    goal?: string;
    instance?: string;
    agentId?: string;
    role?: string;
    required?: boolean;
    allowEmpty?: boolean;
    autoTick?: boolean;
    launch?: unknown;
  } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.goal !== "string" || args.goal.length === 0) return { error: "h2a_loop_create: goal is required" };
  if ((typeof args.instance !== "string" || args.instance.length === 0) && args.allowEmpty !== true) {
    return { error: "h2a_loop_create: explicit instance is required; use allowEmpty:true only for intentional staged orchestration" };
  }
  try {
    const launch: H2ALoopLaunchSpec | undefined = args.launch === undefined
      ? undefined
      : validateLoopLaunchSpec(args.launch);
    if (launch !== undefined && (typeof args.instance !== "string" || args.instance.length === 0)) {
      return { error: "h2a_loop_create: launch requires an explicit initial instance" };
    }
    let loop = createObjectiveLoop(root, {
      ...(args.id ? { id: args.id } : {}),
      ...(args.name ? { name: args.name } : {}),
      goal: args.goal,
      ...(args.autoTick === true ? { policy: { autoTick: true } } : {})
    });
    if (typeof args.instance === "string" && args.instance.length > 0) {
      const host = loopHostFromPresence(root, args.instance);
      loop = joinObjectiveLoop(root, loop.id, {
        instance: args.instance,
        ...(args.agentId ? { agentId: args.agentId } : {}),
        ...(host !== undefined ? { host } : {}),
        role: args.role ?? "conductor",
        required: args.required ?? true,
        ...(launch !== undefined ? { launch } : {})
      });
    }
    return { kind: "loop-created", version: 1, loop };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function handleLoopJoin(
  root: string,
  args: { loopId?: string; instance?: string; agentId?: string; role?: string; required?: boolean; launch?: unknown } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.loopId !== "string" || args.loopId.length === 0) return { error: "h2a_loop_join: loopId is required" };
  if (typeof args.instance !== "string" || args.instance.length === 0) return { error: "h2a_loop_join: instance is required" };
  try {
    const launch = args.launch === undefined ? undefined : validateLoopLaunchSpec(args.launch);
    const host = loopHostFromPresence(root, args.instance);
    const loop = joinObjectiveLoop(root, args.loopId, {
      instance: args.instance,
      ...(args.agentId ? { agentId: args.agentId } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(args.role ? { role: args.role } : {}),
      ...(typeof args.required === "boolean" ? { required: args.required } : {}),
      ...(launch !== undefined ? { launch } : {})
    });
    return { kind: "loop-joined", version: 1, loop };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function handleLoopReport(
  root: string,
  args: { loopId?: string; instance?: string; agentId?: string; note?: string; autoJoin?: boolean } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.loopId !== "string" || args.loopId.length === 0) return { error: "h2a_loop_report: loopId is required" };
  if (typeof args.note !== "string" || args.note.length === 0) return { error: "h2a_loop_report: note is required" };
  try {
    const host = args.instance ? loopHostFromPresence(root, args.instance) : undefined;
    const loop = reportObjectiveLoop(root, args.loopId, {
      ...(args.instance ? { instance: args.instance } : {}),
      ...(args.agentId ? { agentId: args.agentId } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(args.autoJoin === true ? { autoJoin: true } : {}),
      note: args.note
    });
    return { kind: "loop-reported", version: 1, loop };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function handleLoopDone(
  root: string,
  args: { loopId?: string; instance?: string; agentId?: string; note?: string; overrideRefs?: boolean } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.loopId !== "string" || args.loopId.length === 0) return { error: "h2a_loop_done: loopId is required" };
  if (args.overrideRefs === true) return { error: "h2a_loop_done: overrideRefs is CLI-only and requires human confirmation" };
  try {
    const loop = declareObjectiveLoopDone(root, args.loopId, { ...(args.instance ? { instance: args.instance } : {}), ...(args.agentId ? { agentId: args.agentId } : {}), ...(args.note ? { note: args.note } : {}) });
    return { kind: "loop-done-declared", version: 1, loop };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export function handleLoopStop(
  root: string,
  args: { loopId?: string; reason?: string } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.loopId !== "string" || args.loopId.length === 0) return { error: "h2a_loop_stop: loopId is required" };
  try {
    const loop = stopObjectiveLoop(root, args.loopId, { ...(args.reason ? { reason: args.reason } : {}) });
    return { kind: "loop-stopped", version: 1, loop };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

/**
 * h2a_loop_list — read-only projection of the objective loops in the local store.
 */
export function handleLoopList(root: string): McpToolResult {
  const loops = listObjectiveLoops(root).map((l) => ({
    id: l.id,
    name: l.name,
    goal: l.goal,
    status: l.status,
    refs: l.refs.length,
    agents: l.agents.length,
    updatedAt: l.updatedAt
  }));
  return { kind: "loop-list", version: 1, loops };
}

/**
 * h2a_loop_status — one loop's full state + its LAST recorded tick observation
 * (from the journal) + recent events. Read-only; a fresh live plan needs the
 * async `h2a loop tick` CLI (agents/refs/inbox gathering).
 */
export function handleLoopStatus(
  root: string,
  args: { loopId?: string } | undefined
): McpToolResult | McpErrorResult {
  if (typeof args?.loopId !== "string" || args.loopId.length === 0) {
    return { error: "h2a_loop_status: loopId is required" };
  }
  let loop;
  try {
    loop = readObjectiveLoop(root, args.loopId);
  } catch (err) {
    return { error: (err as Error).message };
  }
  const events = listLoopEvents(root, args.loopId);
  const lastTick = [...events].reverse().find((e) => e.type === "loop.tick");
  return {
    kind: "loop-status",
    version: 1,
    loop,
    ...(lastTick ? { lastTick: lastTick.payload } : {}),
    recentEvents: events.slice(-10)
  };
}

// LH-03 remote-control safe directions: status, off, kill only. Each handler
// calls the same LH-02 service as the matching CLI verb, against the same
// store root. The gated verbs enrol, up, on (and revoke) have no tool here
// by construction: they stay terminal-only for the human at the terminal.
//
// RULING H2A-RA §2.3/§6 (revue delta D2): "`down` and `kill` (CLI and local MCP
// tools)", "`off {sid}` (CLI and MCP)". The durable half is the service below;
// the LIVE half -- the control socket -- is `runner-verbs.ts`, shared with the
// CLI so the two surfaces cannot drift apart again.
//
// The address is resolved ONCE, from the environment this process was given:
// letting the keyring fall back to `homedir()` while the CLI resolved
// `XDG_CONFIG_HOME` had the two surfaces acting on two different opt-in stores.
function remoteToolAddress(root: string): { root: string; configDir: string; env: NodeJS.ProcessEnv } {
  const env = process.env;
  return { root, configDir: resolveNodeKeyDir({ env }), env };
}

function handleRemoteServiceAction(
  tool: string,
  root: string,
  extra: { readonly session?: string } = {}
): McpToolResult | McpErrorResult {
  try {
    const address = remoteToolAddress(root);
    const result = runRemoteControlVerb(tool, {
      root,
      configDir: address.configDir,
      env: address.env,
      isInteractive: false,
      ...(extra.session !== undefined ? { session: extra.session } : {})
    });
    if (!result.ok) {
      return { error: result.message };
    }
    return { ...result };
  } catch (err) {
    return safeError(err);
  }
}

/**
 * `h2a_remote_status`: the durable store PLUS what the live runner answers.
 *
 * A runner that does not answer is `{ response: null }`, never an error: this is
 * the tool an operator calls when something has gone wrong.
 */
export async function handleRemoteStatusAsync(
  root: string, waitFor?: WaitFor
): Promise<McpToolResult | McpErrorResult> {
  try {
    const address = remoteToolAddress(root);
    const result = await runRemoteControlVerbAsync("status", {
      root,
      configDir: address.configDir,
      env: address.env,
      isInteractive: false
    });
    if (!result.ok) {
      return { error: result.message };
    }
    const runner = waitFor
      ? await waitFor("io", REMOTE_RUNNER_REVOKE_ACK_TIMEOUT_MS, async (signal, onProgress) => {
        const status = await reachDetachedRunnerStatus({ ...address, signal, onProgress });
        // The status probe is read-only and its local wait has finished.
        signal.throwIfAborted();
        return status;
      })
      : await reachDetachedRunnerStatus(address);
    return { ...result, runner };
  } catch (err) {
    if ((err as Error)?.message === HANDOVER_CALL_CANCELLED) throw err;
    return safeError(err);
  }
}

export function handleRemoteStatus(
  root: string
): McpToolResult | McpErrorResult {
  return handleRemoteServiceAction("status", root);
}

export function handleRemoteOff(
  root: string,
  args: { session?: unknown } | undefined
): McpToolResult | McpErrorResult {
  const session = typeof args?.session === "string" ? args.session : undefined;
  return handleRemoteServiceAction("off", root, { session });
}

/**
 * `h2a_remote_off {sid}`: the durable removal, then the runner.
 *
 * The store entry is retired by the service; the runner is told through the
 * control socket so it stops publishing a session that is already closed
 * (§2.3, §6). An unacknowledged revoke fails closed inside
 * `revokeSessionOnRunner`, and `runnerRevoke` reports it.
 */
export async function handleRemoteOffAsync(
  root: string,
  args: { session?: unknown } | undefined
): Promise<McpToolResult | McpErrorResult> {
  const session = typeof args?.session === "string" ? args.session : undefined;
  try {
    const address = remoteToolAddress(root);
    const result = await runRemoteControlVerbAsync("off", {
      root,
      configDir: address.configDir,
      env: address.env,
      isInteractive: false,
      ...(session !== undefined ? { session } : {})
    });
    if (!result.ok && result.reason !== "deny-unconfirmed") return { error: result.message };
    const sid = result.ok ? result.sessionId ?? session : session;
    if (sid === undefined || sid.length === 0) return { ...result };
    const reached = await reachDetachedRunnerOff({ ...address, sid });
    if (!result.ok) return { error: result.message };
    return { ...result, runnerRevoke: reached.runnerRevoke };
  } catch (err) {
    return safeError(err);
  }
}

/**
 * `h2a_remote_kill`: the latch FIRST, then the detached runner.
 *
 * The latch alone stopped the next effect but left the trunk link and the socket
 * alive until `REMOTE_RUNNER_MAX_LIFETIME_MS` (two hours). `runner.via` says how
 * the runner was actually reached -- `socket`, the bounded `signal` fallback, or
 * `none`.
 */
export async function handleRemoteKillAsync(
  root: string
): Promise<McpToolResult | McpErrorResult> {
  try {
    const address = remoteToolAddress(root);
    const target = captureDetachedRunnerStopTarget(address);
    const result = runRemoteControlVerb("kill", {
      root,
      configDir: address.configDir,
      env: address.env,
      isInteractive: false
    });
    if (!result.ok && result.reason !== "deny-unconfirmed") return { error: result.message };
    const runner = await reachDetachedRunnerStop("kill", address, target);
    if (!result.ok) return { error: result.message, runner };
    return { ...result, runner };
  } catch (err) {
    return safeError(err);
  }
}

export function handleRemoteKill(
  root: string
): McpToolResult | McpErrorResult {
  return handleRemoteServiceAction("kill", root);
}

/**
 * `h2a_remote_rc` (Remote V6 increment 14): the `/h2a:rc` request, never a
 * grant. The caller names no session, flag or consent; only the human approves
 * on a trusted local prompt. The verified workspace binding (W) and that prompt
 * are later increments, so every accepted request pauses locally.
 */
export function handleRemoteRc(
  root: string,
  args: unknown
): McpToolResult | McpErrorResult {
  try {
    const refused = remoteLinkGate(root)();
    if (refused) return { error: `h2a_remote_rc: ${refused}` };
    // Fail closed: only an absent or plain empty object matches the empty schema.
    const emptyObject = typeof args === "object" && args !== null && !Array.isArray(args) && Object.keys(args).length === 0;
    if (args !== undefined && !emptyObject) {
      return { error: "h2a_remote_rc: invalid-arguments (the request takes no session, flag or consent)" };
    }
    return {
      requested: true,
      approved: false,
      state: "paused",
      reason: "workspace-not-linked",
      message: "h2a_remote_rc: paused until this workspace is linked and the human approves the named scope on a trusted local prompt; nothing is shared"
    };
  } catch (err) {
    return safeError(err);
  }
}
