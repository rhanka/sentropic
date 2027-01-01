import { isClaudeFrame } from "../../../../../trunk/claude-change.js";
import { PHONE_CALL_ID } from "../../../../../trunk/index.js";
/**
 * LH-07 outbound trunk client.
 *
 * Owns the single outbound link for one enrolled node record:
 * - Re-reads enable flag, H2A_REMOTE_OFF and local kill file before first open
 *   and before every reconnect attempt.
 * - Loads the LH-01 node key (never generates) and signs the WET-2 clause 17
 *   challenge with Ed25519 over the contract provider's canonical bytes.
 * - Validates framing, sequences (`s`), channels (`0`, `1`, `>= 2`), phases
 *   and directions strictly before dispatching any record.
 * - Delegates catalogue framing to the injected contract provider and manages
 *   per-channel monotonic credit (`TrunkCreditManager`) and instance lifecycle
 *   (`TrunkInstanceManager`).
 * - Publishes non-sensitive status and last refusal under a sibling lock.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bootRecordPath } from "../../../../link/boot-record.js";
import { PairingRenewal } from "../../../../link/pairing-renewal.js";
import { renewPairing } from "../../../../enrolment-client/renewal.js";
import { renewalReason, type RenewalReason } from "../../../../enrolment-client/renewal-http.js";
import { canonicalLinkQueryBytes, validLinkChallenge, type LinkStateRecord } from "../../../../link/link-query.js";
import { LINK_QUERY_TIMEOUT_MS, LinkQueryWait } from "../../../../link/link-query-wait.js";

import { LockTimeoutError, withLockSync } from "../local-files/locks.js";
import { planCatalogueUpdate, type CatalogueProjection } from "./catalogue-plan.js";
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import { bootTime } from "../../../../conversation/deadline.js";
import type { Current } from "../../../../conversation/handoff.js";
import type { SummarySink } from "../../../../conversation/summary.js";
import { permitsConversation } from "../../../../conversation/wire-screen.js";
import { workstationName } from "../../../../workstation-name.js";
import {
  checkAuthorityRenewal,
  createDeadlineFloor,
  parseReadyGenerationAuthority,
  type DeadlineFloor,
  type GenerationAuthority
} from "./generation-authority.js";
import {
  invalidateRunnerAuthority,
  publishRunnerAuthority,
  readBootMs,
  type RunnerAuthorityStoreOptions
} from "./runner-authority-store.js";
import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { PhoneDesk } from "./phone.js";
import type { Revoked } from "./share-all.js";
import type { RemoteRunnerAuthorityIds } from "./authority-ids.js";
import { clearQualifiedClockAnchor, publishQualifiedClockAnchor } from "./qualified-clock-anchor.js";
import {
  clearTrunkPongAnchor,
  guardTrunkPongWindow,
  publishTrunkPongAnchorBootMs,
  readTrunkPongAnchorBootMs
} from "./trunk-pong-anchor.js";
import { localBootDeadline, type QualifiedClockSampleResult } from "./qualified-clock.js";
import {
  createChronyClockSampler,
  readQualifiedNativeClock,
  type QualifiedClockSampler,
  type QualifiedNativeClockOptions
} from "./qualified-native-clock.js";
import { loadNodeKey, resolveNodeKeyDir, type NodeKeyOptions } from "./node-key.js";
import { readRemoteControlServingState } from "./serving-state.js";
import {
  readRemoteControlKillFlag,
  remoteControlDurableKill,
  type RemoteControlDurableKillResult
} from "./service.js";
import {
  MAX_CREDIT_WINDOW_BYTES,
  MAX_CREDIT_WINDOW_RECORDS,
  TrunkCreditManager,
  type CreditAvailability
} from "./trunk-credit.js";
import {
  TrunkInstanceManager,
  type InstanceActResult
} from "./trunk-instance.js";
import {
  AUTHORITY_SYNC_DEADLINE_MS,
  AuthoritySyncStager,
  type AuthorityGrantEntry,
  type TrunkAuthorityState
} from "./trunk-authority.js";
import {
  CATALOGUE_SNAPSHOT_MAX_BYTES,
  CATALOGUE_SNAPSHOT_MAX_PARTS,
  isTrunkRecord,
  signTrunkBytes,
  TRUNK_PROTOCOL_VERSION,
  type AuthorityRenewRecord,
  type CatalogueDelta,
  type CatalogueSessionRow,
  type CatalogueSnapshotEnd,
  type CatalogueSnapshotPart,
  type CreditRecord,
  type InstanceBoundRecord,
  type InstanceRevokedRecord,
  type PropGrantRecord,
  type StateActiveRecord,
  type StateBeginRecord,
  type StateEndRecord,
  type StatePartRecord,
  type TermOpen,
  type TermOpened,
  type TrunkAuthPayload,
  type TrunkErrorRecord,
  type TrunkHelloRecord,
  type TrunkReadyRecord,
  type TrunkRecord,
  type TrunkConversationRecord,
  type TrunkTerminalRecord
} from "./types.js";

const PING_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
const LOCAL_CLOSE_GRACE_MS = 5_000;
const MAX_RECENT_LOCAL_CLOSES = 64;
const RETIRED_CHANNEL_LIMIT = 256;
/**
 * H7 (ruling Q6, audit G16): a link lost without the broker saying it let go may
 * still be held by the broker until ITS pong window closes, and dialling inside
 * that window is what gets this workstation durably quarantined. A fresh
 * handshake therefore waits until `lastBrokerPongSentBootMs + 47 000`: the
 * broker's 45 000 ms pong timeout (`trunk-v1-static.ts:139-142`) plus the margin
 * its close needs to land.
 */
export const RESUME_HOLD_OFF_MS = 47_000;
// Allow the full legacy hold-off and three seconds for fresh admission.
const LEASE_HANDOVER_MS = RESUME_HOLD_OFF_MS + 3_000;
/**
 * How often the hold-off re-reads `CLOCK_BOOTTIME`. The wait is re-checked
 * rather than slept as one timer because boottime keeps counting across the
 * suspend that caused the recovery: a single 47 s timer would wake a machine
 * that has been asleep for an hour into another 47 s of silence.
 */
const RESUME_HOLD_OFF_POLL_MS = 1_000;
/**
 * A WebSocket close reply is evidence from this peer only. A terminating
 * proxy may still be holding its own connection to the broker.
 */
const RESUME_HOLD_OFF_CLEAN_CLOSE = /^ws-close-(?!1005|1006|1015)\d{4}$/;
// These refusals confirm the broker dropped the link. Older sites can mark
// them final even though they say nothing about the workstation's credentials.
const SITE_STATE_REFUSALS: ReadonlySet<string> = new Set([
  "broker-superseded",
  "broker-fence-pending",
  "recovery-required",
  "broker-generation-unconfirmed"
]);
/**
 * A local deadline is no proof of delivery. Even a buffered renewal can
 * predate an address change. Only the peer's close can shorten the wait
 * after a local loss, and only for the socket that was closed.
 */
const RESUME_HOLD_OFF_LOST_LIVENESS: ReadonlySet<string> = new Set([
  "authority-expired",
  "pong-timeout",
  "sync-timeout",
  "clock-discontinuity",
  "enrolment-renewed",
  "write-error",
  "encode-error"
]);
const IDLE_LIVENESS_INTERVAL_MS = 5_000;
const KILL_WATCHDOG_INTERVAL_MS = 500;
const WAKE_QUIET_MS = 50;
// The broker waits 1.5 s for the kill acknowledgement before closing.
const WAKE_SCAN_LIMIT_MS = 2_000;
const BACKOFF_BASE_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000] as const;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const SITE_ENDED = "v1-timebox-expired";
const DEFINITIVE_AUTH_ERRORS = new Set([
  "unknown-enrolment",
  "enrolment-revoked",
  "not-provisioned",
  "record-expired",
  "missing-usage",
  "invalid-signature",
  "identity-mismatch",
  "tenant-mismatch",
  "mesh-mismatch",
  "endpoint-mismatch",
  "challenge-replayed",
  "challenge-mismatch",
  "unknown-challenge",
  "nonce-too-short",
  "fakes-sealed",
  "remote-control-disabled"
]);

export interface TrunkEnrolment {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
}

export interface TrunkClock {
  now(): number;
  /** Elapsed time for bounded cleanup when boot time cannot be read. */
  monotonicNow?(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TrunkConnectionHandlers {
  readonly onMessage: (frame: Uint8Array | string) => void;
  readonly onClose: (reason?: string) => void;
  readonly onError: (error: Error) => void;
}

export interface TrunkConnection {
  send(frame: Uint8Array): void;
  close(reason?: string, awaitReply?: boolean): void;
}

export interface TrunkConnector {
  open(endpoint: string, handlers: TrunkConnectionHandlers): TrunkConnection;
}

export type CatalogueEmitEvent = CatalogueProjection;

export interface TrunkCatalogueSource {
  startWatch(emit: (event: CatalogueEmitEvent) => void, summary?: SummarySink,
    authorized?: () => Promise<boolean>): void;
  stopWatch(): void;
  applyRevokedInstances(ids: readonly string[]): void;
  setInstanceStatus(instanceId: string, status: "live" | "revoked"): void;
  /** Sids whose share is currently admitted; null when unreadable. Absent sources do not filter. */
  currentShareSids?(): readonly string[] | null;
  readonly revoked?: Revoked;
}

export interface TrunkChannelContext {
  readonly linkGeneration: number;
  readonly ch: number;
  availableOutput(): CreditAvailability;
  trySendOutput(record: Record<string, unknown>, rawBytes: number): "sent" | "no-credit" | "closed";
  sendControl(record: Record<string, unknown>): boolean;
  /** Like `sendControl`, but answers the encoded bytes of the record. Zero: not sent. */
  sendMeasured(record: Record<string, unknown>, current: Current): number;
  authorized(): Promise<boolean>;
  fileControlAllowed?(): boolean;
  close(): void;
}

export type TrunkLinkTerminationCause =
  | "superseded"
  | "revoked"
  | "killed"
  | "stopped"
  | "disabled"
  | "auth-refused"
  | "hard-expired";

/** These end one transport. They say nothing about the validity of the pairing. */
export function temporaryLinkEnd(cause: string): boolean {
  return cause === "stopped" || cause === "superseded" || cause === "disabled";
}

export interface TrunkTerminalConsumer {
  onOpen(
    open: TermOpen,
    ctx: TrunkChannelContext
  ): { readonly ok: true; readonly opened?: Omit<TermOpened, "v" | "t" | "ch" | "s"> } | { readonly ok: false; readonly code: string; readonly retryable?: boolean } | void;
  onCredit?(ch: number, available: CreditAvailability): void;
  onRecord?(ch: number, record: TrunkTerminalRecord): void;
  /** The site asks for the conversation of an open channel, or grants more credit. */
  onConversationWatch?(ch: number, record: TrunkConversationRecord, changeAllowed?: boolean): void;
  /** Stop readers synchronously and report when their file operations finish. */
  stopConversations?(): Promise<void>;
  releaseAllLeases?(budgetMs: number): Promise<unknown>;
  /** Close every open channel whose share is gone, with its notice, before this link is cut. */
  closeWithdrawnChannels?(): void;
  onClose?(ch: number, reason: "peer-close" | "link"): void;
  onLinkLost?(info: { readonly linkGeneration: number; readonly reason: string; readonly at: number }): void;
  onLinkTerminated?(info: { readonly cause: TrunkLinkTerminationCause; readonly at: number }): void;
  onLinkReady?(info: { readonly linkGeneration: number; readonly at: number }): void;
  /**
   * H7 (ruling Q6): register the recovery to run when the terminal input detects
   * a clock discontinuity. The consumer is built before this client, so the
   * client installs its callback instead of being handed one.
   */
  onClockDiscontinuity?(
    listener: ((info: { readonly reason: "clock-jump" | "clock-uncertain" }) => void) | null
  ): void;
}

export interface TrunkInstanceBindPayload {
  readonly meshId: string;
  readonly endpoint: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly nodeId: string;
  readonly instanceId: string;
  readonly instancePublicKey: string;
  readonly bindNonce: string;
}

export interface PreparedCatalogueRecord {
  readonly record: CatalogueSnapshotPart | CatalogueSnapshotEnd | CatalogueDelta;
  readonly encodedBytes: number;
  readonly nextCursor: unknown;
}

export interface TrunkContractProvider {
  readonly wet2TextHash?: string;
  readonly maxCatalogueRecordBytes: number;
  readonly maxSignallingRecordBytes?: number;
  readonly maxTermOutRawBytes?: number;
  readonly maxRecordBytes?: number;
  encodeFrame(record: TrunkRecord | Record<string, unknown>): Uint8Array;
  decodeFrame(frame: Uint8Array | string): { readonly ok: true; readonly record: TrunkRecord; readonly encodedBodyBytes: number } | { readonly ok: false; readonly code: string; readonly discardedSequence?: number };
  canonicalAuthBytes(payload: TrunkAuthPayload): Uint8Array;
  canonicalInstanceBindBytes(payload: TrunkInstanceBindPayload): Uint8Array;
  canonicalStateRecordBytes(record: unknown): Uint8Array;
  measureJcsBytes(value: unknown): number;
  planCatalogueSnapshot(request: {
    readonly nodeId: string;
    readonly snapId: string;
    readonly rows: readonly CatalogueSessionRow[];
    readonly truncatedRows: number;
  }): { readonly partCount: number; readonly totalEncodedBytes: number };
  prepareNextCatalogueRecord(
    request:
      | {
          readonly mode: "snapshot";
          readonly nodeId: string;
          readonly snapId: string;
          readonly rows: readonly CatalogueSessionRow[];
          readonly truncatedRows: number;
          readonly cursor: unknown;
          readonly excludeSids?: readonly string[];
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        }
      | {
          readonly mode: "delta";
          readonly nodeId: string;
          readonly removes: readonly string[];
          readonly upserts: readonly CatalogueSessionRow[];
          readonly cursor: unknown;
          readonly excludeSids?: readonly string[];
          readonly nextCatSeq: number;
          readonly nextSeq: number;
        }
  ): PreparedCatalogueRecord | null;
}

export interface TrunkAuditEvent {
  readonly kind: string;
  readonly at: number;
  readonly meshId: string;
  readonly tenantId: string;
  readonly enrolmentRef: string;
  readonly instanceId?: string;
  readonly instanceHandle?: string;
  readonly fingerprint?: string;
  readonly reason?: string;
  readonly linkGeneration?: number;
}

export interface TrunkLinkRefusal {
  readonly code: string;
  readonly instanceId?: string;
  readonly instanceHandle?: string;
  readonly at: number;
}

export interface TrunkLinkStatus {
  readonly withheldShares?: number;
  readonly noNative?: true;
  readonly state: string;
  readonly linkGeneration?: number;
  readonly reason?: string;
  readonly requiresEnrolment?: boolean;
  readonly updatedAt: number;
  readonly lastRefusal?: TrunkLinkRefusal;
  /**
   * Q3/G8: whether the workstation's UTC clock qualified for this link, and
   * either the bound it obtained or the reason it was refused. Reported
   * locally only: the broker wire carries no clock field.
   */
  readonly clockQualified?: boolean;
  readonly utcErrorBoundMs?: number;
  readonly clockRefusalReason?: string;
  readonly clockSampledAt?: number;
}

export interface TrunkClientOptions {
  /** The local switch and the paired hard end also apply before a first ready. */
  readonly automatic?: { selected(): boolean; readonly bootDeadline: number; onDefinitiveStop?(): void };
  readonly root: string;
  /** Where `<configDir>/remote-control/share-allowlist.json` lives, if not the default. */
  readonly configDir?: string;
  readonly env: Readonly<Record<string, string | undefined>> | (() => Readonly<Record<string, string | undefined>>);
  readonly enrolment: TrunkEnrolment;
  /** The same client version source used at pairing. Defaults to this package. */
  readonly clientVersion?: string;
  readonly nodeKeyOptions?: NodeKeyOptions;
  readonly connector: TrunkConnector;
  readonly contract?: TrunkContractProvider;
  readonly clock: TrunkClock;
  readonly random?: () => number;
  readonly catalogue: TrunkCatalogueSource;
  /** Answers an authorized phone. Absent: its calls are ignored. */
  readonly phone?: PhoneDesk;
  readonly terminalConsumer?: TrunkTerminalConsumer;
  /**
   * BRIEF §8: the native host's authorization for every PTY effect, carried so
   * the consumer and the boundary share one object. Absent leaves the
   * terminal bridge on its fail-closed default.
   */
  readonly runnerAuthority?: RunnerAuthorityCheck;
  /**
   * BRIEF §7 / Q2: where the qualified clock sample is read at `ready` and on
   * every renewal. Production reads live `chronyc -n tracking`; this option is
   * the seam a test pins. `qualifiedClockSources` below is the older
   * synchronous seam and is still honoured.
   */
  readonly clockSampler?: QualifiedClockSampler;
  /**
   * BRIEF §7: the readings a qualified sample is built from, when the caller
   * holds them itself. Injectable so a test can pin a sample.
   */
  readonly qualifiedClockSources?: QualifiedNativeClockOptions;
  readonly onEnrolmentRevoked?: (enrolment: TrunkEnrolment) => void;
  /**
   * H9 (review amendment 11): every terminal end of the link, to a listener that
   * is NOT the terminal consumer.
   *
   * The consumer releases leases; this is what the runner (and through it the
   * detached worker) needs in order to leave. One callback, both consumers:
   * without it a killed worker kept a whole process resident on a link the
   * broker had already dropped.
   */
  readonly onLinkTerminated?: (info: {
    readonly cause: TrunkLinkTerminationCause;
    readonly at: number;
  }) => void;
  readonly onAudit?: (event: TrunkAuditEvent) => void;
  readonly onLinkEvent?: (event: {
    readonly kind: string;
    readonly at: number;
    readonly linkGeneration?: number;
    readonly reason?: string;
    readonly outageMs?: number;
  }) => void;
  readonly protocolVersions?: readonly number[];
  /**
   * Where the durable runner authority lives (BRIEF §8). Defaults to the plain
   * `root`/`env` pair, which is what `remote up` uses.
   */
  readonly authorityStore?: RunnerAuthorityStoreOptions;
  /** Incarnation token of the runner that owns the slot, propagated into the durable authority. */
  readonly runnerIncarnation?: string;
}

export function linkStatusFilePath(root: string, access: "read" | "write" = "read"): string {
  return bootRecordPath(join(root, "remote-control", "link-status.json"), access);
}

function sanitizeStatus(raw: unknown): TrunkLinkStatus | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r["state"] !== "string" || typeof r["updatedAt"] !== "number" || !Number.isFinite(r["updatedAt"])) {
    return undefined;
  }
  const out: {
    state: string;
    withheldShares?: number;
    noNative?: true;
    linkGeneration?: number;
    reason?: string;
    requiresEnrolment?: boolean;
    updatedAt: number;
    lastRefusal?: TrunkLinkRefusal;
    clockQualified?: boolean;
    utcErrorBoundMs?: number;
    clockRefusalReason?: string;
    clockSampledAt?: number;
  } = {
    state: r["state"],
    updatedAt: r["updatedAt"]
  };
  if (typeof r["linkGeneration"] === "number" && Number.isSafeInteger(r["linkGeneration"])) {
    out.linkGeneration = r["linkGeneration"];
  }
  if (typeof r["reason"] === "string") {
    out.reason = r["reason"];
  }
  if (typeof r["withheldShares"] === "number" && Number.isSafeInteger(r["withheldShares"]) && r["withheldShares"] >= 0) {
    out.withheldShares = r["withheldShares"];
    if (out.withheldShares > 0 && r["noNative"] === true) out.noNative = true;
  }
  if (typeof r["requiresEnrolment"] === "boolean") {
    out.requiresEnrolment = r["requiresEnrolment"];
  }
  if (r["lastRefusal"] && typeof r["lastRefusal"] === "object" && !Array.isArray(r["lastRefusal"])) {
    const lr = r["lastRefusal"] as Record<string, unknown>;
    if (typeof lr["code"] === "string" && typeof lr["at"] === "number" && Number.isFinite(lr["at"])) {
      out.lastRefusal = {
        code: lr["code"],
        ...(typeof lr["instanceId"] === "string" ? { instanceId: lr["instanceId"] } : {}),
        ...(typeof lr["instanceHandle"] === "string" ? { instanceHandle: lr["instanceHandle"] } : {}),
        at: lr["at"]
      };
    }
  }
  if (typeof r["clockQualified"] === "boolean") {
    out.clockQualified = r["clockQualified"];
    // A bound and a refusal are alternatives, never a pair: the record cannot
    // claim a qualified clock with a refusal reason attached, nor an
    // unqualified one with a bound.
    if (r["clockQualified"] && typeof r["utcErrorBoundMs"] === "number" && Number.isSafeInteger(r["utcErrorBoundMs"])) {
      out.utcErrorBoundMs = r["utcErrorBoundMs"];
    }
    if (!r["clockQualified"] && typeof r["clockRefusalReason"] === "string") {
      out.clockRefusalReason = r["clockRefusalReason"];
    }
  }
  if (typeof r["clockSampledAt"] === "number" && Number.isFinite(r["clockSampledAt"])) {
    out.clockSampledAt = r["clockSampledAt"];
  }
  return out;
}

function readLinkStatusUnlocked(file: string): TrunkLinkStatus | undefined {
  if (!existsSync(file)) return undefined;
  try {
    return sanitizeStatus(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return undefined;
  }
}

export function readLinkStatusFile(root: string, options?: { readonly timeoutMs?: number }): TrunkLinkStatus | undefined {
  const file = linkStatusFilePath(root);
  if (!existsSync(file)) return undefined;
  try {
    return withLockSync(
      join(dirname(file), ".lock"),
      () => readLinkStatusUnlocked(file),
      { timeoutMs: options?.timeoutMs ?? 250 }
    );
  } catch {
    return readLinkStatusUnlocked(file);
  }
}

// Resolve the conditional clear under the status lock, including after a busy retry.
const CLEAR_REFRESH_REFUSED = Symbol("clear-refresh-refused");
type LinkStatusPatch = Partial<Omit<TrunkLinkStatus, "reason">> & { reason?: string | typeof CLEAR_REFRESH_REFUSED };

export function writeLinkStatusFile(
  root: string,
  patch: LinkStatusPatch,
  options?: { readonly timeoutMs?: number; readonly initial?: Pick<TrunkLinkStatus, "state" | "linkGeneration"> }
): { readonly ok: boolean; readonly busy?: boolean; readonly status?: TrunkLinkStatus } {
  try {
    const file = linkStatusFilePath(root, "write");
    const dir = dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    const status = withLockSync(
      join(dir, ".lock"),
      () => {
        const existing = readLinkStatusUnlocked(file);
        if (existing && patch.updatedAt !== undefined && patch.updatedAt < existing.updatedAt) return existing;
        const merged = sanitizeStatus({
          ...(existing ?? options?.initial),
          ...patch,
          ...(patch.reason === CLEAR_REFRESH_REFUSED && {
            reason: existing?.reason === "refresh-refused" ? undefined : existing?.reason
          }),
          state: patch.state ?? existing?.state ?? options?.initial?.state ?? "idle",
          updatedAt: patch.updatedAt ?? existing?.updatedAt ?? Date.now()
        })!;
        const tmp = join(dir, `.link-status.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
        writeFileSync(tmp, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
        try {
          chmodSync(tmp, 0o600);
        } catch {
          // ignore
        }
        renameSync(tmp, file);
        return merged;
      },
      { timeoutMs: options?.timeoutMs ?? 250 }
    );
    return { ok: true, status };
  } catch (err) {
    if (err instanceof LockTimeoutError) {
      return { ok: false, busy: true };
    }
    return { ok: false };
  }
}

type InFlightCatalogueSeries =
  | {
      readonly mode: "snapshot";
      readonly snapId: string;
      readonly projection: CatalogueProjection;
      cursor: unknown;
      readonly sentSids: Set<string>;
      sentEndTruncatedRows?: number;
    }
  | {
      readonly mode: "delta";
      readonly projection: CatalogueProjection;
      readonly removes: readonly string[];
      readonly upserts: readonly CatalogueSessionRow[];
      cursor: unknown;
      readonly sentSids: Set<string>;
      sentEndTruncatedRows?: number;
    };

interface PendingAuthoritySnapshot {
  readonly syncGeneration: number;
  readonly stateRevision: number;
  readonly imageSha256: string;
  readonly grants: readonly AuthorityGrantEntry[];
}

interface SyncConnectionState {
  generation: number;
  state: "idle" | "staging" | "applied" | "active";
  initialCompleted: boolean;
  stager: AuthoritySyncStager | null;
  pending: PendingAuthoritySnapshot | null;
}

interface ChannelAllocation {
  readonly sid: string;
  attachment?: Pick<TermOpened, "generation" | "incarnation">;
}

interface ActiveConnectionState {
  readonly id: number;
  handle: TrunkConnection | null;
  earlyOutboundQueue: Uint8Array[];
  closed: boolean;
  phase: "awaiting-hello" | "awaiting-link-state" | "awaiting-ready" | "syncing" | "ready";
  readonly probe: boolean;
  queryWait?: LinkQueryWait;
  query?: TrunkAuthPayload;
  /** Server-time reading of the last `hello`/`ready`, epoch milliseconds. */
  serverTimeMs: number;
  /** Boot time at which `serverTimeMs` was read; null when there is no usable reading. */
  serverTimeAnchorBootMs: number | null;
  expectedInboundSeq: number;
  outboundSeq: number;
  /** Encoded size of the last record, as the credit of the site counts it. */
  lastBodyBytes: number;
  linkGeneration?: number;
  /** The generation authority `ready` bound this link to (BRIEF §4). */
  authority: GenerationAuthority | null;
  /** Monotone floor on the session hard deadline (BRIEF §4, §7). */
  hardDeadlineFloor: DeadlineFloor | null;
  loadedPrivateKeyPem: string;
  credit: TrunkCreditManager;
  activeChannels: Map<number, ChannelAllocation>;
  recentCloses: Map<number, ChannelAllocation & { at: number }>;
  retiredChannels: Set<number>;
  watching: boolean;
  watchPending?: boolean;
  watchNumber: number;
  lastPongAt: number;
  pingTimer: unknown;
  pongTimer: unknown;
  wakeLoss?: "pong-timeout" | "sync-timeout" | "clock-discontinuity" | "broker-superseded" | typeof SITE_ENDED;
  livenessTimer: unknown;
  killWatchdogTimer: unknown;
  syncDeadlineTimer: unknown;
  /** Fires at the authority deadline this link is bound to (BRIEF §4, §7). */
  authorityDeadlineTimer: unknown;
  handoverTimer?: unknown;
  onScanClosed?: () => void;
  draining?: {
    readonly startedBootMs: number | null;
    readonly startedAt: number;
    readonly revoked: Set<string>;
    revision: number;
  };
  sync: SyncConnectionState | null;
  /** Retain the deadline even after refusal so it can never be projected twice. */
  clockDeadlineMs?: number;
  /** The first completed sample on each connection always produces a ready audit. */
  clockQualified?: boolean;
  /** Discards a qualification that a newer `ready`/renewal overtook. */
  clockSeq: number;
  // Catalogue streaming state for this connection generation
  catSeq: number;
  delivered: CatalogueProjection | null;
  latest: CatalogueProjection | null;
  refused: CatalogueProjection | null;
  catalogueRetry?: unknown;
  catalogueInvalid?: boolean;
  inFlight: InFlightCatalogueSeries | null;
}

export class TrunkClient {
  readonly #opts: TrunkClientOptions;
  readonly #protocolVersions: readonly number[];
  readonly #random: () => number;
  #state = "idle";
  #linkGeneration: number | undefined;
  #connSeq = 0;
  #droppedLateRecords = 0;
  #activeConn: ActiveConnectionState | null = null;
  #openingAttempt = false;
  #terminalStopped = false;
  #backoffAttempt = 0;
  #reconnectTimer: unknown = null;
  #lastLostAt: number | null = null;
  /**
   * H7: the boot reading at which this workstation last proved liveness to the
   * broker — it sent a `pong`, or the link was accepted at `ready`. The
   * broker's own window starts when it last heard from us, so the hold-off is
   * measured from here and not from the moment we noticed the link was gone.
   */
  #lastBrokerPongSentBootMs: number | null = null;
  /** null permits a dial. Infinity waits for the first usable boot reading. */
  #resumeHoldOffUntilBootMs: number | null = null;
  // Support belongs to this process only. A restart may inspect one hello
  // during the restored wait. Only a new offer permits a signed question.
  #queryMode: "unknown" | "legacy" | "offered" = "unknown";
  readonly #startedBootMs: number | null;
  #pendingCloseId?: number;
  /**
   * H9 (review amendment 11): a `bye` left on this link, whichever path sent it.
   * The kill path writes its own acknowledged `bye` before the drain is asked to
   * stop the link, so a drain that only reported what `stop` itself managed to
   * write would under-report the one `bye` the broker actually waits for.
   */
  #byeFlushed = false;
  #statusRetryTimer: unknown = null;
  #pendingStatusPatch: LinkStatusPatch | null = null;
  #instanceManager: TrunkInstanceManager | null = null;
  #activeAuthority: TrunkAuthorityState | null = null;
  /**
   * Q2: the one sampler. Production runs live `chronyc -n tracking`; a caller
   * that injects a sampler (or the older synchronous sources) replaces it.
   */
  readonly #clockSampler: QualifiedClockSampler;
  #lastClockQualified = false;
  #hardDeadlineBootMs: number | null = null;
  #pairing?: PairingRenewal;
  #pairedKeyId?: string;
  #renewalFailure?: RenewalReason;
  #refreshRefused: boolean;
  #siteTimebox = false;
  #workerLifetime?: { onReady: () => void; onEnd: (cause: TrunkLinkTerminationCause) => void };
  #workerEndCause?: TrunkLinkTerminationCause;

  constructor(options: TrunkClientOptions) {
    this.#opts = options;
    this.#refreshRefused = options.enrolment.endpoint.endsWith("/trunk/v1") &&
      readLinkStatusFile(options.root, { timeoutMs: 0 })?.reason === "refresh-refused";
    this.#hardDeadlineBootMs = options.automatic?.bootDeadline ?? null;
    this.#protocolVersions = options.protocolVersions && options.protocolVersions.length > 0
      ? [...options.protocolVersions]
      : [1, 2];
    this.#random = options.random ?? Math.random;
    // The previous worker's last pong cannot postdate this start. A larger
    // uptime belongs to another boot. Allow the full broker window from
    // restart (or from the first readable boot clock).
    this.#startedBootMs = this.#bootNowMs();
    const anchor = readTrunkPongAnchorBootMs(options.root, this.#startedBootMs ?? Infinity);
    if (anchor !== null) {
      this.#resumeHoldOffUntilBootMs = this.#startedBootMs === null
        ? Infinity
        : Math.min(anchor, this.#startedBootMs) + RESUME_HOLD_OFF_MS;
    }
    this.#clockSampler =
      options.clockSampler ??
      (options.qualifiedClockSources !== undefined
        ? { sample: async () => readQualifiedNativeClock(options.qualifiedClockSources) }
        : createChronyClockSampler());
  }

  getState(): string {
    if (this.#state === "ready" && this.#activeConn && this.#fenced(this.#activeConn)) return "disconnected";
    return this.#state;
  }

  getLinkGeneration(): number | undefined {
    return this.#linkGeneration;
  }

  getDroppedLateRecordCount(): number {
    return this.#droppedLateRecords;
  }

  getHardExpiryRemainingMs(): number | null {
    // An explicit hard-expired notice is conclusive even without a clock.
    if (this.#hardDeadlineBootMs === null || this.#hardDeadlineBootMs === 0) return this.#hardDeadlineBootMs;
    const bootMs = this.#bootNowMs();
    return bootMs === null ? null : Math.max(0, this.#hardDeadlineBootMs - bootMs);
  }

  /** The worker's hard timer can fire before poll or the link's own timer. */
  waitForHardExpiryScan(budgetMs: number): Promise<void> | undefined {
    const conn = this.#activeConn;
    if (!conn?.authority || this.getHardExpiryRemainingMs() !== 0) return;
    if (!conn.draining) this.#beginDrain(conn);
    // The worker may spend only the remainder of its existing drain budget.
    return new Promise<void>(resolve => {
      const timer = this.#opts.clock.setTimeout(resolve, Math.max(0, budgetMs));
      conn.onScanClosed = () => {
        this.#opts.clock.clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Replay a handshake that completed before the worker installed its handlers. */
  watchWorkerLifetime(onReady: () => void, onEnd: (cause: TrunkLinkTerminationCause) => void): void {
    this.#workerLifetime = { onReady, onEnd };
    if (this.#workerEndCause) onEnd(this.#workerEndCause);
    else if (this.#hardDeadlineBootMs !== null) onReady();
  }

  /**
   * BRIEF §8: the check the terminal bridge must ask before each PTY effect.
   *
   * REVUE DELTA PR #691 A: the identity this answers with is the one THIS
   * link's `ready` bound it to, not the one an operator supplied and not the
   * one currently on disk. Reading the record and asking it about itself can
   * only prove "a record exists": a record a concurrent `up` rewrote under a
   * foreign broker generation passes that check and describes a link this
   * process does not hold. `undefined` when `up` supplied none, and the
   * supplied check unwrapped until a `ready` has bound this connection, which
   * the bridge treats as deny-all.
   */
  getRunnerAuthority(): RunnerAuthorityCheck | undefined {
    const supplied = this.#opts.runnerAuthority;
    if (supplied === undefined) return undefined;
    const link = this.#activeConn;
    const bound = link !== null && !link.closed ? link.authority : null;
    // Returning undefined would select the runner's fallback between dials.
    if (bound === null) return this.#pairing?.stepUpRequired
      ? () => ({ allowed: false, reason: "authority-expired" }) : supplied;
    const identity: RemoteRunnerAuthorityIds = {
      brokerGeneration: bound.brokerGeneration,
      bootId: bound.bootId,
      trunkId: bound.trunkId
    };
    return (request) => (!this.#pairing?.stepUpRequired || request.operation === "observe") &&
      !this.#terminalStopped && link && this.#activeConn === link && !this.#fenced(link)
      ? supplied(request, identity)
      : { allowed: false, reason: "authority-expired" };
  }

  getAuthority(): TrunkAuthorityState | null {
    if (!this.#activeAuthority || !this.#activeConn || this.#fenced(this.#activeConn)) return null;
    return {
      stateRevision: this.#activeAuthority.stateRevision,
      grants: this.#activeAuthority.grants.map((g) => ({
        fromMeshId: g.fromMeshId,
        fromTenantId: g.fromTenantId,
        resourceKinds: [...g.resourceKinds]
      })),
      propagationFenced: this.#activeAuthority.propagationFenced
    };
  }

  readLinkStatus(): TrunkLinkStatus | undefined {
    const status = readLinkStatusFile(this.#opts.root);
    if (status?.state === "ready" && this.#activeConn && this.#fenced(this.#activeConn)) {
      return { ...status, state: "disconnected", reason: "authority-expired" };
    }
    return status;
  }

  start(): { readonly ok: boolean; readonly reason?: string; readonly requiresEnrolment?: boolean } {
    if (this.#openingAttempt || (this.#activeConn !== null && !this.#activeConn.closed)) {
      return { ok: false, reason: "attempt-already-in-flight" };
    }
    this.#terminalStopped = false;
    this.#renewalFailure = undefined;
    this.#workerEndCause = undefined;
    this.#clearReconnectTimer();
    // A new link has flushed nothing: the latch describes THIS connection.
    this.#byeFlushed = false;
    const attempt = this.#attemptConnect();
    // A synchronous transport failure can already have queued a retry.
    // Keep the runner slot while the v1 schedule still owns recovery.
    return !attempt.ok && this.#pairing && !this.#terminalStopped ? { ok: true } : attempt;
  }

  /** Fence watches and admission while the link can still send lease releases. */
  beginStop(): Promise<void> | undefined {
    this.#terminalStopped = true;
    this.#cancelRenewal();
    this.#activeAuthority = null;
    this.#clearReconnectTimer();
    if (this.#activeConn) this.#stopWatch(this.#activeConn);
    return this.#opts.terminalConsumer?.stopConversations?.();
  }

  /**
   * H9 (ruling Q7 step 3): stop the link, and say whether the `bye` that ends it
   * actually went out. The drain reports that instead of assuming it, because a
   * `bye` written into a socket the broker never answers is not a flush.
   *
   * `bye` carries the broker's own acknowledgement shape when the stop is the
   * answer to a remote `kill`: `{ reason: 'killed', killId }`
   * (`trunk-v1-static.ts:670-682` only counts a matching explicit `bye` on the
   * same authenticated link).
   */
  stop(
    reason = "local-stop",
    bye?: { readonly reason?: string; readonly killId?: string }
  ): { readonly byeSent: boolean } {
    this.#terminalStopped = true;
    this.#cancelRenewal();
    this.#clearReconnectTimer();
    const conn = this.#activeConn;
    // A stop can race a lost admission reply. A local bye cannot confirm
    // whether the site has already accepted auth or state.applied.
    if (conn && (conn.phase === "awaiting-ready" || conn.phase === "syncing")) {
      this.#holdOffAfterLoss(conn, "local-stop", "local");
    }
    // Without the original socket, stop cannot release it. This includes
    // the interval after a failed discovery has selected legacy mode.
    const preserveWindow = this.#resumeHoldOffUntilBootMs !== null && conn?.phase !== "ready";
    if (!preserveWindow) this.#resumeHoldOffUntilBootMs = null;
    this.#pendingCloseId = undefined;
    this.#lastBrokerPongSentBootMs = null;
    // A clean stop of the actual link leaves no wait for the next worker.
    if (!preserveWindow) clearTrunkPongAnchor(this.#opts.root);
    let byeSent = false;
    if (conn && !conn.closed) {
      if (conn.phase === "ready" || conn.phase === "syncing") {
        byeSent = this.#sendRecord(conn, {
          v: TRUNK_PROTOCOL_VERSION,
          t: "bye",
          ch: 0,
          ...(bye?.reason !== undefined ? { reason: bye.reason } : {}),
          ...(bye?.killId !== undefined ? { killId: bye.killId } : {})
        });
        if (byeSent) this.#byeFlushed = true;
      }
      this.#teardownConnection(conn, reason, { notifyLoss: false });
    }
    // A `bye` this client already flushed on this link counts: on the kill path
    // it is the one the broker is waiting for, and it was written before the
    // drain arrived.
    byeSent = byeSent || this.#byeFlushed;
    const at = this.#opts.clock.now();
    this.#activeAuthority = null;
    this.#state = "stopped";
    const expired = reason === "lifetime-exceeded" && this.getHardExpiryRemainingMs() === 0;
    const finalReason = this.#renewalFailure ?? (expired ? this.#expiryReason() : reason);
    this.#persistStatus({ state: "stopped", reason: finalReason, updatedAt: at });
    this.#instanceManager?.dispose();
    this.#clearStatusRetryTimer();
    this.#emitLinkEvent({ kind: "stopped", at, reason });
    // The local drain owns exit and must flush the control reply first.
    this.#notifyLinkTerminated("stopped", at);
    return { byeSent };
  }

  bindInstance(instanceId: string): { readonly ok: boolean; readonly reason?: string } {
    if (!this.#activeConn || this.#fenced(this.#activeConn) || !this.#instanceManager) {
      return { ok: false, reason: "link-not-ready" };
    }
    if (this.#activeConn.phase !== "ready") {
      return this.#instanceManager.requestBind(instanceId);
    }
    return this.#instanceManager.requestBind(instanceId);
  }

  admitInstanceAct(instanceId: string): InstanceActResult {
    if (!this.#activeConn || this.#fenced(this.#activeConn) || !this.#instanceManager) {
      return { ok: false, reason: "link-not-ready" };
    }
    return this.#instanceManager.admitAct(instanceId);
  }

  availableOutput(ch: number): CreditAvailability {
    const conn = this.#activeConn;
    if (!conn || this.#fenced(conn) || conn.phase !== "ready") {
      return { records: 0, bytes: 0 };
    }
    if (ch !== 1 && !conn.activeChannels.has(ch)) {
      return { records: 0, bytes: 0 };
    }
    return conn.credit.availableOutput(ch);
  }

  trySendOutput(ch: number, record: Record<string, unknown>, rawBytes: number): "sent" | "no-credit" | "closed" {
    const conn = this.#activeConn;
    if (!conn || conn.closed || conn.phase !== "ready") {
      return "closed";
    }
    const allocation = conn.activeChannels.get(ch);
    if (ch < 2 || !allocation) {
      return "closed";
    }
    if (!conn.credit.canSendOutput(ch, rawBytes)) {
      return "no-credit";
    }
    const sent = this.#sendRecord(conn, { ...record, v: TRUNK_PROTOCOL_VERSION, ch },
      record.t === "term.out" ? () => conn.activeChannels.get(ch) === allocation : undefined);
    if (!sent) {
      return "closed";
    }
    conn.credit.recordSentOutput(ch, rawBytes);
    return "sent";
  }

  sendControl(ch: number, record: Record<string, unknown>): boolean {
    const conn = this.#activeConn;
    if (!conn || conn.closed || conn.phase !== "ready") {
      return false;
    }
    const allocation = conn.activeChannels.get(ch);
    if (ch >= 2 && !allocation) {
      return false;
    }
    // A stop, expiry or remap can intervene even during encoding. Check at
    // the same socket boundary as output, including errors sent after teardown.
    const terminal = record.t === "term.opened" || record.t === "term.gap" || record.t === "x-term-size" ||
      record.t === "term.exit" || record.t === "term.close" || record.t === "err";
    return this.#sendRecord(conn, { ...record, v: TRUNK_PROTOCOL_VERSION, ch },
      terminal && allocation ? () => conn.activeChannels.get(ch) === allocation : undefined);
  }

  closeChannel(ch: number): void {
    const conn = this.#activeConn;
    if (!conn || conn.closed) return;
    const allocation = conn.activeChannels.get(ch);
    if (allocation) {
      conn.activeChannels.delete(ch);
      this.#handoverIfIdle(conn);
      conn.credit.closeChannel(ch);
      conn.retiredChannels.add(ch);
      if (conn.retiredChannels.size > RETIRED_CHANNEL_LIMIT) {
        conn.retiredChannels.delete(conn.retiredChannels.values().next().value!);
      }
      const now = this.#bootNowMs();
      if (now === null) return;
      const recent = conn.recentCloses;
      recent.set(ch, { ...allocation, at: now });
      if (recent.size > MAX_RECENT_LOCAL_CLOSES) recent.delete(recent.keys().next().value!);
    }
  }

  // A final credit or close may cross even a refused open. Other traffic
  // needs a recent local close. The peer's ordered close ends both windows.
  #handleUnallocatedChannel(conn: ActiveConnectionState, rec: TrunkRecord): void {
    if (conn.retiredChannels.has(rec.ch) && (rec.t === "credit" || rec.t === "term.close")) {
      if (rec.t === "term.close") {
        conn.retiredChannels.delete(rec.ch);
        conn.recentCloses.delete(rec.ch);
      }
      this.#droppedLateRecords++;
      return;
    }
    const closed = conn.recentCloses.get(rec.ch);
    const now = this.#bootNowMs();
    const control = rec.t === "term.ctl" || rec.t === "term.in.sync";
    if (!closed || now === null || now < closed.at || now - closed.at >= LOCAL_CLOSE_GRACE_MS ||
        (!closed.attachment && !control && !rec.t.startsWith("x-"))) {
      this.#closeProtocolError(conn, "unallocated-channel");
      return;
    }
    this.#droppedLateRecords++;
    if (control) {
      // Refuse the outstanding operation without dispatching it to the host
      // or claiming a release. Before term.opened only the original sid is known.
      this.#sendRecord(conn, {
        t: "err", ch: rec.ch, sid: closed.sid, ...closed.attachment, code: "channel-not-ready", retryable: false
      });
    }
  }

  #resolveEnv(): Readonly<Record<string, string | undefined>> {
    return typeof this.#opts.env === "function" ? this.#opts.env() : this.#opts.env;
  }

  /**
   * Where the durable runner authority lives. An explicit `authorityStore` wins;
   * otherwise it follows the NODE KEY (`nodeKeyOptions`, or this client's own
   * `configDir`/`env`), which is the same store the share gate and the runner
   * lock address. It must never fall back to a bare `{}`: that resolves to the
   * host's real `~/.config/h2a/remote-control`, where a test or a second runner
   * would fence the operator's live authority.
   */
  #authorityStoreOptions(): RunnerAuthorityStoreOptions {
    if (this.#opts.authorityStore !== undefined) return this.#opts.authorityStore;
    const nodeKeyOptions = this.#opts.nodeKeyOptions;
    if (nodeKeyOptions !== undefined) {
      return {
        ...(nodeKeyOptions.configDir !== undefined ? { configDir: nodeKeyOptions.configDir } : {}),
        env: nodeKeyOptions.env ?? this.#resolveEnv()
      };
    }
    return this.#exclusionsLocation();
  }

  /**
   * Fence the durable authority. Every way a link stops serving — supersede,
   * revocation, kill, auth refusal, the kill switch, a lost link or an expired
   * authority — must leave nothing readable behind it, or lane A would authorize
   * an effect under an authority this workstation no longer holds.
   */
  #fenceRunnerAuthority(): void {
    invalidateRunnerAuthority(this.#authorityStoreOptions());
    clearQualifiedClockAnchor({ root: this.#opts.root });
  }

  #releaseControl(): void {
    void this.#opts.terminalConsumer?.releaseAllLeases?.(1000).catch(() => undefined);
  }

  // A read can deny access immediately without starting a timer or writing
  // records. Only an event on the link may start the terminal scan.
  #fenced(conn: ActiveConnectionState): boolean {
    if (conn.closed || conn.draining) return true;
    if (!conn.authority) return false;
    const server = this.#serverClock(conn);
    return !server || server.serverNowMs >= conn.authority.authorityExpiresAtMs ||
      server.serverNowMs >= (conn.hardDeadlineFloor?.current() ?? 0) ||
      this.#hardDeadlineBootMs === null || server.bootMs >= this.#hardDeadlineBootMs;
  }

  #fenceIfExpired(conn: ActiveConnectionState): boolean {
    if (!this.#fenced(conn)) return false;
    if (!conn.closed && !conn.draining) this.#beginDrain(conn);
    return true;
  }

  #beginDrain(conn: ActiveConnectionState): void {
    conn.draining = {
      startedBootMs: this.#bootNowMs(),
      startedAt: this.#opts.clock.monotonicNow?.() ?? performance.now(),
      revoked: new Set(),
      revision: 0
    };
    conn.clockSeq++;
    this.#clearAuthorityDeadline(conn);
    this.#state = "disconnected";
    this.#activeAuthority = null;
    this.#fenceRunnerAuthority();
    this.#releaseControl();
    // Only the transport stays open for buffered stops. No conversation
    // reader or catalogue poll may outlive the authority it was using.
    this.#closeConsumers(conn);
    this.#persistStatus({ state: this.#state, reason: "authority-expired", updatedAt: this.#opts.clock.now() });
    this.#waitForStop(conn, WAKE_QUIET_MS);
  }

  #waitForStop(conn: ActiveConnectionState, delayMs: number): void {
    this.#clearAuthorityDeadline(conn);
    conn.authorityDeadlineTimer = this.#opts.clock.setTimeout(() => {
      conn.authorityDeadlineTimer = null;
      if (this.#activeConn !== conn || conn.closed) return;
      if (this.getHardExpiryRemainingMs() === 0) {
        return this.#handleTerminalCause(conn, "hard-expired", "hard-expired");
      }
      // A liveness timeout retains its original reconnect hold-off.
      this.#handleConnectionLoss(conn, conn.wakeLoss ?? "authority-expired", true);
    }, delayMs);
  }

  /** Stop serving when the authority this link was bound to has passed. */
  #armAuthorityDeadline(conn: ActiveConnectionState, expiresAtMs: number): void {
    this.#clearAuthorityDeadline(conn);
    // An unreadable server clock leaves no time to serve.
    const delayMs = Math.max(0, expiresAtMs - (this.#serverClock(conn)?.serverNowMs ?? expiresAtMs));
    conn.authorityDeadlineTimer = this.#opts.clock.setTimeout(() => {
      conn.authorityDeadlineTimer = null;
      if (this.#activeConn !== conn || conn.closed) return;
      if (delayMs > 2_147_483_647) return this.#armAuthorityDeadline(conn, expiresAtMs);
      // Timers can run before poll, even at exact expiry or with no clock
      // reading. Fence now and let an already queued stop win in every case.
      this.#beginDrain(conn);
    }, Math.min(delayMs, 2_147_483_647));
  }

  #clearAuthorityDeadline(conn: ActiveConnectionState): void {
    if (conn.authorityDeadlineTimer !== null) {
      this.#opts.clock.clearTimeout(conn.authorityDeadlineTimer);
      conn.authorityDeadlineTimer = null;
    }
  }

  /** The opt-in store this runner reads and revokes: the same one `on`/`off` use. */
  #exclusionsLocation(): { readonly configDir?: string; readonly env: Readonly<Record<string, string | undefined>> } {
    const configDir = this.#opts.configDir ?? this.#opts.nodeKeyOptions?.configDir;
    return {
      ...(configDir !== undefined ? { configDir } : {}),
      env: this.#resolveEnv()
    };
  }

  #checkPreConnectGuards(checkServing = false): { readonly ok: true; readonly env: Readonly<Record<string, string | undefined>> } | { readonly ok: false; readonly reason: string } {
    const env = this.#resolveEnv();
    // For a supervised worker the service environment can pause, never revoke.
    if (!this.#opts.automatic && isRemoteControlKilledByEnv(env)) {
      const at = this.#opts.clock.now();
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      const kill = remoteControlDurableKill(this.#opts.root, this.#exclusionsLocation(), { confirmation: "immediate" });
      if (!kill.ok) this.#emitAudit({ kind: "kill-unconfirmed", reason: kill.reason });
      this.#state = "killed";
      this.#persistStatus({ state: "killed", reason: "killed-by-env", updatedAt: at });
      this.#emitAudit({ kind: "kill-switch-env", reason: "killed-by-env" });
      this.#emitLinkEvent({ kind: "killed", at, reason: "killed-by-env" });
      this.#fenceRunnerAuthority();
      this.#notifyTermination("killed", at);
      return { ok: false, reason: "killed-by-env" };
    }
    if (!isRemoteControlEnabled(env) || this.#opts.automatic?.selected() === false ||
        (checkServing && !readRemoteControlServingState(this.#opts.root).serving)) {
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      // Remote control is off: nothing local may keep authorizing effects.
      this.#fenceRunnerAuthority();
      this.#state = "disabled";
      this.#notifyTermination("disabled", this.#opts.clock.now());
      return { ok: false, reason: "remote-control-disabled" };
    }
    if (readRemoteControlKillFlag(this.#opts.root).kill) {
      const at = this.#opts.clock.now();
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      this.#state = "killed";
      this.#persistStatus({ state: "killed", reason: "killed", updatedAt: at });
      this.#emitAudit({ kind: "kill-switch-file", reason: "killed" });
      this.#emitLinkEvent({ kind: "killed", at, reason: "killed" });
      this.#fenceRunnerAuthority();
      this.#notifyTermination("killed", at);
      return { ok: false, reason: "killed" };
    }
    if (!this.#opts.contract) {
      this.#state = "contract-unavailable";
      this.#persistStatus({ state: "contract-unavailable", reason: "contract-unavailable", updatedAt: this.#opts.clock.now() });
      return { ok: false, reason: "contract-unavailable" };
    }
    return { ok: true, env };
  }

  #loadKey(env: Readonly<Record<string, string | undefined>>) {
    const options = { ...this.#opts.nodeKeyOptions, env: this.#opts.nodeKeyOptions?.env ?? env };
    const key = loadNodeKey(options);
    return key.state === "missing" ? loadNodeKey(options) : key;
  }

  #cancelRenewal(): void {
    this.#pairing?.stop();
    this.#pairing = undefined;
    this.#refreshRefused = false;
  }

  #setRefreshRefused(refused: boolean): void {
    if (this.#refreshRefused === refused) return;
    this.#refreshRefused = refused;
    this.#persistStatus({ state: this.#state, reason: refused ? "refresh-refused" : CLEAR_REFRESH_REFUSED,
      updatedAt: this.#opts.clock.now() });
  }

  #drainDownThroughWorker(): boolean {
    if (!this.#workerLifetime) return false;
    if (!this.#terminalStopped) {
      // The durable down already fences local effects. Keep the transport for
      // the worker's ordered lease releases and bye, even before socket stop.
      this.#terminalStopped = true;
      this.#cancelRenewal();
      this.#activeAuthority = null;
      this.#clearReconnectTimer();
      if (this.#activeConn) this.#stopWatch(this.#activeConn);
      this.#workerLifetime.onEnd("disabled");
    }
    return true;
  }

  #renewalEnabled(): boolean {
    if (this.#terminalStopped) return false;
    const env = this.#resolveEnv();
    if ((!this.#opts.automatic && isRemoteControlKilledByEnv(env)) || readRemoteControlKillFlag(this.#opts.root).kill) {
      this.#handleTerminalCause(this.#activeConn, "killed", "killed");
      return false;
    }
    const serving = readRemoteControlServingState(this.#opts.root);
    if (!isRemoteControlEnabled(env) || this.#opts.automatic?.selected() === false || !serving.serving) {
      if (serving.reason === "down" && this.#drainDownThroughWorker()) return false;
      this.#handleTerminalCause(this.#activeConn, "disabled", "remote-control-disabled");
      return false;
    }
    return true;
  }

  #createRenewal(keyId: string): PairingRenewal {
    this.#pairedKeyId = keyId;
    const binding = this.#opts.enrolment;
    const directory = resolveNodeKeyDir({ ...this.#opts.nodeKeyOptions,
      env: this.#opts.nodeKeyOptions?.env ?? this.#resolveEnv() });
    return new PairingRenewal({
      clock: this.#opts.clock, boot: () => this.#bootNowMs(), random: this.#random,
      pausesAtSiteEnd: !!this.#opts.automatic,
      renew: async (signal, force, checkStepUp) => {
        const pairedKey = () => {
          const key = this.#loadKey(this.#resolveEnv());
          // An I/O or parse failure proves no loss. Abort this exchange and
          // retry from the challenge, never sign with a previously read key.
          if (key.state === "invalid") throw new Error("node-key-unreadable");
          return key.state === "present" && key.nodeId === binding.nodeId && key.keyId === keyId ? key : null;
        };
        const key = pairedKey();
        if (!key) return { kind: "stop", reason: "node-key-unavailable" };
        const result = await renewPairing({
          binding, directory, privateKeyPem: key.privateKeyPem, signal, force, checkStepUp,
          clientVersion: this.#opts.clientVersion,
          enabled: () => {
            if (!this.#renewalEnabled() || (this.#activeConn && this.#fenceIfExpired(this.#activeConn))) return false;
            if (!this.#pairing?.canProve()) return false;
            if (pairedKey()) return true;
            this.#refuseRenewal("node-key-unavailable");
            return false;
          },
          random: this.#random, now: () => this.#opts.clock.now(),
        });
        if (!signal.aborted) {
          if (result.kind === "retry" && result.refused && !result.stepUp) this.#setRefreshRefused(true);
          if (result.kind === "renewed" && !result.cached) this.#setRefreshRefused(false);
        }
        return result;
      },
      verification: pending => {
        if (pending) this.#releaseControl();
        this.#persistStatus({ state: this.#state, reason: pending ? "step-up-required" : undefined,
          updatedAt: this.#opts.clock.now() });
      },
      renewed: waiting => {
        if (!this.#renewalEnabled() || !this.#pairing) return;
        this.#updateLifetime(this.#pairing.workerDeadline);
        const conn = this.#activeConn;
        if (!conn) {
          if (waiting) this.#scheduleReconnectWithDelay(0);
          return;
        }
        this.#handover(conn);
      },
      refused: reason => this.#refuseRenewal(reason)
    });
  }

  #handoverIfIdle(conn: ActiveConnectionState): void {
    if (conn.handoverTimer === undefined || conn.activeChannels.size) return;
    // Finish any last channel reply before sending the goodbye.
    this.#opts.clock.clearTimeout(conn.handoverTimer);
    conn.handoverTimer = this.#opts.clock.setTimeout(() => this.#handover(conn), 0);
  }

  #handover(conn: ActiveConnectionState): void {
    if (conn.handoverTimer !== undefined) this.#opts.clock.clearTimeout(conn.handoverTimer);
    conn.handoverTimer = undefined;
    const cutoff = conn.hardDeadlineFloor?.current();
    if (this.#activeConn !== conn || conn.phase !== "ready" || this.#siteTimebox || !cutoff ||
        !this.#pairing?.outlives(cutoff) || !this.#renewalEnabled() || this.#fenceIfExpired(conn)) return;
    // Remote freezes approval at ready. HTTP changes the next admission
    // only. Leave active terminal and conversation channels on this one.
    const remaining = cutoff - (this.#serverClock(conn)?.serverNowMs ?? cutoff) - LEASE_HANDOVER_MS;
    if (conn.activeChannels.size && remaining > 0) {
      conn.handoverTimer = this.#opts.clock.setTimeout(() => this.#handover(conn), Math.min(remaining, 60_000));
      return;
    }
    this.#sendRecord(conn, { t: "bye", ch: 0 });
    if (!conn.draining) this.#handleConnectionLoss(conn, "enrolment-renewed", true);
  }

  #updateLifetime(deadline: number | null): void {
    if (this.#hardDeadlineBootMs === 0) return;
    this.#hardDeadlineBootMs = this.#opts.automatic
      ? Math.min(this.#opts.automatic.bootDeadline, deadline ?? Infinity) : deadline;
    this.#siteTimebox = this.#pairing?.timeboxed ?? false;
    this.#workerLifetime?.onReady();
  }

  #refuseRenewal(reason: RenewalReason): void {
    if (!this.#renewalEnabled()) return;
    this.#renewalFailure = reason;
    if (reason === "enrolment-hard-expired") this.#hardDeadlineBootMs = 0;
    // At wake the transport can still hold an earlier kill. Keep the
    // existing quiet interval, then end instead of scheduling a redial.
    if (this.#activeConn && this.#fenceIfExpired(this.#activeConn)) return;
    this.#endPairing(reason);
  }

  #endPairing(reason: RenewalReason): void {
    const state = reason === "enrolment-revoked" ? "revoked" :
      reason === "enrolment-hard-expired" ? "hard-expired" : "auth-refused";
    this.#handleTerminalCause(this.#activeConn, state, reason);
  }

  #expiryReason(): RenewalReason {
    return this.#siteTimebox && !this.#opts.automatic ? "v1-timebox-expired" : "enrolment-hard-expired";
  }

  #attemptConnect(early = false): { readonly ok: boolean; readonly reason?: string; readonly requiresEnrolment?: boolean } {
    if (this.#terminalStopped) {
      return { ok: false, reason: "stopped" };
    }
    // A restored hold-off applies even to the first admission. A probe
    // may inspect hello but cannot send ordinary auth on a legacy site.
    const probe = early || this.#queryMode === "offered";
    if (!probe && this.#resumeHoldOffRemainingMs() > 0) {
      this.#state = "disconnected";
      this.#persistStatus({
        state: "disconnected",
        reason: "resume-hold-off",
        updatedAt: this.#opts.clock.now()
      });
      this.#scheduleReconnectWithDelay(0);
      return { ok: true };
    }
    const guard = this.#checkPreConnectGuards(probe || !!this.#pairing);
    if (!guard.ok) {
      return guard;
    }
    const boot = this.#bootNowMs();
    if (boot === null) {
      this.#state = "disconnected";
      this.#scheduleReconnectWithDelay(RESUME_HOLD_OFF_POLL_MS);
      return { ok: true };
    }
    if (this.#hardDeadlineBootMs !== null && boot >= this.#hardDeadlineBootMs) {
      this.#handleTerminalCause(null, "hard-expired", "hard-expired");
      return { ok: false, reason: "hard-expired" };
    }

    const keyResult = this.#loadKey(guard.env);
    if (this.#pairing) {
      if (keyResult.state === "invalid") {
        this.#scheduleReconnectBackoff();
        return { ok: true };
      }
      if (keyResult.state !== "present" || keyResult.nodeId !== this.#opts.enrolment.nodeId ||
          keyResult.keyId !== this.#pairedKeyId) {
        this.#refuseRenewal("node-key-unavailable");
        return { ok: false, reason: "node-key-unavailable" };
      }
    }
    if (keyResult.state === "missing") {
      this.#state = "node-key-missing";
      this.#persistStatus({
        state: "node-key-missing",
        reason: "node-key-missing",
        requiresEnrolment: true,
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-key-missing", requiresEnrolment: true };
    }
    if (keyResult.state === "invalid") {
      this.#state = "node-key-invalid";
      this.#persistStatus({
        state: "node-key-invalid",
        reason: "node-key-invalid",
        requiresEnrolment: true,
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-key-invalid", requiresEnrolment: true };
    }
    if (keyResult.nodeId !== this.#opts.enrolment.nodeId) {
      this.#state = "node-id-mismatch";
      this.#persistStatus({
        state: "node-id-mismatch",
        reason: "node-id-mismatch",
        updatedAt: this.#opts.clock.now()
      });
      return { ok: false, reason: "node-id-mismatch" };
    }

    // The v1 profile pins the HTTPS origin to the WSS host. Its ordinary
    // handshake refuses a lapsed link, even inside the offline window.
    if (this.#opts.enrolment.endpoint.endsWith("/trunk/v1")) {
      this.#pairing ??= this.#createRenewal(keyResult.keyId);
      if (!this.#pairing.beforeDial(boot, this.#opts.automatic?.bootDeadline)) {
        if (!this.#terminalStopped) {
          this.#state = "connecting";
          this.#persistStatus({ state: this.#state, reason: "renewing", updatedAt: this.#opts.clock.now() });
        }
        return { ok: !this.#terminalStopped };
      }
      // Replace the runner's two-hour startup timer even when the site is
      // stopped. Only the pairing schedule can bound a never-admitted v1 link.
      if (this.#hardDeadlineBootMs === null) this.#updateLifetime(this.#pairing.workerDeadline);
    }

    // A crash can precede state.active. The previous socket's timestamp
    // cannot bound this admission, so replace it before opening the socket.
    // Probes cannot authenticate until the guard is armed on clear. They
    // must leave the previous worker's durable anchor alone while polling.
    if (!probe && !guardTrunkPongWindow(this.#opts.root)) {
      this.#state = "disconnected";
      this.#persistStatus({ state: this.#state, reason: "pong-anchor-unavailable", updatedAt: this.#opts.clock.now() });
      this.#scheduleReconnectBackoff();
      return { ok: true };
    }
    if (early) this.#queryMode = "legacy"; // Spend the one discovery dial even if the transport fails.
    this.#lastBrokerPongSentBootMs = null;
    this.#openingAttempt = true;
    const connId = ++this.#connSeq;
    this.#pendingCloseId = undefined;
    const conn: ActiveConnectionState = {
      id: connId,
      handle: null,
      earlyOutboundQueue: [],
      closed: false,
      phase: "awaiting-hello",
      probe,
      serverTimeMs: 0,
      serverTimeAnchorBootMs: null,
      expectedInboundSeq: 1,
      outboundSeq: 0,
      lastBodyBytes: 0,
      authority: null,
      hardDeadlineFloor: null,
      loadedPrivateKeyPem: keyResult.privateKeyPem,
      credit: new TrunkCreditManager(),
      activeChannels: new Map(),
      recentCloses: new Map(),
      retiredChannels: new Set(),
      watching: false,
      watchNumber: 0,
      lastPongAt: this.#opts.clock.now(),
      pingTimer: null,
      pongTimer: null,
      livenessTimer: null,
      killWatchdogTimer: null,
      syncDeadlineTimer: null,
      authorityDeadlineTimer: null,
      sync: null,
      clockSeq: 0,
      catSeq: 0,
      delivered: null,
      latest: null,
      refused: null,
      inFlight: null
    };
    this.#activeConn = conn;
    this.#state = "connecting";
    if (probe) this.#armQueryWait(conn, boot);

    let handle: TrunkConnection;
    try {
      handle = this.#opts.connector.open(this.#opts.enrolment.endpoint, {
        onMessage: (frame) => this.#onMessage(connId, frame),
        onClose: (reason) => this.#onClose(connId, reason),
        onError: (err) => this.#onError(connId, err)
      });
    } catch {
      this.#openingAttempt = false;
      this.#handleConnectionLoss(conn, "connect-error", true);
      return { ok: false, reason: "connect-error" };
    }

    this.#openingAttempt = false;
    conn.handle = handle;
    if (conn.closed) {
      try {
        handle.close("closed-during-open", this.#pendingCloseId === conn.id);
      } catch {
        // ignore
      }
      return { ok: false, reason: this.#state };
    }

    // Flush any outbound frames generated synchronously during open() (e.g. hello -> auth).
    while (conn.earlyOutboundQueue.length > 0 && !conn.closed && this.#activeConn === conn) {
      const queued = conn.earlyOutboundQueue.shift()!;
      try {
        handle.send(queued);
      } catch {
        this.#handleConnectionLoss(conn, "write-error", true);
        return { ok: false, reason: "write-error" };
      }
    }

    return { ok: true };
  }

  #sendRecord(conn: ActiveConnectionState, partial: Record<string, unknown>,
    guard?: Current | "kill-ack" | "catalogue" | { conversation: Current }): boolean {
    if (conn.closed || this.#activeConn !== conn || !this.#opts.contract) {
      return false;
    }
    const conversation = typeof guard === "object" ? guard.conversation : undefined;
    const current = typeof guard === "function" ? guard : conversation;
    if (conversation || guard === "catalogue") {
      if (!permitsConversation(partial)) return false;
    } else if (typeof partial.t === "string" && /^(?:sx\.|x-sx-|x-workstation-name$|cat\.)/.test(partial.t)) return false;
    if (guard !== "kill-ack" && this.#fenceIfExpired(conn)) return false;
    if (partial.t === "bye") {
      // A peer can forget these denials as soon as it sees the goodbye.
      // Even a plain stop withholds bye during an unrelated registry rewrite.
      // The socket still closes, but the drain cannot report a flushed bye.
      this.#mergeDrainedRevocations(conn);
      if (this.#instanceManager?.revocationsDurable() === false) return false;
    }
    const nextSeq = conn.outboundSeq + 1;
    // `partial` may carry an `s` (a prepared record, or a caller that copied a
    // wire template): the stream counter is owned by the connection, so it
    // always overwrites the caller's value. Keeping it at the end is what makes
    // `s` the dispatch sequence the peer validates, never a record's own field.
    const record = {
      ...partial,
      v: TRUNK_PROTOCOL_VERSION,
      s: nextSeq
    };
    let frame: Uint8Array;
    try {
      frame = this.#opts.contract.encodeFrame(record);
    } catch {
      this.#handleConnectionLoss(conn, "encode-error", true);
      return false;
    }
    // The last test and socket handoff run in one turn, inside the registered
    // send. Never queue a protected frame or spend its sequence on cancellation.
    // The notice carries no session content: it may still leave once an automatic agent has lost its permission.
    const notice = partial.t === "err" || partial.t === "term.close";
    if (!notice && (current || guard === "catalogue") && !this.#mayServeAutomatically(conn)) return false;
    if (current && this.#instanceManager?.isRegistryCorrupt()) return false;
    if (partial.t === "x-workstation-name" && (partial.ch !== 0 || !conn.watching ||
        typeof partial.name !== "string" ||
        partial.name !== workstationName(this.#resolveEnv().SENTROPIC_WORKSTATION_NAME, this.#opts.enrolment))) return false;
    if (current && (!conn.handle || conn.closed || this.#activeConn !== conn ||
        this.#terminalStopped || conn.phase !== "ready" || conn.outboundSeq + 1 !== nextSeq ||
        this.#fenceIfExpired(conn) || !current())) return false;
    // Reserve `s` at actual dispatch.
    conn.outboundSeq = nextSeq;
    if (partial.t === "state.applied" && conn.phase === "syncing") {
      // The broker can activate on this frame even if state.active never
      // arrives. Keep the crash guard until activation is confirmed.
      this.#lastBrokerPongSentBootMs = this.#bootNowMs();
    }
    if (conn.handle === null) {
      conn.earlyOutboundQueue.push(frame);
      return true;
    }
    try {
      conn.handle.send(frame);
      // A synchronous reply may itself have dispatched another frame.
      conn.lastBodyBytes = frame.byteLength - 4;
      return true;
    } catch {
      this.#handleConnectionLoss(conn, "write-error", true);
      return false;
    }
  }

  #onMessage(connId: number, frame: Uint8Array | string): void {
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed || !this.#opts.contract) {
      // Ignore late messages from stale/superseded connections, even if ch was reused.
      return;
    }

    const decoded = this.#opts.contract.decodeFrame(frame);
    if (!decoded.ok) {
      if ((decoded.code === "invalid-phone-record" || (conn.phase === "ready" && decoded.code === "invalid-claude-frame")) &&
          decoded.discardedSequence === conn.expectedInboundSeq) {
        conn.expectedInboundSeq += 1;
        return;
      }
      this.#closeProtocolError(conn, decoded.code);
      return;
    }
    const rec = decoded.record;
    if (!isTrunkRecord(rec)) {
      this.#closeProtocolError(conn, "invalid-record");
      return;
    }
    if (rec.s !== conn.expectedInboundSeq) {
      this.#closeProtocolError(conn, "sequence-error");
      return;
    }
    conn.expectedInboundSeq += 1;

    if (conn.authority && rec.ch === 0 && this.#pairing) {
      // Only an explicit order can latch a stop. Approval lookup can fail
      // for several reasons, including a pending verification.
      if (rec.t === "err" && (rec.code === "killed" || rec.code === "public-key-revoked")) {
        if (this.#fenceIfExpired(conn)) return;
        this.#releaseControl();
        this.#handleConnectionLoss(conn, "site-approval-lost", true);
        return;
      }
      const code = rec.t === "err" ? rec.code : rec.t === "enrol.lifecycle" ? rec.kind : null;
      if (code === "enrolment-revoked") {
        return this.#refuseRenewal("enrolment-revoked");
      }
      if (code === "step-up-required" || code === "refused-step-up-required") {
        if (!this.#fenceIfExpired(conn)) this.#pairing.requireVerification();
        return;
      }
      if (code === "enrolment-refresh-expired" || code === "enrolment-hard-expired") return this.#refuseRenewal(code);
    }

    // A hard-expired notice on a bound link ends authority immediately.
    // Read the rest of the same batch for a kill before ending the worker.
    // The pairing has its own end, so an automatic worker drains and dials again.
    if (rec.t === "enrol.lifecycle" && rec.kind === "hard-expired" && this.#opts.automatic) {
      if (!conn.authority) return this.#handleConnectionLoss(conn, SITE_ENDED, true);
      if (!this.#fenceIfExpired(conn)) this.#beginDrain(conn);
      conn.wakeLoss ??= SITE_ENDED;
    } else if (rec.t === "enrol.lifecycle" && rec.kind === "hard-expired") {
      this.#hardDeadlineBootMs = 0;
      if (!conn.authority) return this.#handleTerminalCause(conn, "hard-expired", "hard-expired");
    }
    if (this.#fenceIfExpired(conn)) {
      if (rec.t === "kill") return this.#handleTerminalCause(conn, "killed", rec.reason ?? "kill", rec.killId);
      if (rec.t === "revoked") return this.#handleTerminalCause(conn, "revoked", rec.reason ?? "revoked");
      if (rec.t === "err" && rec.ch === 0 && rec.code === "broker-superseded") {
        // The broker changed. Finish scanning for stops before retrying admission.
        conn.wakeLoss ??= rec.code;
      }
      if (rec.t === "superseded") return this.#handleTerminalCause(conn, "superseded", rec.reason ?? "superseded");
      if (rec.t === "bye") return this.#handleTerminalCause(conn, "stopped", "bye");
      // Budget on entry, arm on return. An fsync can itself outlast the
      // budget. In that case the next poll still gets one quiet interval,
      // and frames arriving past the cap can no longer reset the timer.
      const scan = conn.draining;
      if (!scan) return;
      const now = this.#bootNowMs();
      // Use only elapsed time here. A wall clock step while boot time is
      // unavailable must neither truncate the scan nor extend its cap.
      const elapsed = now !== null && scan.startedBootMs !== null && now >= scan.startedBootMs
        ? now - scan.startedBootMs
        : (this.#opts.clock.monotonicNow?.() ?? performance.now()) - scan.startedAt;
      const remaining = WAKE_SCAN_LIMIT_MS - elapsed;
      if (rec.t === "instance.revoked") {
        if (remaining <= 0 || scan.revoked.size) {
          // Already fenced. Accumulate the tail of the poll batch without
          // another blocking write ahead of a queued kill.
          scan.revoked.add(rec.instanceId);
          scan.revision = Math.max(scan.revision, rec.stateRevision);
          return;
        }
        this.#instanceManager?.onInstanceRevoked(rec);
        this.#invalidateAuthoritySyncByFloor(conn);
      }
      if (remaining > 0 && !conn.closed) this.#waitForStop(conn, Math.min(WAKE_QUIET_MS, remaining));
      return;
    }

    // A local drain may still hear a stop or a revocation on its bound socket.
    // Never re-admit, renew, or start a reader while releases are in flight.
    if (this.#terminalStopped && (!conn.authority || (rec.t !== "kill" && rec.t !== "revoked" &&
        rec.t !== "superseded" && rec.t !== "bye" && rec.t !== "instance.revoked"))) return;

    // A malformed or late permission consumes its sequence slot. It cannot
    // allocate a channel or close the link shared with the other terminals.
    if (rec.ch >= 2 && conn.phase === "ready" && !this.#mayServeAutomatically(conn)) {
      this.#sendRecord(conn, { t: "err", ch: rec.ch, code: "authority-unavailable", retryable: true });
      return;
    }
    if (this.#pairing?.stepUpRequired && rec.ch >= 2 && (rec.t === "sx.permission" ||
        rec.t === "term.in" || rec.t === "term.in.sync" || rec.t === "term.resize" || rec.t === "term.stop" ||
        (rec.t === "term.ctl" && rec.action !== "release") || (rec.t === "term.open" && rec.mode === "control"))) {
      this.#sendRecord(conn, { t: "err", ch: rec.ch, code: "refused-step-up-required", retryable: false });
      return;
    }
    if (rec.t === "sx.permission" && conn.phase === "ready") {
      if (rec.ch >= 2 && conn.activeChannels.has(rec.ch) && !conn.catalogueInvalid && !conn.queryWait) {
        this.#opts.terminalConsumer?.onConversationWatch?.(rec.ch, rec);
      }
      return;
    }

    if (rec.t === "x-sx-claude") {
      if (conn.phase === "ready" && !conn.queryWait && !conn.catalogueInvalid &&
          conn.activeChannels.has(rec.ch) && isClaudeFrame(rec, "site-to-station")) {
        this.#opts.terminalConsumer?.onConversationWatch?.(rec.ch, rec, !this.#pairing?.stepUpRequired);
      }
      return;
    }

    // Consumed in every phase. Answered only on a ready link.
    if (rec.t === "x-phone") return this.#onPhone(conn, rec as unknown as Record<string, unknown>);

    // A probe accepts only the hello, the answer or a handshake refusal.
    if (rec.t.startsWith("x-") && !conn.queryWait) {
      if (rec.ch >= 2 && !conn.activeChannels.has(rec.ch)) {
        return this.#handleUnallocatedChannel(conn, rec);
      }
      if ((rec.t === "x-sx-watch" || rec.t === "x-sx-history" || rec.t === "x-sx-options" || rec.t === "x-sx-file") && rec.ch >= 2 &&
          conn.phase === "ready" && !conn.catalogueInvalid) {
        if (rec.t === "x-sx-file") {
          this.#opts.terminalConsumer?.onConversationWatch?.(rec.ch, rec, !this.#pairing?.stepUpRequired);
        } else this.#opts.terminalConsumer?.onConversationWatch?.(rec.ch, rec as TrunkConversationRecord);
      }
      return;
    }

    // The site checks its latch before hello, at auth and again at activation.
    // Only the owner can clear it. Stay fenced and try a fresh admission at
    // the slowest backoff rate without ending the worker on this refusal.
    if (rec.ch === 0 && rec.t === "err" && rec.code === "node-quarantined") {
      if (conn.authority === null) this.#fenceRunnerAuthority();
      this.#handleConnectionLoss(conn, rec.code, false);
      this.#emitAudit({ kind: "auth-refused", reason: rec.code });
      this.#scheduleReconnectWithDelay(BACKOFF_MAX_MS);
      return;
    }

    if (conn.phase === "awaiting-link-state") {
      if (rec.t === "err" && rec.ch === 0) return this.#handleHandshakeError(conn, rec);
      if (rec.t !== "link.state") return this.#closeProtocolError(conn, "unexpected-link-state");
      return this.#handleLinkState(conn, rec);
    }

    // Phase-strict validation before any dispatch.
    if (conn.phase === "awaiting-hello") {
      if (rec.ch === 0 && rec.t === "hello") {
        this.#handleHello(conn, rec);
        return;
      }
      if (rec.ch === 0 && rec.t === "err") {
        this.#handleHandshakeError(conn, rec);
        return;
      }
      this.#closeProtocolError(conn, "unexpected-record-before-hello");
      return;
    }

    if (conn.phase === "awaiting-ready") {
      if (rec.ch === 0 && rec.t === "ready") {
        this.#handleReady(conn, rec);
        return;
      }
      if (rec.ch === 0 && rec.t === "err") {
        this.#handleHandshakeError(conn, rec);
        return;
      }
      this.#closeProtocolError(conn, "unexpected-record-before-ready");
      return;
    }

    if (rec.t === "enrol.lifecycle") return this.#closeProtocolError(conn, "invalid-record");
    if (conn.phase === "syncing") {
      this.#dispatchSyncingRecord(conn, rec);
      return;
    }

    // Phase === "ready"
    this.#dispatchReadyRecord(conn, rec);
  }

  #handleHello(conn: ActiveConnectionState, hello: TrunkHelloRecord): void {
    if (conn.queryWait?.expired(this.#bootNowMs())) return this.#closeProtocolError(conn, "link-hello-timeout");
    conn.queryWait?.cancel();
    conn.queryWait = undefined;
    const commonVersions = hello.protocolVersions.filter((v) => this.#protocolVersions.includes(v));
    if (commonVersions.length === 0) {
      this.#closeProtocolError(conn, "unsupported-protocol-version");
      return;
    }
    const selectedVersion = Math.max(...commonVersions);
    if (selectedVersion !== 1 && selectedVersion !== 2) {
      this.#closeProtocolError(conn, "unsupported-protocol-version");
      return;
    }
    if (
      hello.meshId !== this.#opts.enrolment.meshId ||
      hello.endpoint !== this.#opts.enrolment.endpoint ||
      hello.tenantId !== this.#opts.enrolment.tenantId
    ) {
      this.#closeProtocolError(conn, "hello-context-mismatch");
      return;
    }
    const offered = hello.linkQuery === 1;
    this.#queryMode = offered ? "offered" : "legacy";
    if (!offered && conn.probe) {
      // A restart probe or a rolled-back site. No outbound record, no new
      // anchor and no close evidence about the original connection.
      this.#handleConnectionLoss(conn, "resume-hold-off", false);
      return this.#scheduleReconnectWithDelay(0);
    }
    const clientTime = this.#opts.clock.now();
    // The `ready` deadlines are stamped in SERVER time, so the first moment we
    // read the server's clock is the anchor for the whole connection: a
    // handshake that takes three seconds is three seconds of the authority
    // consumed, never three seconds granted.
    this.#readServerClock(conn, hello.serverTime);
    const authPayload: TrunkAuthPayload = {
      nonce: hello.nonce,
      meshId: hello.meshId,
      endpoint: hello.endpoint,
      tenantId: hello.tenantId,
      serverTime: hello.serverTime,
      nodeId: this.#opts.enrolment.nodeId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      protocolVersions: [...this.#protocolVersions],
      clientTime
    };
    if (offered) {
      if (hello.s !== 1 || !commonVersions.includes(2) || !validLinkChallenge(authPayload)) {
        return this.#closeProtocolError(conn, "invalid-link-challenge");
      }
      conn.query = authPayload;
      const started = this.#checkProofGuards(conn, authPayload);
      if (started === null) return;
      this.#resumeHoldOffUntilBootMs ??= (this.#startedBootMs ?? started) + RESUME_HOLD_OFF_MS;
      conn.phase = "awaiting-link-state";
      this.#armQueryWait(conn, started);
      return this.#sendProof(conn, authPayload, "link.query");
    }
    if (this.#checkProofGuards(conn, authPayload) === null) return;
    conn.phase = "awaiting-ready";
    this.#sendProof(conn, authPayload, "auth");
  }

  #armQueryWait(conn: ActiveConnectionState, started: number): void {
    const wait = new LinkQueryWait(this.#opts.clock, started, () => {
      if (this.#activeConn === conn && conn.queryWait === wait) this.#handleConnectionLoss(conn, "link-query-timeout", true);
    });
    conn.queryWait = wait;
  }

  // Recheck the approved identity, serving latch and deadlines at both
  // signatures. Use the final boot reading for the answer timeout.
  #checkProofGuards(conn: ActiveConnectionState, payload: TrunkAuthPayload): number | null {
    const guard = this.#checkPreConnectGuards(true);
    if (!guard.ok) {
      this.#teardownConnection(conn, guard.reason, { notifyLoss: false });
      return null;
    }
    const key = this.#loadKey(guard.env);
    if (this.#pairing && key.state === "invalid") {
      this.#handleConnectionLoss(conn, "node-key-unreadable", true);
      return null;
    }
    const current = this.#opts.enrolment;
    if (key.state !== "present" || key.nodeId !== payload.nodeId || key.privateKeyPem !== conn.loadedPrivateKeyPem ||
        current.nodeId !== payload.nodeId || current.enrolmentRef !== payload.enrolmentRef ||
        current.endpoint !== payload.endpoint || current.tenantId !== payload.tenantId || current.meshId !== payload.meshId) {
      if (this.#pairing) this.#refuseRenewal("node-key-unavailable");
      else this.#handleHandshakeError(conn, { code: "identity-mismatch", retryable: false });
      return null;
    }
    const server = this.#serverClock(conn);
    if (!server || conn.queryWait?.expired(server.bootMs)) {
      this.#handleConnectionLoss(conn, "link-query-timeout", true);
      return null;
    }
    if (this.#hardDeadlineBootMs !== null && server.bootMs >= this.#hardDeadlineBootMs) {
      this.#handleTerminalCause(conn, "hard-expired", "hard-expired");
      return null;
    }
    return !this.#terminalStopped && this.#activeConn === conn && !conn.closed ? server.bootMs : null;
  }

  #handleLinkState(conn: ActiveConnectionState, answer: LinkStateRecord): void {
    const query = conn.query;
    if (!query || !conn.handle || answer.nonce !== query.nonce || !conn.queryWait || conn.queryWait.expired(this.#bootNowMs())) {
      return this.#closeProtocolError(conn, "invalid-link-state");
    }
    if (answer.state === "occupied") {
      this.#handleConnectionLoss(conn, "link-occupied", false);
      if (this.#resumeHoldOffRemainingMs() > 0) return this.#scheduleReconnectWithDelay(BACKOFF_MIN_MS);
      return this.#scheduleReconnectBackoff();
    }
    // A clear is the first point at which a probe might authenticate.
    // Even the initial dial's slot may have disappeared during the query.
    if (!guardTrunkPongWindow(this.#opts.root)) {
      return this.#handleConnectionLoss(conn, "pong-anchor-unavailable", true);
    }
    if (this.#checkProofGuards(conn, query) === null) return;
    conn.queryWait.cancel();
    conn.queryWait = undefined;
    const auth = { ...query, clientTime: this.#opts.clock.now() };
    if (!validLinkChallenge(auth)) return this.#closeProtocolError(conn, "invalid-link-challenge");
    conn.phase = "awaiting-ready";
    this.#sendProof(conn, auth, "auth");
  }

  #sendProof(conn: ActiveConnectionState, authPayload: TrunkAuthPayload, t: "auth" | "link.query"): void {
    const canonicalBytes = t === "link.query" ? canonicalLinkQueryBytes(authPayload) : this.#opts.contract!.canonicalAuthBytes(authPayload);
    const signature = signTrunkBytes(canonicalBytes, conn.loadedPrivateKeyPem);
    if (t === "auth") this.#pairing?.authenticating();
    this.#sendRecord(conn, {
      t,
      ch: 0,
      nodeId: authPayload.nodeId,
      enrolmentRef: authPayload.enrolmentRef,
      protocolVersions: authPayload.protocolVersions,
      clientTime: authPayload.clientTime,
      signature
    });
  }

  #handleHandshakeError(conn: ActiveConnectionState, err: Pick<TrunkErrorRecord, "code" | "retryable" | "retryAfterMs">): void {
    const code = err.code;
    this.#teardownConnection(conn, code, { notifyLoss: false });
    if (code === "handshake_busy") {
      this.#state = "handshake-busy";
      this.#persistStatus({
        state: "handshake-busy",
        reason: code,
        updatedAt: this.#opts.clock.now()
      });
      const retryDelay = Math.max(BACKOFF_MIN_MS, err.retryAfterMs ?? 60_000);
      this.#scheduleReconnectWithDelay(retryDelay);
      return;
    }
    if (this.#pairing && (code === "step-up-required" || code === "refused-step-up-required" ||
        (code === "identity-mismatch" && this.#pairing.stepUpRequired))) {
      this.#fenceRunnerAuthority();
      this.#state = "disconnected";
      this.#pairing.requireVerification();
      this.#persistStatus({ state: this.#state, reason: "step-up-required", updatedAt: this.#opts.clock.now() });
      return this.#scheduleReconnectWithDelay(60_000);
    }
    if (code === "identity-mismatch" && this.#pairing) {
      this.#fenceRunnerAuthority();
      this.#state = "disconnected";
      this.#persistStatus({ state: this.#state, reason: code, updatedAt: this.#opts.clock.now() });
      if (!this.#pairing.leaseRefused()) this.#scheduleReconnectBackoff();
      return;
    }
    // An explicit expiry answers this attempt. Only a lost auth reply
    // leaves the broker's admission uncertain for the full hold-off.
    const retryable = code === "challenge-expired" || (code === SITE_ENDED && !!this.#opts.automatic) || err.retryable || SITE_STATE_REFUSALS.has(code);
    if (!retryable || DEFINITIVE_AUTH_ERRORS.has(code)) {
      const at = this.#opts.clock.now();
      if (this.#pairing) this.#renewalFailure = renewalReason(code);
      this.#terminalStopped = true;
      this.#clearReconnectTimer();
      // The broker no longer accepts this workstation's authority: fence the
      // durable authority so nothing local keeps authorizing effects for it.
      this.#fenceRunnerAuthority();
      this.#state = "auth-refused";
      this.#persistStatus({
        state: "auth-refused",
        reason: code,
        updatedAt: at
      });
      this.#emitAudit({ kind: "auth-refused", reason: code });
      this.#notifyTermination("auth-refused", at);
      return;
    }
    // A retryable refusal is still a failed handshake. Without this write the
    // file kept whatever `up` left there, and `status` could not name a refusal
    // that only the site's owner can clear (`recovery-required`).
    this.#state = "disconnected";
    this.#persistStatus({
      state: "disconnected",
      reason: code,
      updatedAt: this.#opts.clock.now()
    });
    this.#scheduleReconnectBackoff();
  }

  #handleReady(conn: ActiveConnectionState, ready: TrunkReadyRecord): void {
    // BRIEF §4: a `ready` is only usable if it names the generation authority
    // it serves under and that authority is still live in SERVER time. There is
    // no permissive fallback: a broker that omits the fields cannot authorize
    // effects on this workstation, so the link closes instead of running
    // unbounded.
    //
    // The stamp is READ BEFORE it is judged. Judging first would measure the
    // deadlines against the reading left over from `hello`, and could accept a
    // `ready` that its own `serverTime` already shows as expired.
    const readyServerTimeMs = Date.parse(ready.serverTime);
    if (!Number.isFinite(readyServerTimeMs)) {
      this.#closeProtocolError(conn, "sync-state-invalid");
      return;
    }
    this.#readServerClock(conn, readyServerTimeMs);
    const server = this.#serverClock(conn);
    if (server === null) {
      this.#closeProtocolError(conn, "authority-unavailable");
      return;
    }
    const parse = parseReadyGenerationAuthority(ready, server.serverNowMs);
    if (!parse.ok) {
      this.#closeProtocolError(conn, parse.reason);
      return;
    }
    conn.authority = parse.authority;
    conn.hardDeadlineFloor = createDeadlineFloor(parse.hardExpiresAtMs);
    const boundExpiresAtMs = Math.min(parse.authority.authorityExpiresAtMs, conn.hardDeadlineFloor.current());
    const deadline = server.bootMs + (parse.hardExpiresAtMs - server.serverNowMs);
    this.#pairing?.admitted(parse.hardExpiresAtMs, deadline);
    this.#updateLifetime(this.#pairing ? this.#pairing.workerDeadline :
      Math.min(this.#hardDeadlineBootMs ?? deadline, deadline));
    this.#armAuthorityDeadline(conn, boundExpiresAtMs);
    conn.credit = new TrunkCreditManager({
      maxWindowRecords: MAX_CREDIT_WINDOW_RECORDS,
      maxWindowBytes: MAX_CREDIT_WINDOW_BYTES
    });
    conn.credit.openChannel(1);

    conn.phase = "syncing";
    conn.linkGeneration = ready.linkGeneration;
    conn.lastPongAt = this.#opts.clock.now();
    conn.sync = {
      generation: ready.syncGeneration - 1,
      state: "idle",
      initialCompleted: false,
      stager: null,
      pending: null
    };

    if (!this.#instanceManager) {
      this.#instanceManager = new TrunkInstanceManager({
        root: this.#opts.root,
        meshId: this.#opts.enrolment.meshId,
        endpoint: this.#opts.enrolment.endpoint,
        tenantId: this.#opts.enrolment.tenantId,
        enrolmentRef: this.#opts.enrolment.enrolmentRef,
        nodeId: this.#opts.enrolment.nodeId,
        clock: this.#opts.clock,
        canonicalBindBytes: (payload) => this.#opts.contract!.canonicalInstanceBindBytes(payload),
        sendBindRecord: (rec) => this.sendControl(0, rec),
        onAudit: (ev) => this.#opts.onAudit?.({ ...ev, linkGeneration: conn.linkGeneration }),
        onRefusalRecorded: (refusal) => {
          this.#persistStatus({ lastRefusal: refusal, updatedAt: refusal.at });
        },
        onStatusUpdated: (instanceId, status) => {
          this.#opts.catalogue.setInstanceStatus(instanceId, status);
        }
      });
    }

    this.#instanceManager.onLinkOpened(ready.bindNonce);

    this.#state = "syncing";
    this.#persistStatus({
      state: "syncing",
      linkGeneration: ready.linkGeneration,
      updatedAt: this.#opts.clock.now()
    });
    this.#startLiveTimers(conn);
    this.#armSyncDeadline(conn);
  }

  /**
   * The server's clock, as this connection currently reads it (BRIEF §4, §7).
   *
   * `serverTimeAnchorBootMs` holds the BOOT time at which the last server stamp
   * was read, next to `serverTimeMs` which holds what the server said then. The
   * server time is therefore assumed to advance at the same rate as the boot
   * clock, and a handshake that spends three seconds in flight consumes three
   * seconds of the authority instead of granting them: the workstation cannot
   * be made to believe it has more time than the broker left it.
   *
   * Boot time, not the wall clock: a wall step back would extend the authority
   * and a step forward would end a healthy link. It also counts suspend, which
   * `performance.now()` does not.
   *
   * `null` means the server time cannot be told: no stamp was read, or the boot
   * clock is unreadable or went backwards. Every caller fails closed on it.
   */
  #serverClock(conn: ActiveConnectionState): { readonly serverNowMs: number; readonly bootMs: number } | null {
    const bootMs = readBootMs(this.#authorityStoreOptions());
    const anchorBootMs = conn.serverTimeAnchorBootMs;
    if (bootMs === null || anchorBootMs === null || bootMs < anchorBootMs) return null;
    return { serverNowMs: conn.serverTimeMs + (bootMs - anchorBootMs), bootMs };
  }

  /**
   * Record a server timestamp the broker just sent and re-anchor the
   * connection on it. `hello` carries epoch milliseconds and `ready` an
   * ISO-8601 UTC string, so both shapes are accepted.
   *
   * Three bounds, all fail-closed:
   *
   * 1. An UNREADABLE stamp changes nothing. Re-anchoring on a stamp we could
   *    not parse would move `serverTimeAnchorBootMs` to now while keeping the
   *    old `serverTimeMs`, making the reading fall back by everything elapsed.
   * 2. The reading never moves backwards. A broker that restarts and reports an
   *    earlier time would otherwise buy the link that much extra life; the
   *    authority deadline is measured against this reading, so it is clamped to
   *    what we have already seen.
   * 3. A held reading the boot clock can no longer carry forward is dropped, not
   *    replaced: the new stamp could not be clamped against it.
   */
  #readServerClock(conn: ActiveConnectionState, serverTime: number | string): void {
    const parsed = typeof serverTime === "number" ? serverTime : Date.parse(serverTime);
    if (!Number.isFinite(parsed)) return;
    // Clamp only against a reading we already hold: an unanchored connection has
    // no server reading to protect.
    if (conn.serverTimeAnchorBootMs === null) {
      conn.serverTimeMs = parsed;
      conn.serverTimeAnchorBootMs = readBootMs(this.#authorityStoreOptions());
      return;
    }
    const held = this.#serverClock(conn);
    conn.serverTimeMs = Math.max(held?.serverNowMs ?? parsed, parsed);
    conn.serverTimeAnchorBootMs = held?.bootMs ?? null;
  }

  #armSyncDeadline(conn: ActiveConnectionState): void {
    if (conn.syncDeadlineTimer !== null) return;
    conn.syncDeadlineTimer = this.#opts.clock.setTimeout(() => {
      conn.syncDeadlineTimer = null;
      if (this.#activeConn !== conn || conn.closed || !conn.sync || conn.sync.state === "active") return;
      if (this.#fenceIfExpired(conn)) {
        conn.wakeLoss ??= "sync-timeout";
        return;
      }
      this.#handleConnectionLoss(conn, "sync-timeout", true);
    }, AUTHORITY_SYNC_DEADLINE_MS);
  }

  #clearSyncDeadline(conn: ActiveConnectionState): void {
    if (conn.syncDeadlineTimer !== null) {
      this.#opts.clock.clearTimeout(conn.syncDeadlineTimer);
      conn.syncDeadlineTimer = null;
    }
  }

  #invalidateAuthoritySyncByFloor(conn: ActiveConnectionState): boolean {
    const sync = conn.sync;
    const revision = sync?.stager?.getStateRevision() ?? sync?.pending?.stateRevision;
    if (revision === undefined || !this.#instanceManager || revision >= this.#instanceManager.currentRevisionFloor()) return false;
    this.#closeSyncFault(conn, "sync-revision-stale");
    return true;
  }

  #dispatchSyncingRecord(conn: ActiveConnectionState, rec: TrunkRecord): void {
    if (rec.ch !== 0) {
      this.#closeProtocolError(conn, "unexpected-record-before-active");
      return;
    }
    switch (rec.t) {
      case "state.begin":
      case "state.part":
      case "state.end":
      case "state.active":
        this.#handleAuthorityRecord(conn, rec);
        return;
      case "ping":
        // A ping while syncing cannot confirm the later activation time.
        this.#lastBrokerPongSentBootMs = this.#bootNowMs();
        this.#sendRecord(conn, { t: "pong", ch: 0, at: rec.at, ...(typeof rec.probeId === "string" && rec.probeId.length > 0 ? { probeId: rec.probeId } : {}) });
        return;
      case "pong":
        conn.lastPongAt = this.#opts.clock.now();
        this.#reschedulePongTimer(conn);
        return;
      case "superseded":
        this.#handleTerminalCause(conn, "superseded", rec.reason ?? "superseded");
        return;
      case "revoked":
        this.#handleTerminalCause(conn, "revoked", rec.reason ?? "revoked");
        return;
      case "kill":
        this.#handleTerminalCause(conn, "killed", rec.reason ?? "kill", rec.killId);
        return;
      case "bye":
        this.#handleTerminalCause(conn, "stopped", "bye");
        return;
      case "err":
        this.#closeProtocolError(conn, rec.code);
        return;
      default:
        this.#closeProtocolError(conn, "unexpected-record-before-active");
        return;
    }
  }

  #handleAuthorityRecord(
    conn: ActiveConnectionState,
    rec: StateBeginRecord | StatePartRecord | StateEndRecord | StateActiveRecord
  ): void {
    const sync = conn.sync;
    const contract = this.#opts.contract;
    if (!sync || !contract || !this.#instanceManager) {
      this.#closeSyncFault(conn);
      return;
    }

    if (rec.t === "state.begin") {
      if (sync.state === "staging" || rec.syncGeneration !== sync.generation + 1) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state === "active") {
        this.#armSyncDeadline(conn);
      }
      const floor = this.#instanceManager.currentRevisionFloor();
      const stager = new AuthoritySyncStager({
        expectedGeneration: rec.syncGeneration,
        revisionFloor: floor,
        canonicalRecordBytes: (r) => contract.canonicalStateRecordBytes(r),
        measureJcsBytes: (v) => contract.measureJcsBytes(v)
      });
      const res = stager.begin(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
        return;
      }
      sync.generation = rec.syncGeneration;
      sync.state = "staging";
      sync.stager = stager;
      sync.pending = null;
      return;
    }

    if (rec.t === "state.part") {
      if (rec.syncGeneration !== sync.generation) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state !== "staging" || !sync.stager) {
        this.#closeSyncFault(conn);
        return;
      }
      const res = sync.stager.part(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
      }
      return;
    }

    if (rec.t === "state.end") {
      if (rec.syncGeneration !== sync.generation) {
        this.#closeSyncFault(conn);
        return;
      }
      if (sync.state !== "staging" || !sync.stager) {
        this.#closeSyncFault(conn);
        return;
      }
      const res = sync.stager.end(rec);
      if (!res.ok) {
        this.#closeSyncFault(conn);
        return;
      }
      const revokedIds = res.revocations.map((r) => r.instanceId);
      const effectiveRevoked = this.#instanceManager.applyAuthorityRevocations(revokedIds, res.stateRevision);
      if (!this.#instanceManager.revocationsDurable()) return this.#closeSyncFault(conn, "instance-registry-unavailable");
      if (this.#invalidateAuthoritySyncByFloor(conn)) return;
      this.#opts.catalogue.applyRevokedInstances(effectiveRevoked);

      sync.stager = null;
      sync.pending = {
        syncGeneration: rec.syncGeneration,
        stateRevision: res.stateRevision,
        imageSha256: res.imageSha256,
        grants: res.grants
      };
      sync.state = "applied";

      // Last statement: peer may reply synchronously with state.active or relaunch state.begin.
      this.#sendRecord(conn, {
        t: "state.applied",
        ch: 0,
        syncGeneration: rec.syncGeneration,
        stateRevision: res.stateRevision,
        imageSha256: res.imageSha256
      });
      return;
    }

    // state.active
    if (
      sync.state !== "applied" ||
      !sync.pending ||
      rec.syncGeneration !== sync.pending.syncGeneration ||
      rec.stateRevision !== sync.pending.stateRevision ||
      rec.imageSha256 !== sync.pending.imageSha256
    ) {
      this.#closeSyncFault(conn);
      return;
    }
    // The person may have stopped the link since the handshake proof.
    if (!this.#renewalEnabled()) return;
    const activated = sync.pending;
    sync.pending = null;
    sync.state = "active";
    this.#clearSyncDeadline(conn);

    const floor = this.#instanceManager.currentRevisionFloor();
    this.#activeAuthority = {
      stateRevision: activated.stateRevision,
      grants: activated.grants,
      propagationFenced: activated.stateRevision < floor
    };

    if (!sync.initialCompleted) {
      if (!conn.authority || !conn.hardDeadlineFloor) return this.#closeSyncFault(conn);
      sync.initialCompleted = true;
      // H7: the broker has just heard from us, so this is the reading its own
      // pong window starts from if this link is later lost without a close.
      this.#noteBrokerPongSent();
      if (this.#fenceIfExpired(conn)) return;
      // Starting the sampler can itself block. Keep it and publication
      // outside admission, using the absolute deadline accepted at ready.
      const bound = Math.min(conn.authority.authorityExpiresAtMs, conn.hardDeadlineFloor.current());
      void this.#qualifyClock(conn, bound, true).catch(() => undefined);
      if (this.#fenceIfExpired(conn)) return;
      conn.phase = "ready";
      this.#linkGeneration = conn.linkGeneration;
      this.#state = "ready";
      this.#resumeHoldOffUntilBootMs = null;
      conn.query = undefined;
      this.#backoffAttempt = 0;
      const now = this.#opts.clock.now();
      const outageMs = this.#lastLostAt !== null ? Math.max(0, now - this.#lastLostAt) : undefined;
      this.#lastLostAt = null;
      this.#persistStatus({
        state: "ready",
        reason: undefined,
        linkGeneration: conn.linkGeneration,
        updatedAt: now
      });
      this.#emitLinkEvent({
        kind: "link-ready",
        at: now,
        linkGeneration: conn.linkGeneration,
        ...(outageMs !== undefined ? { outageMs } : {})
      });
      this.#opts.terminalConsumer?.onLinkReady?.({ linkGeneration: conn.linkGeneration!, at: now });
      this.#startIdleLiveness(conn);
      this.#instanceManager.activate();
      // The refresh may have completed while this handshake was in flight.
      if (!this.#siteTimebox && this.#pairing?.outlives(conn.hardDeadlineFloor.current())) {
        conn.handoverTimer = this.#opts.clock.setTimeout(() => this.#handover(conn), 0);
      }
    }
  }

  #handlePropGrant(conn: ActiveConnectionState, rec: PropGrantRecord): void {
    this.#instanceManager?.raiseRevisionFloor(rec.stateRevision);
    if (this.#activeAuthority) {
      this.#activeAuthority = {
        ...this.#activeAuthority,
        propagationFenced: true
      };
    }
    this.#invalidateAuthoritySyncByFloor(conn);
  }

  #dispatchReadyRecord(conn: ActiveConnectionState, rec: TrunkRecord): void {
    // Reject server->client invalid directions (client-only outbound records)
    if (
      rec.t === "hello" ||
      rec.t === "auth" ||
      rec.t === "ready" ||
      rec.t === "instance.bind" ||
      rec.t === "state.applied" ||
      (rec.t as string) === "prop.push" ||
      rec.t === "cat.snapshot.part" ||
      rec.t === "cat.snapshot.end" ||
      rec.t === "cat.delta" ||
      rec.t === "term.opened" ||
      rec.t === "term.out" ||
      rec.t === "term.gap" ||
      rec.t === "term.in.ack" ||
      rec.t === "term.in.synced" ||
      rec.t === "term.ctl.state" ||
      rec.t === "term.exit"
    ) {
      this.#closeProtocolError(conn, "invalid-record-direction");
      return;
    }

    if (rec.ch === 0) {
      switch (rec.t) {
        case "state.begin":
        case "state.part":
        case "state.end":
        case "state.active":
          this.#handleAuthorityRecord(conn, rec);
          return;
        case "prop.grant":
          this.#handlePropGrant(conn, rec);
          return;
        case "authority.renew":
          this.#handleAuthorityRenew(conn, rec);
          return;
        case "ping":
          this.#noteBrokerPongSent();
          this.#sendRecord(conn, { t: "pong", ch: 0, at: rec.at, ...(typeof rec.probeId === "string" && rec.probeId.length > 0 ? { probeId: rec.probeId } : {}) });
          return;
        case "pong":
          conn.lastPongAt = this.#opts.clock.now();
          this.#reschedulePongTimer(conn);
          return;
        case "superseded":
          this.#handleTerminalCause(conn, "superseded", rec.reason ?? "superseded");
          return;
        case "revoked":
          this.#handleTerminalCause(conn, "revoked", rec.reason ?? "revoked");
          return;
        case "kill":
          this.#handleTerminalCause(conn, "killed", rec.reason ?? "kill", rec.killId);
          return;
        case "bye":
          this.#handleTerminalCause(conn, "stopped", "bye");
          return;
        case "instance.bound": {
          const res = this.#instanceManager?.onInstanceBound(rec as InstanceBoundRecord);
          if (!res || !res.ok) {
            this.#closeProtocolError(conn, res?.code ?? "unexpected-instance-bound");
          }
          return;
        }
        case "instance.revoked":
          this.#instanceManager?.onInstanceRevoked(rec as InstanceRevokedRecord);
          this.#invalidateAuthoritySyncByFloor(conn);
          return;
        case "err":
          this.#closeProtocolError(conn, rec.code);
          return;
        default:
          this.#closeProtocolError(conn, "invalid-channel-0-record");
          return;
      }
    }

    if (rec.ch === 1) {
      switch (rec.t) {
        case "watch.start":
          this.#startWatch(conn);
          return;
        case "watch.stop":
          this.#stopWatch(conn);
          return;
        case "credit":
          this.#handleCredit(conn, rec as CreditRecord);
          return;
        case "err":
          this.#closeProtocolError(conn, rec.code);
          return;
        default:
          this.#closeProtocolError(conn, "invalid-channel-1-record");
          return;
      }
    }

    // ch >= 2
    if (rec.t === "term.open") {
      // Until the peer's ordered close, old traffic could be delivered to
      // the new attachment. Retain the admission rule for retired numbers.
      if (conn.retiredChannels.has(rec.ch)) {
        this.#closeProtocolError(conn, "unallocated-channel");
        return;
      }
      if (conn.activeChannels.has(rec.ch)) {
        this.#closeProtocolError(conn, "channel-already-allocated");
        return;
      }
      this.#handleTermOpen(conn, rec);
      return;
    }

    if (!conn.activeChannels.has(rec.ch)) {
      return this.#handleUnallocatedChannel(conn, rec);
    }

    if (rec.t === "credit") {
      this.#handleCredit(conn, rec as CreditRecord);
      return;
    }

    if (rec.t === "term.close") {
      // The peer has already ended its stream. No local grace is owed.
      conn.activeChannels.delete(rec.ch);
      this.#handoverIfIdle(conn);
      conn.credit.closeChannel(rec.ch);
      this.#opts.terminalConsumer?.onClose?.(rec.ch, "peer-close");
      return;
    }

    this.#opts.terminalConsumer?.onRecord?.(rec.ch, rec as TrunkTerminalRecord);
  }

  #handleAuthorityRenew(conn: ActiveConnectionState, rec: AuthorityRenewRecord): void {
    if (!conn.authority || !conn.hardDeadlineFloor) {
      this.#closeProtocolError(conn, "authority-unavailable");
      return;
    }
    const server = this.#serverClock(conn);
    const hardExpiresAtMs = conn.hardDeadlineFloor.current();
    // The clock may have crossed the deadline since dispatch. An expired
    // renewal is still followed by the rest of the authenticated stream.
    if (!server || server.serverNowMs >= Math.min(conn.authority.authorityExpiresAtMs, hardExpiresAtMs)) {
      return this.#beginDrain(conn);
    }
    const checked = checkAuthorityRenewal(conn.authority, rec, server.serverNowMs, hardExpiresAtMs);
    if (!checked.ok) {
      this.#closeProtocolError(conn, checked.reason);
      return;
    }
    const boundExpiresAtMs = Math.min(checked.authority.authorityExpiresAtMs, hardExpiresAtMs);
    conn.authority = checked.authority;
    this.#armAuthorityDeadline(conn, boundExpiresAtMs);
    void this.#qualifyClock(conn, boundExpiresAtMs).catch(() => undefined);
  }

  // Keep the previous pair live while sampling. Only the latest frame on the
  // current connection may replace it, even when two frames share one sample.
  async #qualifyClock(conn: ActiveConnectionState, expiresAtMs: number, ready = false): Promise<void> {
    const seq = ++conn.clockSeq;
    let result: QualifiedClockSampleResult;
    try {
      result = await this.#clockSampler.sample(ready ? { fresh: true } : undefined);
    } catch {
      result = { ok: false, reason: "clock-invalid" };
    }
    if (this.#terminalStopped || conn.closed || this.#activeConn !== conn || conn.clockSeq !== seq ||
        !conn.authority || this.#fenceIfExpired(conn)) return;
    if (this.#renewalEnabled()) this.#publishClock(conn, expiresAtMs, result);
  }

  #publishClock(conn: ActiveConnectionState, expiresAtMs: number, result: QualifiedClockSampleResult): void {
    if (!conn.authority) return;
    const previous = conn.clockDeadlineMs;
    if (previous !== undefined && expiresAtMs < previous) return;
    conn.clockDeadlineMs = expiresAtMs;
    const at = this.#opts.clock.now();
    const refuse = (reason: string): void => {
      this.#fenceRunnerAuthority();
      this.#persistStatus({ clockQualified: false, clockRefusalReason: reason, clockSampledAt: at, updatedAt: at });
      this.#noteClockQualification(false, reason, conn);
    };
    if (!result.ok) return refuse(result.reason);
    if (expiresAtMs === previous && !conn.clockQualified) return refuse("clock-anchor-absent");
    if (expiresAtMs !== previous) {
      const server = this.#serverClock(conn);
      if (!server || server.serverNowMs >= expiresAtMs) {
        return this.#beginDrain(conn);
      }
      const bootDeadlineMs = localBootDeadline(result.sample, expiresAtMs);
      if (bootDeadlineMs === null) return refuse("clock-anchor-invalid");
      const { brokerGeneration, bootId, trunkId } = conn.authority;
      // Amendment #9: synchronous renames in this order. A crash between
      // them leaves a mismatch that the native gate refuses.
      const stored = publishQualifiedClockAnchor({
        root: this.#opts.root,
        anchor: { sample: result.sample, boundExpiresAtMs: expiresAtMs, bootDeadlineMs, brokerGeneration, bootId, trunkId },
        replace: true
      });
      if (!stored.ok) return refuse("clock-anchor-unavailable");
      const published = publishRunnerAuthority({
        ...this.#authorityStoreOptions(),
        runnerIncarnation: this.#opts.runnerIncarnation,
        brokerGeneration, bootId, trunkId,
        authorityExpiresAtMs: expiresAtMs,
        serverNowMs: Math.round(server.serverNowMs),
        readBootMs: () => server.bootMs,
        now: () => at
      });
      if (published.state !== "valid") {
        clearQualifiedClockAnchor({ root: this.#opts.root });
        this.#closeProtocolError(conn, published.reason);
        return;
      }
    }
    this.#persistStatus({
      clockQualified: true,
      utcErrorBoundMs: result.sample.utcErrorBoundMs,
      clockSampledAt: result.sample.utcMs,
      updatedAt: at
    });
    this.#noteClockQualification(true, `bound=${result.sample.utcErrorBoundMs}ms`, conn);
  }

  #noteClockQualification(qualified: boolean, reason: string, conn: ActiveConnectionState): void {
    if (conn.clockQualified === qualified) return;
    // A suspended lease can belong to the previous connection.
    if (!qualified && this.#lastClockQualified) this.#releaseControl();
    this.#lastClockQualified = qualified;
    conn.clockQualified = qualified;
    if (this.#opts.automatic) {
      if (!qualified && conn.watching) {
        this.#stopWatch(conn);
        conn.watchPending = true;
      } else if (qualified && conn.watchPending) this.#startWatch(conn);
    }
    this.#emitAudit({
      kind: qualified ? "clock-qualified" : "clock-unqualified",
      reason,
      linkGeneration: conn.linkGeneration
    });
  }

  #handleTermOpen(conn: ActiveConnectionState, open: TermOpen): void {
    const ch = open.ch;
    const gen = conn.linkGeneration!;
    // Allocate channel & credit ledger immediately so initial credit can arrive even before term.opened.
    conn.recentCloses.delete(ch);
    const allocation: ChannelAllocation = { sid: open.sid };
    conn.activeChannels.set(ch, allocation);
    conn.credit.openChannel(ch);

    const active = () => this.#activeConn === conn && !conn.closed && conn.activeChannels.get(ch) === allocation;
    const ctx: TrunkChannelContext = {
      linkGeneration: gen,
      ch,
      availableOutput: () => (active() ? this.availableOutput(ch) : { records: 0, bytes: 0 }),
      trySendOutput: (record, rawBytes) => (active() ? this.trySendOutput(ch, record, rawBytes) : "closed"),
      sendControl: (record) => {
        if (!active()) return false;
        if (record.t === "term.opened" && typeof record.generation === "string" && typeof record.incarnation === "string") {
          allocation.attachment = { generation: record.generation, incarnation: record.incarnation };
        }
        return this.sendControl(ch, record);
      },
      sendMeasured: (record, current) =>
        active() && this.#sendRecord(conn, { ...record, ch }, { conversation: () => active() && current() }) ? conn.lastBodyBytes : 0,
      authorized: async () => active() && await this.#mayReadConversation(conn) && active(),
      fileControlAllowed: () => active() && !this.#pairing?.stepUpRequired && !conn.catalogueInvalid &&
        !conn.queryWait && this.#mayServeAutomatically(conn),
      close: () => { if (active()) this.closeChannel(ch); }
    };

    const result = this.#opts.terminalConsumer?.onOpen(open, ctx);
    if (result && !result.ok) {
      // The broker may already have sent initial credit behind the open.
      ctx.close();
      this.#sendRecord(conn, {
        t: "err",
        ch,
        sid: open.sid,
        code: result.code,
        retryable: result.retryable ?? false
      });
      return;
    }
    if (result && result.ok && result.opened) {
      ctx.sendControl({ t: "term.opened", ...result.opened });
    }
  }

  #handleCredit(conn: ActiveConnectionState, rec: CreditRecord): void {
    const res = conn.credit.onCredit(rec);
    if (!res.ok) {
      this.#closeProtocolError(conn, res.code);
      return;
    }
    if (!res.gained) {
      return;
    }
    if (rec.ch === 1) {
      this.#pumpCatalogue(conn);
    } else {
      this.#opts.terminalConsumer?.onCredit?.(rec.ch, res.available);
    }
  }

  #onPhone(conn: ActiveConnectionState, rec: Record<string, unknown>): void {
    const live = () => this.#activeConn === conn && !this.#terminalStopped && !conn.closed && !conn.draining &&
      conn.phase === "ready" && !conn.queryWait && !conn.catalogueInvalid;
    const { ch, q, body } = rec;
    if (!live() || ch !== 0 || typeof q !== "string" || !PHONE_CALL_ID.test(q) || Object.keys(rec).length !== 6) return;
    void this.#opts.phone?.({
      conn,
      refusal: () => !this.#opts.automatic ? "automatic" :
        !live() || !conn.authority || !this.#mayServeAutomatically(conn) ? "blocked" :
        this.#pairing?.pairingEnded ? "pair-ended" :
        !this.#fenced(conn) && this.#pairing?.canProve() && !this.#pairing.stepUpRequired ? undefined : "blocked",
      send: (answer, current) => live() && this.#sendRecord(conn, { t: "x-phone-result", ch: 0, q, body: answer }, current)
    }, body);
  }

  #mayServeAutomatically(conn: ActiveConnectionState): boolean {
    return !this.#opts.automatic || (conn.clockQualified === true && this.#opts.automatic.selected());
  }

  /** A delayed timer cannot extend permission past either accepted deadline. */
  async #mayReadConversation(conn: ActiveConnectionState): Promise<boolean> {
    const boot = await bootTime(this.#authorityStoreOptions().readBootMs);
    const anchor = conn.serverTimeAnchorBootMs;
    if (!this.#mayServeAutomatically(conn) || this.#activeConn !== conn || this.#terminalStopped || conn.closed || conn.draining ||
        conn.phase !== "ready" || boot === null || anchor === null ||
        boot < anchor || !conn.authority || !conn.hardDeadlineFloor || this.#hardDeadlineBootMs === null) return false;
    const deadline = Math.min(conn.authority.authorityExpiresAtMs, conn.hardDeadlineFloor.current());
    return boot < this.#hardDeadlineBootMs && conn.serverTimeMs + (boot - anchor) < deadline;
  }

  #startWatch(conn: ActiveConnectionState): void {
    if (conn.watching) return;
    conn.watchPending = !this.#mayServeAutomatically(conn);
    if (conn.watchPending) return;
    this.#stopIdleLiveness(conn);
    conn.watching = true;
    const watch = ++conn.watchNumber;
    const watching = () => this.#activeConn === conn && !conn.closed && conn.watching && conn.watchNumber === watch;
    const mayPublish = () => watching() && !conn.refused;
    const name = workstationName(this.#resolveEnv().SENTROPIC_WORKSTATION_NAME, this.#opts.enrolment);
    if (name) {
      void this.#mayReadConversation(conn).then(allowed => {
        if (allowed) this.#sendRecord(conn, { t: "x-workstation-name", ch: 0, name }, { conversation: mayPublish });
      });
    }
    conn.delivered = null;
    conn.latest = null;
    conn.refused = null;
    conn.inFlight = null;

    this.#opts.catalogue.startWatch((projection) => {
      if (!watching()) return;
      this.#onCatalogueEmit(conn, projection);
    }, (record, current) => this.#sendRecord(conn, record, { conversation: () => mayPublish() && current() }),
    async () => mayPublish() && await this.#mayReadConversation(conn) && mayPublish());
  }

  #stopWatch(conn: ActiveConnectionState): void {
    conn.watchPending = false;
    if (!conn.watching) return;
    if (conn.catalogueRetry !== undefined) this.#opts.clock.clearTimeout(conn.catalogueRetry);
    conn.catalogueRetry = undefined;
    conn.watching = false;
    conn.delivered = null;
    conn.latest = null;
    conn.refused = null;
    conn.inFlight = null;
    this.#opts.catalogue.stopWatch();
    if (!this.#terminalStopped && !conn.closed && !conn.draining) this.#startIdleLiveness(conn);
  }

  #onCatalogueEmit(conn: ActiveConnectionState, projection: CatalogueProjection): void {
    conn.latest = projection;
    this.#pumpCatalogue(conn);
  }

  // What the site holds after a series: only the rows actually sent. A row
  // excluded from the unsent remainder was never delivered, so the next
  // plan neither sends nor removes it; a row sent before its withdrawal
  // stays in the delivered set so the next plan removes it.
  #catalogueDeliveredAfter(series: InFlightCatalogueSeries, previous: CatalogueProjection | null): CatalogueProjection {
    if (series.mode === "snapshot") {
      return {
        rows: series.projection.rows.filter(row => series.sentSids.has(row.sessionId)),
        truncatedRows: series.sentEndTruncatedRows ?? series.projection.truncatedRows
      };
    }
    const rows = new Map((previous?.rows ?? []).map(row => [row.sessionId, row]));
    for (const sid of series.removes) rows.delete(sid);
    for (const row of series.upserts) {
      if (series.sentSids.has(row.sessionId)) rows.set(row.sessionId, row);
    }
    return { rows: [...rows.values()], truncatedRows: previous?.truncatedRows ?? series.projection.truncatedRows };
  }

  #pumpCatalogue(conn: ActiveConnectionState): void {
    const contract = this.#opts.contract;
    if (!contract) return;
    while (this.#activeConn === conn && !conn.closed && conn.phase === "ready" && conn.watching) {
      if (this.#instanceManager?.isRegistryCorrupt()) {
        // Suspend status publication until local revocation registry is restored.
        return;
      }
      if (conn.credit.availableOutput(1).records < 1) {
        return;
      }
      if (conn.latest === null) {
        return;
      }
      let latest: CatalogueProjection = conn.latest;

      // Re-read admissions before every send: a list held for credit, or
      // the unsent remainder of a series, must not carry a withdrawn row.
      const shareSids = this.#opts.catalogue.currentShareSids?.();
      const admitted = shareSids === undefined ? undefined : new Set(shareSids ?? []);
      let excludeSids: readonly string[] | undefined;
      if (admitted !== undefined) {
        const keptRows = latest.rows.filter(row => admitted.has(row.sessionId));
        if (keptRows.length !== latest.rows.length) latest = { rows: keptRows, truncatedRows: 0 };
        // A failed read sends the empty list this once, but the kept rows
        // stay for the next attempt instead of being forgotten for good.
        if (shareSids !== null) conn.latest = latest;
        excludeSids = [...new Set((conn.inFlight?.projection.rows ?? []).map(row => row.sessionId))]
          .filter(sid => !admitted.has(sid));
      }

      if (conn.inFlight === null) {
        const sameRefusal = conn.refused !== null && planCatalogueUpdate(conn.refused, latest).kind === "none";
        // Withdrawn rows alone must not re-announce a refusal: filtering
        // conn.refused by the same shares as `latest` above (a failed
        // read counts as the empty set) must leave `latest` itself.
        let refusedAfterWithdrawal = conn.refused;
        if (refusedAfterWithdrawal !== null && admitted !== undefined) {
          const keptRows = refusedAfterWithdrawal.rows.filter(row => admitted.has(row.sessionId));
          if (keptRows.length !== refusedAfterWithdrawal.rows.length) {
            refusedAfterWithdrawal = { rows: keptRows, truncatedRows: 0 };
          }
        }
        const sameRefusalAfterWithdrawal = refusedAfterWithdrawal !== null &&
          planCatalogueUpdate(refusedAfterWithdrawal, latest).kind === "none";
        if (sameRefusal && conn.catalogueRetry !== undefined) return;

        const plan = planCatalogueUpdate(conn.delivered, latest);
        if (plan.kind === "none") {
          return;
        }

        if (plan.kind === "snapshot") {
          const snapId = randomUUID();
          let metrics: { partCount: number; totalEncodedBytes: number };
          try { metrics = contract.planCatalogueSnapshot({ nodeId: this.#opts.enrolment.nodeId, snapId, rows: latest.rows, truncatedRows: latest.truncatedRows }); }
          catch { metrics = { partCount: CATALOGUE_SNAPSHOT_MAX_PARTS + 1, totalEncodedBytes: CATALOGUE_SNAPSHOT_MAX_BYTES + 1 }; }
          if (
            metrics.partCount > CATALOGUE_SNAPSHOT_MAX_PARTS ||
            metrics.totalEncodedBytes > CATALOGUE_SNAPSHOT_MAX_BYTES
          ) {
            conn.delivered = null;
            conn.refused = latest;
            // A transient planning failure can leave an unchanged list silent.
            if (conn.catalogueRetry !== undefined) this.#opts.clock.clearTimeout(conn.catalogueRetry);
            conn.catalogueRetry = this.#opts.clock.setTimeout(() => {
              conn.catalogueRetry = undefined;
              if (this.#activeConn === conn && conn.refused && !this.#fenceIfExpired(conn)) this.#pumpCatalogue(conn);
            }, 60_000);
            // Keep retrying silently until the projection changes beyond withdrawals or fits.
            if (sameRefusal || sameRefusalAfterWithdrawal) return;
            // The peer retires every chat receiver on this error. End the
            // readers synchronously, leaving terminal channels and credit alone.
            if (!conn.catalogueInvalid) {
              conn.catalogueInvalid = true;
              void this.#opts.terminalConsumer?.stopConversations?.().catch(() => undefined);
            }
            this.#sendRecord(conn, {
              t: "err",
              ch: 1,
              code: "catalogue-too-large",
              retryable: false
            });
            this.#emitAudit({
              kind: "catalogue-too-large",
              reason: `parts=${metrics.partCount},bytes=${metrics.totalEncodedBytes}`
            });
            return;
          }
          if (conn.refused) {
            // The site discarded the list, name and summaries. Restart once
            // the list fits, taking fresh readings of every share.
            this.#stopWatch(conn);
            this.#startWatch(conn);
            return;
          }
          conn.inFlight = {
            mode: "snapshot",
            snapId,
            projection: latest,
            cursor: null,
            sentSids: new Set<string>()
          };
        } else {
          conn.inFlight = {
            mode: "delta",
            projection: latest,
            removes: plan.removes,
            upserts: plan.upserts,
            cursor: null,
            sentSids: new Set<string>()
          };
        }
      }

      const series = conn.inFlight;
      const nextSeq = conn.outboundSeq + 1;
      const nextCatSeq = conn.catSeq + 1;
      const prepared =
        series.mode === "snapshot"
          ? contract.prepareNextCatalogueRecord({
              mode: "snapshot",
              nodeId: this.#opts.enrolment.nodeId,
              snapId: series.snapId,
              rows: series.projection.rows,
              truncatedRows: series.projection.truncatedRows,
              cursor: series.cursor,
              ...(excludeSids !== undefined ? { excludeSids } : {}),
              nextCatSeq,
              nextSeq
            })
          : contract.prepareNextCatalogueRecord({
              mode: "delta",
              nodeId: this.#opts.enrolment.nodeId,
              removes: series.removes,
              upserts: series.upserts,
              cursor: series.cursor,
              ...(excludeSids !== undefined ? { excludeSids } : {}),
              nextCatSeq,
              nextSeq
            });

      if (!prepared) {
        conn.delivered = this.#catalogueDeliveredAfter(series, conn.delivered);
        conn.inFlight = null;
        continue;
      }
      if (!conn.credit.canSendOutput(1, prepared.encodedBytes)) {
        // Pause without consuming `s`, `catSeq`, or advancing cursor.
        return;
      }
      const sent = this.#sendRecord(conn, prepared.record as unknown as Record<string, unknown>, "catalogue");
      if (!sent) return;
      conn.credit.recordSentOutput(1, prepared.encodedBytes);
      if (prepared.record.t === "cat.snapshot.part") {
        for (const row of prepared.record.rows) series.sentSids.add(String(row.sid));
      } else if (prepared.record.t === "cat.snapshot.end") {
        series.sentEndTruncatedRows = prepared.record.truncatedRows;
      } else if (prepared.record.t === "cat.delta") {
        for (const row of prepared.record.upserts) series.sentSids.add(String(row.sid));
      }
      conn.catSeq = nextCatSeq;
      if (prepared.record.t === "cat.snapshot.end") conn.catalogueInvalid = false;
      if (prepared.nextCursor === null || prepared.nextCursor === undefined) {
        conn.delivered = this.#catalogueDeliveredAfter(series, conn.delivered);
        conn.inFlight = null;
      } else {
        series.cursor = prepared.nextCursor;
      }
    }
  }

  #startLiveTimers(conn: ActiveConnectionState): void {
    const schedulePing = () => {
      conn.pingTimer = this.#opts.clock.setTimeout(() => {
        if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
        this.#sendRecord(conn, { t: "ping", ch: 0, at: this.#opts.clock.now() });
        if (this.#activeConn === conn && !conn.closed) {
          schedulePing();
        }
      }, PING_INTERVAL_MS);
    };
    schedulePing();
    this.#reschedulePongTimer(conn);
    const scheduleKillWatchdog = () => {
      conn.killWatchdogTimer = this.#opts.clock.setTimeout(() => {
        conn.killWatchdogTimer = null;
        if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
        const env = this.#resolveEnv();
        if (!this.#opts.automatic && isRemoteControlKilledByEnv(env)) {
          this.#handleTerminalCause(conn, "killed", "killed-by-env");
          return;
        }
        if (readRemoteControlKillFlag(this.#opts.root).kill) {
          this.#handleTerminalCause(conn, "killed", "killed");
          return;
        }
        if (!isRemoteControlEnabled(env) || this.#opts.automatic?.selected() === false) {
          if (readRemoteControlServingState(this.#opts.root).reason === "down" && this.#drainDownThroughWorker()) return;
          this.#opts.terminalConsumer?.closeWithdrawnChannels?.();
          this.#terminalStopped = true;
          this.#clearReconnectTimer();
          this.#teardownConnection(conn, "remote-control-disabled", { notifyLoss: false });
          this.#state = "disabled";
          this.#notifyTermination("disabled", this.#opts.clock.now());
          return;
        }
        scheduleKillWatchdog();
      }, KILL_WATCHDOG_INTERVAL_MS);
    };
    scheduleKillWatchdog();
  }

  #reschedulePongTimer(conn: ActiveConnectionState): void {
    if (conn.pongTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
    const elapsed = Math.max(0, this.#opts.clock.now() - conn.lastPongAt);
    const remaining = Math.max(0, PONG_TIMEOUT_MS - elapsed);
    conn.pongTimer = this.#opts.clock.setTimeout(() => {
      if (this.#activeConn !== conn || conn.closed || (conn.phase !== "ready" && conn.phase !== "syncing")) return;
      conn.pongTimer = null;
      if (this.#fenceIfExpired(conn)) {
        conn.wakeLoss ??= "pong-timeout";
        return;
      }
      this.#handleConnectionLoss(conn, "pong-timeout", true);
    }, remaining);
  }

  #startIdleLiveness(conn: ActiveConnectionState): void {
    if (conn.watching || conn.livenessTimer !== null) return;
    const schedule = () => {
      conn.livenessTimer = this.#opts.clock.setTimeout(() => {
        conn.livenessTimer = null;
        if (this.#activeConn !== conn || conn.closed || conn.phase !== "ready" || conn.watching) return;
        this.#sendRecord(conn, { t: "x-liveness", ch: 0, at: this.#opts.clock.now() });
        if (this.#activeConn === conn && !conn.closed && !conn.watching) {
          schedule();
        }
      }, IDLE_LIVENESS_INTERVAL_MS);
    };
    schedule();
  }

  #stopIdleLiveness(conn: ActiveConnectionState): void {
    if (conn.livenessTimer !== null) {
      this.#opts.clock.clearTimeout(conn.livenessTimer);
      conn.livenessTimer = null;
    }
  }

  #clearConnectionTimers(conn: ActiveConnectionState): void {
    if (conn.handoverTimer !== undefined) this.#opts.clock.clearTimeout(conn.handoverTimer);
    conn.queryWait?.cancel();
    conn.queryWait = undefined;
    if (conn.pingTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pingTimer);
      conn.pingTimer = null;
    }
    if (conn.pongTimer !== null) {
      this.#opts.clock.clearTimeout(conn.pongTimer);
      conn.pongTimer = null;
    }
    if (conn.killWatchdogTimer !== null) {
      this.#opts.clock.clearTimeout(conn.killWatchdogTimer);
      conn.killWatchdogTimer = null;
    }
    this.#clearSyncDeadline(conn);
    this.#clearAuthorityDeadline(conn);
    this.#stopIdleLiveness(conn);
  }

  #notifyTermination(cause: TrunkLinkTerminationCause, at: number): void {
    this.#cancelRenewal();
    // A process crash during the later drain must not turn a site removal into a fresh start.
    if (!temporaryLinkEnd(cause)) this.#opts.automatic?.onDefinitiveStop?.();
    this.#workerEndCause = cause;
    this.#workerLifetime?.onEnd(cause);
    this.#notifyLinkTerminated(cause, at);
  }

  #notifyLinkTerminated(cause: TrunkLinkTerminationCause, at: number): void {
    this.#opts.terminalConsumer?.onLinkTerminated?.({ cause, at });
    this.#opts.onLinkTerminated?.({ cause, at });
  }

  #handleTerminalCause(conn: ActiveConnectionState | null, state: TrunkLinkTerminationCause, reason: string, killId?: string): void {
    if (state === "revoked") this.#renewalFailure = "enrolment-revoked";
    if (state === "hard-expired") this.#renewalFailure = this.#expiryReason();
    if (state === "killed" || state === "disabled") this.#renewalFailure = undefined;
    // On a disabled cut the notice must leave before the link does: let the
    // bridge close every channel whose share is gone, with its notice.
    if (state === "disabled" && conn && !conn.closed) this.#opts.terminalConsumer?.closeWithdrawnChannels?.();
    this.#terminalStopped = true;
    this.#clearReconnectTimer();
    // A terminal cause is a DECIDED end -- superseded, revoked, killed, stopped
    // or hard-expired -- and in each the broker has already dropped this link,
    // so no hold-off is owed and the durable anchor must not outlive it
    // (H7, amendment 10).
    clearTrunkPongAnchor(this.#opts.root);
    // Every terminal cause ends this runner's authority: a superseded link
    // serves another runner's trunk now, a revoked or killed one must never act
    // again. Fence before the teardown so no effect races the removal.
    this.#fenceRunnerAuthority();

    // BRIEF r4 §9: commit the durable flag, then the deny, and answer `bye`
    // only once both are confirmed. A failure at either step sends nothing:
    // the workstation closes fail-closed rather than claiming a killed state
    // it could not persist or enforce.
    let kill: RemoteControlDurableKillResult | undefined;
    if (state === "killed") {
      kill = remoteControlDurableKill(this.#opts.root, this.#exclusionsLocation(), {
        confirmation: "immediate", ...(killId === undefined ? {} : { killId })
      });
      if (kill.ok && conn && !conn.closed) {
        if (this.#sendRecord(conn, { v: TRUNK_PROTOCOL_VERSION, ...kill.bye }, "kill-ack")) {
          this.#byeFlushed = true;
          this.#emitAudit({ kind: "kill-bye", reason, linkGeneration: conn.linkGeneration });
        } else if (this.#instanceManager?.revocationsDurable() === false) {
          this.#emitAudit({ kind: "kill-unconfirmed", reason: "instance-registry-unavailable", linkGeneration: conn.linkGeneration });
        }
      } else if (!kill.ok) {
        this.#emitAudit({
          kind: "kill-unconfirmed",
          reason: kill.reason,
          linkGeneration: conn?.linkGeneration
        });
      }
    }

    if (conn) this.#teardownConnection(conn, reason, { notifyLoss: false });
    this.#state = state;

    if (state === "revoked") {
      this.#opts.onEnrolmentRevoked?.(this.#opts.enrolment);
    }

    const at = this.#opts.clock.now();
    this.#persistStatus({
      state,
      reason: state === "hard-expired" && this.#siteTimebox && !this.#opts.automatic ? "v1-timebox-expired" : reason,
      ...(conn?.linkGeneration !== undefined ? { linkGeneration: conn.linkGeneration } : {}),
      updatedAt: at
    });
    this.#emitAudit({ kind: `link-${state}`, reason, linkGeneration: conn?.linkGeneration });
    this.#emitLinkEvent({ kind: state, at, reason, linkGeneration: conn?.linkGeneration });
    this.#notifyTermination(state, at);
  }

  #closeSyncFault(conn: ActiveConnectionState, code = "sync-state-invalid"): void {
    // A slow revocation write may have crossed expiry. Let the stop scan
    // finish in that case so a queued kill still takes precedence.
    this.#sendRecord(conn, { t: "err", ch: 0, code, retryable: false });
    if (!conn.closed && !conn.draining) this.#closeProtocolError(conn, code);
  }

  #closeProtocolError(conn: ActiveConnectionState, code: string): void {
    this.#emitAudit({ kind: "protocol-error", reason: code, linkGeneration: conn.linkGeneration });
    this.#handleConnectionLoss(conn, code, true);
  }

  #onError(connId: number, _err: Error): void {
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed) return;
    // Never leak raw exception text into status or audit.
    this.#handleConnectionLoss(conn, "transport-error", true, "transport");
  }

  #onClose(connId: number, reason?: string): void {
    if (connId === this.#pendingCloseId && connId !== this.#activeConn?.id &&
        reason && RESUME_HOLD_OFF_CLEAN_CLOSE.test(reason)) {
      this.#pendingCloseId = undefined;
      this.#resumeHoldOffUntilBootMs = null;
      return;
    }
    const conn = this.#activeConn;
    if (!conn || conn.id !== connId || conn.closed) return;
    this.#handleConnectionLoss(conn, reason ?? "transport-closed", true, "transport");
  }

  #closeConsumers(conn: ActiveConnectionState): void {
    this.#stopWatch(conn);
    const closedChannels = [...conn.activeChannels.keys()];
    conn.activeChannels.clear();
    conn.recentCloses.clear();
    conn.retiredChannels.clear();
    conn.credit.reset();
    for (const ch of closedChannels) this.#opts.terminalConsumer?.onClose?.(ch, "link");
  }

  #teardownConnection(conn: ActiveConnectionState, reason: string, options: { notifyLoss: boolean }): void {
    if (conn.closed) return;
    conn.closed = true;
    // Only an ordinary legacy retry after release or expiry can discard
    // its unused pre-dial guard. This also covers refusals before hello.
    if (!conn.probe && conn.phase === "awaiting-hello" && this.#queryMode === "legacy" &&
        this.#resumeHoldOffUntilBootMs === null) clearTrunkPongAnchor(this.#opts.root);
    conn.onScanClosed?.();
    this.#clearConnectionTimers(conn);
    // A link that was bound to an authority leaves nothing readable behind it,
    // whichever way it ended: superseded, revoked, killed, auth-refused, the
    // kill switch, or a lost transport. The next `ready` republishes.
    if (conn.authority !== null) {
      this.#fenceRunnerAuthority();
      conn.authority = null;
    }

    this.#closeConsumers(conn);
    conn.sync = null;
    conn.catSeq = 0;
    this.#instanceManager?.resetConnectionState();

    if (this.#activeConn === conn) {
      this.#activeConn = null;
      this.#activeAuthority = null;
    }

    if (conn.handle) {
      try {
        conn.handle.close(reason, this.#pendingCloseId === conn.id);
      } catch {
        // ignore
      }
    }

    if (options.notifyLoss && conn.linkGeneration !== undefined) {
      const now = this.#opts.clock.now();
      this.#lastLostAt = now;
      this.#opts.terminalConsumer?.onLinkLost?.({ linkGeneration: conn.linkGeneration, reason, at: now });
      this.#emitLinkEvent({ kind: "link-lost", at: now, linkGeneration: conn.linkGeneration, reason });
    }
    this.#mergeDrainedRevocations(conn);
  }

  #mergeDrainedRevocations(conn: ActiveConnectionState): void {
    const scan = conn.draining;
    if (!scan?.revoked.size || !this.#instanceManager) return;
    // The manager retains the union and any failed persistence obligation.
    this.#instanceManager.applyAuthorityRevocations(scan.revoked, scan.revision);
    scan.revoked.clear();
  }

  /**
   * `origin` is who ended the link: `"transport"` when the connector reported
   * it, `"local"` when this client decided to close.
   */
  #handleConnectionLoss(
    conn: ActiveConnectionState,
    reason: string,
    scheduleReconnect: boolean,
    origin: "local" | "transport" = "local"
  ): void {
    if (conn.closed) return;
    if (!this.#terminalStopped && conn.draining && this.#renewalFailure) {
      return this.#endPairing(this.#renewalFailure);
    }
    if (!this.#terminalStopped && conn.draining && this.getHardExpiryRemainingMs() === 0) {
      return this.#handleTerminalCause(conn, "hard-expired", "hard-expired");
    }
    const wasReady = conn.phase === "ready" && !this.#terminalStopped;
    const querying = this.#queryMode === "offered";
    const lostAdmission = conn.authority !== null;
    // Install the wait before close(), which may deliver the reply inline.
    if (scheduleReconnect) this.#holdOffAfterLoss(conn, reason, origin);
    this.#teardownConnection(conn, reason, { notifyLoss: wasReady });
    if (this.#terminalStopped) return;
    this.#state = "disconnected";
    this.#persistStatus({
      state: "disconnected",
      reason,
      ...(conn.linkGeneration !== undefined ? { linkGeneration: conn.linkGeneration } : {}),
      updatedAt: this.#opts.clock.now()
    });
    if (scheduleReconnect && querying && lostAdmission) this.#scheduleReconnectWithDelay(0);
    else if (scheduleReconnect) this.#scheduleReconnectBackoff();
  }

  /** H7: the boot reading every hold-off is measured on. */
  #bootNowMs(): number | null {
    return readBootMs(this.#authorityStoreOptions());
  }

  /** H7: note the liveness proof the broker's window is measured from. */
  #noteBrokerPongSent(): void {
    const bootMs = this.#bootNowMs();
    if (bootMs === null) return;
    this.#lastBrokerPongSentBootMs = bootMs;
    // Durable, because the next process to need this reading is the one that
    // starts after this one dies: `ready` and every `pong` are the only two
    // moments the broker's pong window restarts.
    publishTrunkPongAnchorBootMs(this.#opts.root, bootMs);
  }

  /** H7: the hold-off still to serve, in milliseconds. */
  #resumeHoldOffRemainingMs(): number {
    if (this.#resumeHoldOffUntilBootMs === null) return 0;
    const bootMs = this.#bootNowMs();
    if (bootMs === null) return RESUME_HOLD_OFF_POLL_MS;
    if (this.#resumeHoldOffUntilBootMs === Infinity) {
      this.#resumeHoldOffUntilBootMs = bootMs + RESUME_HOLD_OFF_MS;
      publishTrunkPongAnchorBootMs(this.#opts.root, bootMs);
    }
    return Math.max(0, this.#resumeHoldOffUntilBootMs - bootMs);
  }

  /**
   * A socket error can precede close 1006. The first event tears down the
   * connection, so the error itself must preserve the broker's pong window.
   * Only a peer close frame or an explicit refusal confirms a transport loss
   * left no live link at the broker.
   */
  #holdOffAfterLoss(conn: ActiveConnectionState, reason: string, origin: "local" | "transport"): void {
    // Both auth paths enter awaiting-ready BEFORE dispatch. Even a clean
    // proxy close then cannot tell us whether the broker received auth.
    // Likewise, state.applied may activate the link before state.active
    // reaches us. A site refusal during sync still explicitly releases it.
    const unanswered = conn.phase === "awaiting-ready" ||
      (conn.phase === "syncing" && !(origin === "local" && SITE_STATE_REFUSALS.has(reason)));
    const querying = this.#queryMode === "offered";
    // Neither an upgraded proxy socket awaiting hello nor a signed query
    // can acquire or release a link. Preserve the cold-start rule when we
    // have never seen a hello or served a restored window in this worker.
    if ((conn.phase === "awaiting-hello" || conn.phase === "awaiting-link-state") && this.#queryMode !== "unknown") return;
    const clean =
      (origin === "transport" && RESUME_HOLD_OFF_CLEAN_CLOSE.test(reason)) ||
      SITE_STATE_REFUSALS.has(reason) ||
      (origin === "local" && !RESUME_HOLD_OFF_LOST_LIVENESS.has(reason));
    if (clean && !querying && !unanswered) {
      this.#resumeHoldOffUntilBootMs = null;
      return;
    }
    if (!querying && !unanswered && (origin === "local" || reason === "transport-error")) {
      this.#pendingCloseId = conn.id;
    }
    // Without a proof on this socket, count from loss. The pre-dial guard
    // still protects a restart if even the boot clock is unavailable.
    const anchor = unanswered ? this.#bootNowMs() : this.#lastBrokerPongSentBootMs ?? this.#bootNowMs();
    this.#resumeHoldOffUntilBootMs = Math.max(this.#resumeHoldOffUntilBootMs ?? 0, (anchor ?? Infinity) + RESUME_HOLD_OFF_MS);
    if (anchor !== null) publishTrunkPongAnchorBootMs(this.#opts.root, anchor);
  }

  /**
   * H7 (ruling Q6): recover from a clock discontinuity.
   *
   * The order is the ruling's, and each step is what makes the next one safe:
   * fence the durable authority FIRST, so no effect can be authorized by the
   * link that is about to disappear; close the old link, so nothing is left
   * half-open pointing at a clock the workstation no longer trusts; then
   * re-handshake, because only a fresh `ready` publishes an authority whose
   * deadlines are judged on the new baseline.
   *
   * Leases are released by the terminal input before it asks for this, in the
   * same turn the discontinuity was detected.
   */
  resumeRecovery(reason = "clock-jump"): { readonly ok: boolean; readonly holdOffMs: number } {
    if (this.#terminalStopped) return { ok: false, holdOffMs: 0 };
    this.#fenceRunnerAuthority();
    const conn = this.#activeConn;
    const at = this.#opts.clock.now();
    if (conn !== null) {
      if (conn.phase === "ready" || conn.phase === "syncing") this.#sendRecord(conn, { t: "bye", ch: 0 });
      // A synchronous reply or send failure already decided the wait.
      if (conn.closed) return { ok: true, holdOffMs: this.#resumeHoldOffRemainingMs() };
      this.#holdOffAfterLoss(conn, "clock-discontinuity", "local");
      // The send gate also catches a deadline crossed during the local fence.
      // Keep the scan and its stop priority, including the original hold-off.
      if (conn.draining) {
        conn.wakeLoss ??= "clock-discontinuity";
        return { ok: true, holdOffMs: this.#resumeHoldOffRemainingMs() };
      }
      this.#teardownConnection(conn, `resume-recovery:${reason}`, { notifyLoss: false });
    }
    this.#state = "disconnected";
    this.#persistStatus({ state: "disconnected", reason: `resume-recovery:${reason}`, updatedAt: at });
    this.#emitLinkEvent({ kind: "resume-recovery", at, reason });
    const holdOffMs = this.#resumeHoldOffRemainingMs();
    // Never synchronous: the caller is the terminal input's continuity tick, and
    // a dial inside it would race the leases that tick is still releasing.
    this.#scheduleReconnectWithDelay(0);
    return { ok: true, holdOffMs };
  }

  #scheduleReconnectBackoff(): void {
    if (this.#terminalStopped || this.#reconnectTimer !== null) return;
    const idx = Math.min(this.#backoffAttempt, BACKOFF_BASE_MS.length - 1);
    const base = BACKOFF_BASE_MS[idx]!;
    this.#backoffAttempt += 1;
    const r = Math.min(1, Math.max(0, this.#random()));
    const factor = 0.9 + 0.2 * r;
    const delay = Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_MIN_MS, Math.round(base * factor)));
    this.#scheduleReconnectWithDelay(delay);
  }

  #scheduleReconnectWithDelay(delayMs: number): void {
    if (this.#terminalStopped || this.#reconnectTimer !== null) return;
    const wait = this.#resumeHoldOffRemainingMs();
    // Never put a discovery socket across the ordinary dial deadline. Run
    // it on the next turn so teardown and the worker startup finish first.
    const discover = this.#queryMode === "unknown" && wait > LINK_QUERY_TIMEOUT_MS;
    const holdOffWaitMs = discover || this.#queryMode === "offered" ? 0 : Math.min(wait, RESUME_HOLD_OFF_POLL_MS);
    this.#reconnectTimer = this.#opts.clock.setTimeout(() => {
      this.#reconnectTimer = null;
      if (this.#terminalStopped) return;
      const remaining = this.#resumeHoldOffRemainingMs();
      if (this.#queryMode !== "offered" && remaining > 0) {
        if (discover && remaining > LINK_QUERY_TIMEOUT_MS) this.#attemptConnect(true);
        else this.#scheduleReconnectWithDelay(0);
        return;
      }
      if (this.#queryMode !== "offered") this.#resumeHoldOffUntilBootMs = null;
      this.#attemptConnect();
    }, Math.max(delayMs, holdOffWaitMs));
  }

  #clearReconnectTimer(): void {
    if (this.#reconnectTimer !== null) {
      this.#opts.clock.clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
  }

  #persistStatus(patch: LinkStatusPatch): void {
    this.#pendingStatusPatch = { ...(this.#pendingStatusPatch ?? {}), ...patch,
      ...(!this.#terminalStopped && this.#refreshRefused && { reason: "refresh-refused" }),
      ...(!this.#terminalStopped && this.#pairing?.stepUpRequired && { reason: "step-up-required" }) };
    // Coalesce syncing into activation or failure. Even the status lock
    // can require a disk sync.
    if (this.#state === "syncing") return;
    // A runtime cleanup can leave a clock-only update as the first write.
    // Seed the link fields only if there is no status under the lock.
    const res = writeLinkStatusFile(this.#opts.root, this.#pendingStatusPatch, {
      timeoutMs: 0,
      initial: { state: this.#state, linkGeneration: this.#activeConn?.linkGeneration }
    });
    if (res.ok) {
      this.#pendingStatusPatch = null;
      this.#clearStatusRetryTimer();
      return;
    }
    if (res.busy && this.#statusRetryTimer === null && !this.#terminalStopped) {
      this.#statusRetryTimer = this.#opts.clock.setTimeout(() => {
        this.#statusRetryTimer = null;
        if (this.#pendingStatusPatch) {
          this.#persistStatus(this.#pendingStatusPatch);
        }
      }, 25);
    }
  }

  #clearStatusRetryTimer(): void {
    if (this.#statusRetryTimer !== null) {
      this.#opts.clock.clearTimeout(this.#statusRetryTimer);
      this.#statusRetryTimer = null;
    }
  }

  #emitAudit(fields: { readonly kind: string; readonly instanceId?: string; readonly fingerprint?: string; readonly reason?: string; readonly linkGeneration?: number }): void {
    this.#opts.onAudit?.({
      kind: fields.kind,
      at: this.#opts.clock.now(),
      meshId: this.#opts.enrolment.meshId,
      tenantId: this.#opts.enrolment.tenantId,
      enrolmentRef: this.#opts.enrolment.enrolmentRef,
      ...(fields.instanceId !== undefined ? { instanceId: fields.instanceId } : {}),
      ...(fields.fingerprint !== undefined ? { fingerprint: fields.fingerprint } : {}),
      ...(fields.reason !== undefined ? { reason: fields.reason } : {}),
      ...(fields.linkGeneration !== undefined ? { linkGeneration: fields.linkGeneration } : {})
    });
  }

  #emitLinkEvent(ev: { readonly kind: string; readonly at: number; readonly linkGeneration?: number; readonly reason?: string; readonly outageMs?: number }): void {
    this.#opts.onLinkEvent?.(ev);
  }
}
