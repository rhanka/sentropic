import { randomBytes } from "node:crypto";

import type { H2AWorkspaceRef } from "../../identity.js";
import {
  H2A_SESSION_DEFAULT_EXPIRY_MS,
  H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS,
  H2A_SESSION_NOTIFICATION_TOPICS,
  isSessionExpired,
  type H2AAgentVersion,
  type H2ALaunchContext,
  type H2ASession,
  type H2ASessionInterests,
  type H2ASessionNotificationTopic,
  type H2ASessionState
} from "../../session.js";

import {
  deletePresence,
  deletePresenceAsync,
  listPresence,
  nativeReaderProof,
  readKernelBootId,
  readPresence,
  sameInstanceWorkspace,
  SessionSealRetryError,
  updatePresence,
  updatePresenceAsync,
  writePresenceIfCurrent,
  writePresenceIfCurrentAsync,
  writePresenceSuperseding,
  writePresenceSupersedingAsync,
  type SupersedingWriteResult
} from "../local-files/presence.js";
import { currentIdentity, observeProcess } from "../handover/admission.js";
import { MutationLockUnavailableError, withoutLockOwnership, withRequestLockBudget } from "../handover/mutation.js";
import { appendConductorClaim, listConductorClaims } from "../governance/claims.js";
import { sealSession } from "../identity/session-seal.js";
import type { H2ASendSigner } from "../send.js";
import {
  liveWorkspaceInstances,
  reassertAttachment,
  type ReassertResult
} from "../governance/reassert.js";

/**
 * One heartbeat attempt, reported to `SessionRegistryOptions.touchAttempted`.
 * `lock` names the lock that refused the attempt — the presence lock, or the
 * mutation lock when presence ownership still has to be claimed — is
 * `undefined` when the presence file was reached, and is `unknown` when the
 * failure never got as far as the presence layer. `ok` is false for a refusal
 * AND for a failed write: `nonBlocking` used to answer a refused flock with
 * "nothing to do", which read as success and kept the backoff disarmed.
 */
export interface HeartbeatAttempt {
  readonly sessionId: string;
  readonly lock: "presence" | "mutation" | "unknown" | undefined;
  readonly ok: boolean;
}

/**
 * The one diagnostic a contended heartbeat emits. Its absence is what a quiet
 * window means: a busier writer lock must not produce more lines, only lines
 * later, and `suppressed` counts the ticks that choice skipped.
 */
export interface HeartbeatFailureReport {
  readonly sessionId: string;
  readonly code: string;
  readonly message: string;
  /** Consecutive failed attempts this window coalesced, including its own. */
  readonly suppressed: number;
  /** This window's wait, i.e. how long the next attempt is delayed. */
  readonly windowMs: number;
  /** On a closing line, how many consecutive failures the window held. */
  readonly failures?: number;
}

/**
 * Marks a failure report as the closing line of a contention window rather than
 * the opening one. `stdio.ts` renders it as "recovered after N".
 */
export const HEARTBEAT_RECOVERED = "heartbeat_recovered";


export interface OpenSessionRequest {
  /** Identity of the live attachment. Required. */
  readonly instance: string;
  /** Host CLI hint (claude / codex / gemini / ...). Optional. */
  readonly host?: string;
  /** First-class workspace trace for the perennial identity. */
  readonly workspace?: H2AWorkspaceRef;
  /** Mutable display name for the perennial agent. */
  readonly name?: string;
  /**
   * PID of the holding process. The bridge always passes the AGENT's own pid;
   * when omitted the registry falls back to `defaultPid` (central-hosted) or
   * `process.pid` (standalone) — or refuses when `requireExplicitPid` is set.
   */
  readonly pid?: number;
  /** Agent process start-time (conv-guard epoch); stamped when the bridge knows it. */
  readonly startTime?: number;
  /** Scopes / negotiations the session wants to follow. Defaults to empty arrays. */
  readonly interests?: Partial<H2ASessionInterests>;
  /** Topics the session subscribes to. Defaults to all four canonical topics. */
  readonly subscribedTopics?: readonly H2ASessionNotificationTopic[];
  /** Deployed-version stamp ({cli, skill}) for drift visibility. */
  readonly version?: H2AAgentVersion;
  /** Launch context (e.g. the tmux pane) so wake/relance drivers can target this agent. */
  readonly launchContext?: H2ALaunchContext;
  /** Optional explicit session id (UUID-ish). Generated if omitted. */
  readonly sessionId?: string;
  /**
   * Workspace bound to the caller's IDENTITY (`identity_status.workspaceRoot`
   * resolved through `resolveLocalWorkspace`, plus the identity's host/label).
   * When present, `open` refuses a `workspace` on another path, and a request
   * without one still binds presence to this ref: a session opened over MCP
   * must never publish a presence the conductor election cannot attribute.
   */
  readonly workspaceBinding?: H2AWorkspaceRef;
}

export interface SessionRegistryOptions {
  /** Signer of the instance this server serves: seals its own central-attached rows. */
  readonly sealSigner?: () => H2ASendSigner | undefined;
  /** Stdio process observer, called with the row PID under the publication lock. */
  readonly observeStartTime?: (pid: number) => number | undefined;
  provider?: (request: OpenSessionRequest) => Pick<H2ASession, "providerEvidence" | "providerTransport" | "attachmentId">;
  /** Heartbeat interval (ms). Defaults to H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS. */
  readonly heartbeatIntervalMs?: number;
  /** Expiry window (ms). Defaults to H2A_SESSION_DEFAULT_EXPIRY_MS. */
  readonly expiryMs?: number;
  /**
   * When true, schedule a setInterval that touches each session's heartbeat
   * on disk. Tests can disable it to drive the clock manually.
   */
  readonly autoHeartbeat?: boolean;
  readonly onHeartbeatError?: (error: unknown) => void;
  /**
   * Every heartbeat attempt is reported here as it starts settling, so callers
   * can account for REFUSED attempts too: `nonBlocking` reports a refused
   * flock as no change at all, which would otherwise read as a quiet store.
   */
  readonly touchAttempted?: (attempt: HeartbeatAttempt) => void;
  /**
   * How long a NON-urgent heartbeat may WAIT for the writer lock before
   * giving up and backing off (ms). Defaults to 0 — a pure try-lock: with
   * ~120 mcp-serve processes beating on one store, every bounded wait joins
   * the `.presence.lock` flock queue and the queue itself starves the real
   * mutations (conductor grant, launches) that also need that lock. A
   * skipped beat is harmless: the next tick retries, and once presence ages
   * past half its TTL `heartbeatUrgentLockWait()` still escalates to a
   * bounded blocking wait, so a live peer cannot expire under churn.
   */
  readonly heartbeatLockWaitMs?: number;
  /**
   * Agent-side pid stamped when the caller omits `pid` (a registry hosted
   * behind the central, where `process.pid` would be the CENTRAL's pid — the
   * original bug). An explicit `request.pid` always wins.
   */
  readonly defaultPid?: number;
  /**
   * When true, a pid-less open is REFUSED with `session_pid_required` instead
   * of silently stamping the local process pid. Set by central-hosted servers
   * that could not resolve the agent pid: a loud typed error beats a row that
   * names the wrong owner.
   */
  readonly requireExplicitPid?: boolean;
  /** Liveness probe for the AGENT stamped on presence (#705): a dead agent's
   * row must never be renewed, or TTL expiry can never fire. Fictive in tests. */
  readonly probe?: (pid: number) => ProcessProbe;
}

/** One pid's observation now, plus the frame this process runs in. */
export interface ProcessProbe {
  readonly process?: { readonly startTime?: number; readonly absent?: boolean };
  readonly frame?: ReturnType<typeof currentIdentity>;
}

/** `unknown` never means dead. */
export type AgentLiveness = "alive" | "dead" | "unknown";

interface SessionEntry {
  session: H2ASession;
  heartbeatHandle?: ReturnType<typeof setInterval>;
  touchInFlight?: boolean;
  /**
   * Consecutive ticks that failed to reach the presence file (0 = none). It
   * only grows while the presence update is turned away, so a heartbeat that
   * lands and a row that did not need moving both count as successes.
   */
  lockFailures?: number;
  /** Consecutive ticks the liveness probe answered `unknown`. */
  livenessMisses?: number;
  /** Earliest time the next attempt may run; 0 while nothing is backing off. */
  nextAttemptAt?: number;
  /**
   * Ticks coalesced into the NEXT report. A window emits one line and then
   * counts quietly, so this carries the suppressed attempts forward instead of
   * letting each new window restart the count at one.
   */
  suppressedSinceReport?: number;
  /**
   * Epoch ms of the last heartbeat written to disk (seeded from `open()` and
   * updated on every successful touch). Used to escalate from short probes to
   * a TTL-guarded blocking wait before the session can expire under churn.
   */
  lastHeartbeatMs: number;
  /**
   * Spec 2026-07-25-h2a-lane-addressing §D1b: re-reads the host-native display
   * title (Claude `customTitle` / Codex `thread_name`) so a mid-session rename
   * converges into presence within one heartbeat. Installed only when the
   * operator did NOT pass an explicit `--name`. Absent = the name is frozen.
   */
  resolveDisplayName?: () => string | undefined;
  /**
   * WP-F: in-memory ISO timestamp of the last inbound MCP line for this session.
   * `markActivity()` updates it cheaply on every line; the next heartbeat
   * `touch()` flushes it to the presence file, so a burst never thrashes disk.
   * Seeded at `open()` (the boot handshake counts as activity).
   */
  lastActivityAt?: string;
  /**
   * Identity-derived workspace ref this session's presence is bound to. Absent
   * when the caller supplied neither a binding nor a workspace (tool-only use).
   */
  workspaceBinding?: H2AWorkspaceRef;
  /**
   * Set by `close`: an explicitly closed session is never re-registered by a
   * later `open` of the same id, even though its presence file was deleted.
   */
  closed?: true;
  /**
   * Set by `resume()` (the central-reconnect path): the next eligible tick —
   * or the resume loop itself — re-asserts this session even when its row
   * still looks intact, because a reconnect may have voided the claim while
   * the presence survived. Cleared once a re-assert settles without a store
   * error (a live adverse claim clears it too: the store answered).
   */
  needsReassert?: boolean;
  /** A re-assert is already running for this id; ticks coalesce into it. */
  reassertInFlight?: boolean;
}

/** Typed refusal for a pid-less open behind a central (never stamp its pid). */
export const SESSION_PID_REQUIRED = "session_pid_required";

/** Consecutive `unknown` verdicts after which a row stops being renewed. */
const LIVENESS_MISSES_BEFORE_RETIRE = 3;

const SESSION_WORKSPACE_CONFLICT = "session_workspace_conflict";

/**
 * The binding is authoritative: a request that carries another workspace id is
 * a typed conflict, never a silently rewritten presence.
 */
function assertWorkspaceBinding(
  binding: H2AWorkspaceRef | undefined,
  requested: H2AWorkspaceRef | undefined,
  label: string
): H2AWorkspaceRef | undefined {
  if (!binding || !requested || requested.id === binding.id) return requested;
  throw Object.assign(
    new Error(
      `${label}: workspace ${requested.path ?? requested.id} is not this identity's workspace ${binding.path ?? binding.id}`
    ),
    { code: SESSION_WORKSPACE_CONFLICT }
  );
}

export { SESSION_WORKSPACE_CONFLICT };

function nowIso(): string {
  return new Date().toISOString();
}

function generateSessionId(): string {
  return `sess:${randomBytes(8).toString("hex")}`;
}

/** Default probe: `/proc`'s view of one pid, plus this process's frame. */
function probeProcess(pid: number): ProcessProbe {
  const process = observeProcess(pid);
  try { return { process, frame: currentIdentity() }; } catch { return { process }; }
}

function normalizeTopics(
  raw: readonly string[] | undefined
): readonly H2ASessionNotificationTopic[] {
  if (!raw) return H2A_SESSION_NOTIFICATION_TOPICS;
  const seen = new Set<H2ASessionNotificationTopic>();
  for (const topic of raw) {
    if (
      typeof topic === "string" &&
      (H2A_SESSION_NOTIFICATION_TOPICS as readonly string[]).includes(topic)
    ) {
      seen.add(topic as H2ASessionNotificationTopic);
    }
  }
  return Array.from(seen);
}

/**
 * Per-process registry of MCP sessions. Owns the in-memory map and the
 * heartbeat timers. Each session corresponds to one client connection
 * (one mcp-serve subprocess attachment). The registry writes a presence
 * file under `<root>/.h2a/presence/<sessionId>.json` and keeps it fresh.
 */
export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>();
  private nativeReader?: {
    id: string;
    instance: string;
    check: () => boolean;
    winner?: SupersedingWriteResult["winner"];
  };

  private readonly openingSessionIds = new Set<string>();
  private readonly heartbeatIntervalMs: number;
  private readonly expiryMs: number;
  private readonly autoHeartbeat: boolean;
  private readonly onHeartbeatError?: (error: unknown) => void;
  private readonly touchAttempted?: (attempt: HeartbeatAttempt) => void;
  private readonly heartbeatLockWaitMs: number;
  private readonly provider?: SessionRegistryOptions["provider"];
  private readonly sealSigner?: SessionRegistryOptions["sealSigner"];
  private readonly observeStartTime?: SessionRegistryOptions["observeStartTime"];
  private readonly defaultPid?: number;
  private readonly requireExplicitPid: boolean;
  private readonly probe: (pid: number) => ProcessProbe;
  /** Guards the resume-time re-assert loop: reconnects never stack it. */
  private resumeReasserting = false;

  constructor(
    private readonly root: string,
    options: SessionRegistryOptions = {}
  ) {
    this.heartbeatIntervalMs =
      options.heartbeatIntervalMs ?? H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.expiryMs = options.expiryMs ?? H2A_SESSION_DEFAULT_EXPIRY_MS;
    this.autoHeartbeat = options.autoHeartbeat ?? true;
    this.onHeartbeatError = options.onHeartbeatError;
    this.touchAttempted = options.touchAttempted;
    // 0 = try-lock (see the option's doc): fresh heartbeats never queue on
    // `.presence.lock`; only the past-half-TTL urgent path waits, bounded.
    this.heartbeatLockWaitMs = options.heartbeatLockWaitMs ?? 0;
    this.provider = options.provider;
    this.sealSigner = options.sealSigner;
    this.observeStartTime = options.observeStartTime;
    this.defaultPid = options.defaultPid;
    this.requireExplicitPid = options.requireExplicitPid ?? false;
    this.probe = options.probe ?? probeProcess;
  }

  /** One signer-bound registration. Closing the session explicitly is irreversible. */
  armNativeReader(id: string, active: () => boolean): () => boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.closed || !active()) return () => false;
    let prove: ReturnType<typeof nativeReaderProof>;
    try { prove = nativeReaderProof(this.root, entry.session, this.expiryMs); } catch { return () => false; }
    if (!prove) return () => false;
    const check = (): boolean => {
      const reader = this.nativeReader;
      if (reader?.check !== check) return false;
      try {
        if (active() && Boolean(entry.closed) === Boolean(reader.winner)) {
          const result = prove(reader.winner);
          if (result === "waiting") return false;
          if (result) return true;
        }
      } catch { /* lost proof */ }
      this.nativeReader = undefined;
      return false;
    };
    this.nativeReader = { id, instance: entry.session.instance, check };
    return check;
  }

  retainedInbox(): string | undefined {
    const reader = this.nativeReader;
    return reader?.winner && reader.check() ? reader.instance : undefined;
  }

  /**
   * Whose pid a new presence names. Explicit beats bridge-resolved beats
   * standalone process — and behind a central with no agent pid known, the
   * open is refused instead of stamping the central's own pid (the bug this
   * replaced: `request.pid ?? process.pid` named the wrong owner).
   */
  private resolvePid(request: OpenSessionRequest): number {
    if (request.pid !== undefined) return request.pid;
    if (this.defaultPid !== undefined) return this.defaultPid;
    if (this.requireExplicitPid) {
      throw Object.assign(
        new Error("SessionRegistry.open: 'pid' is required behind a central (refusing to stamp the central pid)"),
        { code: SESSION_PID_REQUIRED }
      );
    }
    return process.pid;
  }

  /**
   * Tri-state, like `ownerLiveness` in the handover layer: a pid alone cannot
   * prove life (the OS recycles it), so the row's `startTime` is compared in
   * this frame. Anything undecidable is `unknown`, never death.
   */
  private agentLiveness(session: H2ASession): AgentLiveness {
    if (session.mirroredAt !== undefined) return "alive";
    const pids = [session.pid, session.launchContext?.nativePty?.cliPid]
      .filter((pid): pid is number => pid !== undefined)
      .map((pid) => ({ pid, seen: this.probe(pid) }));
    if (pids.length === 0) return "alive";
    if (pids.some(({ seen }) => seen.process?.absent === true)) return "dead";
    // A recycled pid answers another start time in this very frame: the agent
    // that recorded it is gone, whatever `kill(pid, 0)` says.
    const known = pids.every(({ pid, seen }) => seen.process?.startTime !== undefined &&
      seen.frame?.bootId !== undefined && seen.frame.pidNamespace !== undefined);
    if (!known) return "unknown";
    return pids.some(({ pid, seen }) => pid === session.pid && session.startTime !== undefined &&
      seen.process?.startTime !== session.startTime) ? "dead" : "alive";
  }

  /**
   * The guard every renewal runs; false means abstain or retire. Only PROVEN
   * death retires. `unknown` keeps the row (TTL decides) up to
   * `LIVENESS_MISSES_BEFORE_RETIRE`: one transient miss never drops a live agent.
   */
  private agentHoldsPlace(sessionId: string, entry: SessionEntry): boolean {
    if (entry.closed) return false;
    const verdict = this.agentLiveness(entry.session);
    entry.livenessMisses = verdict === "alive" ? 0 : (entry.livenessMisses ?? 0) + 1;
    if (verdict === "alive") return true;
    if (verdict === "dead" || entry.livenessMisses >= LIVENESS_MISSES_BEFORE_RETIRE) this.retireDead(sessionId, entry);
    return false;
  }

  /**
   * Write fallback: `touch` reached no row, so it would recreate one. The
   * supersession check is redone INSIDE the presence lock, where a sibling
   * registered since the guard outside it is visible. False when one won.
   */
  private republish(sessionId: string, entry: SessionEntry, row: H2ASession): boolean {
    const result = writePresenceIfCurrent(this.root, row);
    if (!result.liveConflict && result.superseded.length === 0) return true;
    this.retireDead(sessionId, entry, result);
    return false;
  }

  private async republishAsync(sessionId: string, entry: SessionEntry, row: H2ASession,
    options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number }): Promise<boolean> {
    const result = await writePresenceIfCurrentAsync(this.root, row, options);
    if (!result.liveConflict && result.superseded.length === 0) return true;
    this.retireDead(sessionId, entry, result);
    return false;
  }

  /** Stop a dead or superseded entry: drop its timer, mark it, delete its row. */
  private retireDead(sessionId: string, entry: SessionEntry, result?: SupersedingWriteResult): void {
    const reader = this.nativeReader;
    if (reader?.id === sessionId && !entry.closed) {
      if (result?.winner && !result.liveConflict && result.superseded.length === 1) reader.winner = result.winner;
      else this.nativeReader = undefined;
    }
    this.extinguishLocal([sessionId]);
    if (reader?.id === sessionId) reader.check();
    try { deletePresence(this.root, sessionId); } catch { /* best-effort */ }
  }

  /** A live foreign owner (#913 fork guard) refuses the open; otherwise retire
   * what the superseding write extinguished. */
  private acceptSuperseded(result: SupersedingWriteResult): void {
    if (result.liveConflict) throw new Error(`session_concurrent_instance_conflict: live session ${result.liveConflict} already holds this instance in the workspace`);
    this.extinguishLocal(result.superseded);
  }

  onRowRetired?: (id: string) => void;

  /** Retire locally-held entries the superseding write just extinguished. */
  private extinguishLocal(superseded: readonly string[]): void {
    for (const sessionId of superseded) {
      const entry = this.entries.get(sessionId);
      if (!entry) continue;
      if (entry.heartbeatHandle) clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
      entry.closed = true;
      this.onRowRetired?.(sessionId);
    }
  }

  /**
   * The tick count at which the backoff stops growing. Eight ticks of wait is
   * long enough to stop competing with a writer that is actively working, and
   * short enough to stay a small fraction of the presence TTL.
   */
  heartbeatBackoffCapMs(): number {
    const ttlBound = this.expiryMs - 2 * this.heartbeatIntervalMs - this.heartbeatLockWaitMs - 1;
    return Math.max(this.heartbeatIntervalMs, Math.min(this.heartbeatIntervalMs * 8, ttlBound));
  }

  /**
   * The longest a single backoff window can delay the next attempt.
   *
   * Presence must survive a busy writer lock: the counter stops growing at the
   * cap and jitter only shortens a window below it. Under ongoing lock churn
   * where consecutive short probes can still miss, `scheduleHeartbeat` also
   * escalates to a TTL-guarded blocking wait (`heartbeatUrgentLockWait()`)
   * once presence ages past half its TTL, and `recordAttempt` clamps backoff
   * delays so urgent attempts always fit before `expiryMs`.
   */
  heartbeatBackoffMaxWaitMs(): number {
    return this.heartbeatBackoffCapMs();
  }

  /**
   * Bounded blocking wait used once presence has aged past half its TTL.
   * Long enough to queue behind normal writer/handover holds and acquire the
   * lock on release, yet bounded so a genuinely wedged lock still times out.
   */
  heartbeatUrgentLockWait(): number {
    return Math.min(5_000, Math.max(this.heartbeatLockWaitMs, Math.floor(this.expiryMs / 4)));
  }

  private heartbeatUrgentThresholdMs(): number {
    return Math.floor(this.expiryMs / 2);
  }

  private heartbeatAttemptWaitMs(entry: SessionEntry, now: number): number {
    const ageMs = Math.max(0, now - entry.lastHeartbeatMs);
    if (ageMs < this.heartbeatUrgentThresholdMs()) {
      return this.heartbeatLockWaitMs;
    }
    return this.heartbeatUrgentLockWait();
  }

  /**
   * The wait before the NEXT attempt after `failures` consecutive ones:
   * exponential in ticks, jittered into the upper half of [tick/2, ceiling] so
   * that every attaching process in a burst does not come back on the same
   * tick, and zero when nothing failed. The ceiling never exceeds
   * `heartbeatBackoffCapMs()`, which is what the TTL is measured against.
   */
  private heartbeatBackoffMs(failures: number): number {
    if (failures === 0) return 0;
    const ceiling = Math.min(this.heartbeatBackoffCapMs(), this.heartbeatIntervalMs * 2 ** (failures - 1));
    return ceiling * (0.5 + Math.random() / 2);
  }

  /** The wait a single heartbeat attempt is allowed on the writer lock. */
  heartbeatLockWait(): number {
    return this.heartbeatLockWaitMs;
  }

  private armHeartbeat(sessionId: string, entry: SessionEntry): void {
    // R2-04 / #922: never arm long-lived timers while lockOwnership or requestLockBudget ALS is bound.
    withoutLockOwnership(() => withRequestLockBudget(undefined, () => {
      entry.heartbeatHandle = setInterval(() => {
        void this.scheduleHeartbeat(sessionId, entry);
      }, this.heartbeatIntervalMs);
      entry.heartbeatHandle.unref?.();
    }));
  }

  /**
   * One tick. A tick that still belongs to an open backoff window is COALESCED
   * into the window's single report instead of retrying: under writer-lock
   * churn, retrying every tick cannot succeed anyway and each failure was a
   * line on the central's stderr.
   */
  private async scheduleHeartbeat(sessionId: string, entry: SessionEntry): Promise<void> {
    if (!this.agentHoldsPlace(sessionId, entry)) return;
    if (entry.touchInFlight) {
      // An attempt that outlived its tick is still contention, not a quiet store.
      if (entry.lockFailures) {
        entry.suppressedSinceReport = (entry.suppressedSinceReport ?? 0) + 1;
      }
      return;
    }
    const now = Date.now();
    if (entry.lockFailures && now < (entry.nextAttemptAt ?? 0)) {
      entry.suppressedSinceReport = (entry.suppressedSinceReport ?? 0) + 1;
      return;
    }
    const waitMs = this.heartbeatAttemptWaitMs(entry, now);
    // The automatic re-registration (B4) runs BEFORE the touch, on this same
    // heartbeat: a touch only refreshes a row that is still there — it would
    // merely refresh a STALE row and keep an `opening` row parked, hiding both
    // from the repair, and neither path re-asserts the conductor claim. The
    // repair is bounded to one attempt: a sick store reports through the SAME
    // `recordAttempt` backoff as a failed touch (coalescence +
    // `nextAttemptAt`), never one burst per tick, and a live adverse claim is
    // never stolen (`reassertAttachment` reports a typed conflict and leaves
    // the log untouched).
    if (entry.needsReassert || this.repairDue(sessionId)) {
      // A failed repair already reported through the backoff: the touch would
      // fail the same way on the same sick store, so it waits for the next
      // window instead of doubling the tick's reports.
      if (!await this.maybeReassertAsync(sessionId, entry)) return;
    }
    await this.touchAsync(sessionId, { nonBlocking: true, waitMs })
      .catch((error) => {
        // `touchAsync` records every failure it can attribute; only a failure
        // that never reached that point is recorded here, and `recordAttempt`
        // already notifies `onHeartbeatError` once.
        if ((error as { heartbeatRecorded?: boolean })?.heartbeatRecorded) return;
        this.recordAttempt(entry, { sessionId, lock: "unknown", ok: false }, error);
      });
  }

  /**
   * One bounded re-assert when it is due: the row is gone, stale, or parked
   * in `opening`, or a reconnect flagged this session. Returns whether the
   * tick may proceed to the touch: a success — and a reached store that
   * reports a live adverse claim — clears the flag, so a healthy bridge never
   * re-asserts twice; a store error keeps the flag, arms the #706 backoff,
   * and returns false so the touch (which would fail the same way) waits for
   * the next window instead of doubling the tick's reports.
   */
  private async maybeReassertAsync(sessionId: string, entry: SessionEntry): Promise<boolean> {
    if (entry.closed || entry.reassertInFlight) return true;
    if (!entry.needsReassert && !this.repairDue(sessionId)) return true;
    entry.reassertInFlight = true;
    try {
      const outcome = await this.reassertAsync(sessionId, { maxAttempts: 1 });
      if (outcome.error === undefined) {
        entry.needsReassert = false;
        return true;
      }
      entry.needsReassert = true;
      this.recordAttempt(entry, { sessionId, lock: undefined, ok: false }, new Error(outcome.error));
      return false;
    } catch (error) {
      entry.needsReassert = true;
      this.recordAttempt(entry, { sessionId, lock: undefined, ok: false }, error);
      return false;
    } finally {
      entry.reassertInFlight = false;
    }
  }

  /**
   * Whether the row needs the repair path right now: gone (swept), stale
   * past the heartbeat the stall outran, or parked in `opening` (a handshake
   * that never completed). A read failure counts as due — the repair is
   * idempotent, and a sick store reports through the bounded attempt.
   */
  private repairDue(sessionId: string): boolean {
    let current: H2ASession | undefined;
    try {
      current = readPresence(this.root, sessionId);
    } catch {
      return true;
    }
    if (current === undefined) return true;
    if (current.state === "opening") return true;
    return isSessionExpired(current, { expiryMs: this.expiryMs });
  }

  /**
   * Record an attempt's outcome and arm the next backoff step. A success — a
   * heartbeat that landed, or a row already fresh enough to need no write —
   * resets the counter, so the tick after it is attempted immediately again.
   *
   * One line per WINDOW: the opening failure is reported with the attempts it
   * coalesced so far, and a further attempt inside the same window only bumps
   * the count. `suppressedSinceReport` is what the next window opens with, so
   * the count never restarts at 1 after the first line — that would put one
   * line per tick back on the central's stderr.
   */
  private recordAttempt(entry: SessionEntry, attempt: HeartbeatAttempt, error?: unknown): void {
    if (attempt.ok) {
      const failures = entry.lockFailures ?? 0;
      entry.lockFailures = 0;
      entry.nextAttemptAt = 0;
      entry.suppressedSinceReport = 0;
      if (failures) {
        // Closing line of the window. `failures` is the window's length, not a
        // count of attempts folded into THIS line: the window's own lines
        // already reported theirs, so reporting them again would double-count.
        try { this.onHeartbeatError?.({ sessionId: attempt.sessionId, code: HEARTBEAT_RECOVERED, message: HEARTBEAT_RECOVERED, suppressed: 0, windowMs: 0, failures }); } catch { /* diagnostic only */ }
      }
    } else {
      const now = Date.now();
      entry.lockFailures = (entry.lockFailures ?? 0) + 1;
      const baseWaitMs = this.heartbeatBackoffMs(entry.lockFailures);
      // Never let a backoff window sleep past the half-TTL urgent threshold:
      // once presence ages past half its TTL, urgent blocking retries run on
      // tick cadence so the entire second half of the TTL is available.
      const urgentAt = entry.lastHeartbeatMs + this.heartbeatUrgentThresholdMs();
      const waitMs = Math.min(baseWaitMs, Math.max(this.heartbeatIntervalMs, urgentAt - now));
      entry.nextAttemptAt = now + waitMs;
      const coalesced = (entry.suppressedSinceReport ?? 0) + 1;
      entry.suppressedSinceReport = 0;
      const err = error as { code?: unknown; message?: unknown } | undefined;
      const isLockUnavailable =
        error instanceof MutationLockUnavailableError || err?.code === "mutation_lock_unavailable";
      const code = isLockUnavailable
        ? "mutation_lock_unavailable"
        : typeof err?.code === "string" && err.code.length > 0
          ? err.code
          : error instanceof Error && error.message.length > 0
            ? error.message
            : "heartbeat_failed";
      const message = isLockUnavailable
        ? "mutation_lock_unavailable"
        : error instanceof Error && error.message.length > 0
          ? error.message
          : typeof err?.message === "string" && err.message.length > 0
            ? err.message
            : String(error ?? code);
      const report: HeartbeatFailureReport = {
        sessionId: attempt.sessionId,
        code,
        message,
        suppressed: coalesced,
        windowMs: Math.round(waitMs)
      };
      try { this.onHeartbeatError?.(report); } catch { /* diagnostic only */ }
    }
    try { this.touchAttempted?.(attempt); } catch { /* diagnostic only */ }
  }

  private providerFields(request: OpenSessionRequest): Pick<H2ASession, "providerEvidence" | "providerTransport" | "attachmentId"> {
    const { providerEvidence, providerTransport, attachmentId } = this.provider?.(request) ?? {};
    return { ...(providerTransport !== undefined ? { providerTransport } : {}),
      ...(providerEvidence !== undefined ? { providerEvidence } : {}),
      ...(attachmentId !== undefined ? { attachmentId } : {}) };
  }

  private buildSession(request: OpenSessionRequest, sessionId: string, now: string): H2ASession {
    return {
      sessionId,
      instance: request.instance,
      ...(request.host !== undefined ? { host: request.host } : {}),
      ...(request.workspace !== undefined ? { workspace: request.workspace } : {}),
      ...(request.name !== undefined ? { name: request.name } : {}),
      ...(request.version !== undefined ? { version: request.version } : {}),
      ...(request.launchContext !== undefined ? { launchContext: request.launchContext } : {}),
      ...this.providerFields(request),
      pid: this.resolvePid(request),
      ...(request.startTime !== undefined ? { startTime: request.startTime } : {}),
      startedAt: now,
      heartbeatAt: now,
      // WP-F: boot = a live MCP channel (the initialize handshake just landed).
      lastMcpActivityAt: now,
      state: "live",
      interests: {
        scopes: request.interests?.scopes ?? [],
        negotiations: request.interests?.negotiations ?? []
      },
      subscribedTopics: normalizeTopics(request.subscribedTopics)
    };
  }

  /**
   * Resolve the workspace ref an open must publish. The identity binding wins:
   * a caller may not publish a presence on another path, and a request that
   * omits `workspace` inherits the binding instead of publishing a path-free
   * row the conductor election can never attribute.
   */
  private boundWorkspace(
    request: OpenSessionRequest,
    label: string
  ): H2AWorkspaceRef | undefined {
    const binding = request.workspaceBinding;
    if (!binding) return request.workspace;
    const requested = assertWorkspaceBinding(binding, request.workspace, label);
    return requested ?? binding;
  }

  private preparePublication(previous?: H2ASession) {
    const observe = this.observeStartTime;
    const signer = this.sealSigner?.();
    return (session: H2ASession, persisted?: H2ASession): H2ASession => {
      const prior = persisted?.attachmentSeal ? persisted : previous;
      const { attachmentSeal: _seal, startTime: requestedBirth, ...fields } = session;
      const directObservation = observe && session.providerTransport !== "central";
      const birth = observe && session.pid !== undefined ? observe(session.pid) : requestedBirth;
      const startTime = birth ?? (prior?.attachmentSeal && prior.pid === session.pid ? prior.startTime : undefined);
      const row: H2ASession = startTime === undefined ? fields : { ...fields, startTime };
      const sealed = directObservation && startTime === undefined ? row : sealSession(row, signer);
      if (sealed.attachmentSeal || !prior?.attachmentSeal) return sealed;
      const bootId = readKernelBootId() ?? row.bootId ?? prior.bootId;
      if (prior.instance !== row.instance || prior.sessionId !== row.sessionId ||
          prior.attachmentId !== row.attachmentId || prior.pid !== row.pid ||
          prior.startTime !== row.startTime || prior.bootId === undefined || prior.bootId !== bootId) {
        throw new SessionSealRetryError();
      }
      return { ...row, ...(bootId !== undefined ? { bootId } : {}), attachmentSeal: prior.attachmentSeal };
    };
  }

  private publishOpen(row: H2ASession, previous?: H2ASession): H2ASession {
    const written = writePresenceSuperseding(this.root, row, this.preparePublication(previous));
    this.acceptSuperseded(written);
    return written.publishedSession ?? row;
  }

  private async publishOpenAsync(row: H2ASession, previous?: H2ASession): Promise<H2ASession> {
    const written = await writePresenceSupersedingAsync(this.root, row, { prepare: this.preparePublication(previous) });
    this.acceptSuperseded(written);
    return written.publishedSession ?? row;
  }

  private localPredecessor(row: H2ASession): SessionEntry | undefined {
    if (!this.observeStartTime || row.providerTransport === "central") return undefined;
    for (const entry of this.entries.values()) {
      if (!entry.closed && entry.session.pid === row.pid && sameInstanceWorkspace(entry.session, row)) return entry;
    }
  }

  open(request: OpenSessionRequest): H2ASession {
    if (typeof request.instance !== "string" || request.instance.length === 0) {
      throw new TypeError("SessionRegistry.open: 'instance' is required");
    }
    const sessionId = request.sessionId ?? generateSessionId();
    if (this.entries.has(sessionId) || this.openingSessionIds.has(sessionId)) {
      const held = this.entries.get(sessionId);
      // A retry from the same attachment (same instance) rewrites its own row
      // instead of failing: `already open` stranded a live attachment whose
      // presence had been swept, with no way to repair it over MCP.
      if (!held || held.closed || held.session.instance !== request.instance) {
        throw new Error(`SessionRegistry.open: session ${sessionId} already open`);
      }
      return this.refresh(sessionId, held, request);
    }
    const workspace = this.boundWorkspace(request, "SessionRegistry.open");
    const now = nowIso();
    const row = this.buildSession({ ...request, workspace }, sessionId, now);
    const prior = this.localPredecessor(row);
    // Reobserve our old row under its own ID before the strict sibling check.
    if (prior) this.refresh(prior.session.sessionId, prior, { instance: prior.session.instance, workspace: prior.session.workspace });
    const session = this.publishOpen(row);
    const entry: SessionEntry = { session, lastActivityAt: now, lastHeartbeatMs: Date.parse(now) };
    if (workspace !== undefined) entry.workspaceBinding = workspace;
    if (this.autoHeartbeat) {
      this.armHeartbeat(sessionId, entry);
    }
    this.entries.set(sessionId, entry);
    return session;
  }

  async openAsync(request: OpenSessionRequest): Promise<H2ASession> {
    if (typeof request.instance !== "string" || request.instance.length === 0) {
      throw new TypeError("SessionRegistry.openAsync: 'instance' is required");
    }
    const sessionId = request.sessionId ?? generateSessionId();
    // PR-05: reserve sessionId synchronously before the first await to reject concurrent duplicates.
    if (this.entries.has(sessionId) || this.openingSessionIds.has(sessionId)) {
      const held = this.entries.get(sessionId);
      if (!held || held.closed || held.session.instance !== request.instance) {
        throw new Error(`SessionRegistry.openAsync: session ${sessionId} already open`);
      }
      return this.refreshAsync(sessionId, held, request);
    }
    this.openingSessionIds.add(sessionId);
    try {
      const workspace = this.boundWorkspace(request, "SessionRegistry.openAsync");
      const now = nowIso();
      const row = this.buildSession({ ...request, workspace }, sessionId, now);
      const prior = this.localPredecessor(row);
      if (prior) await this.refreshAsync(prior.session.sessionId, prior, { instance: prior.session.instance, workspace: prior.session.workspace });
      const session = await this.publishOpenAsync(row);
      const entry: SessionEntry = { session, lastActivityAt: now, lastHeartbeatMs: Date.parse(now) };
      if (workspace !== undefined) entry.workspaceBinding = workspace;
      if (this.autoHeartbeat) {
        this.armHeartbeat(sessionId, entry);
      }
      this.entries.set(sessionId, entry);
      return session;
    } finally {
      this.openingSessionIds.delete(sessionId);
    }
  }

  /**
   * Re-open a session this process already holds (same id, same instance): the
   * heartbeat is the only writer allowed to resurrect a row, so this rewrites
   * the presence in place — a live binding, the full identity workspace, a
   * fresh heartbeat — and is idempotent. It never allocates a second id.
   */
  private refresh(
    sessionId: string,
    entry: SessionEntry,
    request: OpenSessionRequest
  ): H2ASession {
    const workspace = this.boundWorkspace(request, "SessionRegistry.open");
    const now = nowIso();
    const next = this.publishOpen({
      ...this.applyRequest(entry.session, request),
      ...(workspace !== undefined ? { workspace } : {}),
      state: "live",
      heartbeatAt: now,
      lastMcpActivityAt: now
    }, entry.session);
    // Nothing is committed to the entry before the row is: a refused write
    // (live sibling) must not leave a name or workspace behind.
    entry.session = next;
    if (workspace !== undefined) entry.workspaceBinding = workspace;
    entry.lastActivityAt = now;
    entry.lastHeartbeatMs = Date.parse(now);
    return next;
  }

  private async refreshAsync(
    sessionId: string,
    entry: SessionEntry,
    request: OpenSessionRequest
  ): Promise<H2ASession> {
    const workspace = this.boundWorkspace(request, "SessionRegistry.openAsync");
    const now = nowIso();
    const next = await this.publishOpenAsync({
      ...this.applyRequest(entry.session, request),
      ...(workspace !== undefined ? { workspace } : {}),
      state: "live",
      heartbeatAt: now,
      lastMcpActivityAt: now
    }, entry.session);
    entry.session = next;
    if (workspace !== undefined) entry.workspaceBinding = workspace;
    entry.lastActivityAt = now;
    entry.lastHeartbeatMs = Date.parse(now);
    return next;
  }

  /**
   * Drop an entry after an explicit close, remembering that this id was closed
   * so a later `open` of the same id cannot re-register a presence the operator
   * ended on purpose (close is a decision, a sweep is not).
   */
  private retire(sessionId: string, entry: SessionEntry | undefined): void {
    if (!entry) {
      this.entries.delete(sessionId);
      return;
    }
    entry.closed = true;
    entry.heartbeatHandle = undefined;
    this.entries.set(sessionId, entry);
  }

  /** Fold the mutable request fields into a session without dropping a name. */
  private applyRequest(session: H2ASession, request: OpenSessionRequest): H2ASession {
    const patch: Record<string, unknown> = {};
    if (request.host !== undefined) patch.host = request.host;
    if (request.name !== undefined) patch.name = request.name;
    if (request.version !== undefined) patch.version = request.version;
    if (request.pid !== undefined) patch.pid = request.pid;
    if (request.startTime !== undefined) patch.startTime = request.startTime;
    if (request.launchContext !== undefined) patch.launchContext = request.launchContext;
    if (request.interests !== undefined) {
      patch.interests = {
        scopes: request.interests.scopes ?? session.interests.scopes,
        negotiations: request.interests.negotiations ?? session.interests.negotiations
      };
    }
    if (request.subscribedTopics !== undefined) {
      patch.subscribedTopics = normalizeTopics(request.subscribedTopics);
    }
    const next = { ...session, ...patch } as Record<string, unknown>;
    if (!this.provider) return next as unknown as H2ASession;
    // Proof is re-observed on every refresh: an omitted or undefined field clears the
    // stale one, and the row never holds an undefined key (canonical checkpoints refuse it).
    delete next.providerEvidence;
    delete next.providerTransport;
    delete next.attachmentId;
    return { ...next, ...this.providerFields({ ...session, ...request } as OpenSessionRequest) } as unknown as H2ASession;
  }

  close(sessionId: string, finalState: H2ASessionState = "closed"): H2ASession | undefined {
    if (this.nativeReader?.id === sessionId) this.nativeReader = undefined;
    const entry = this.entries.get(sessionId);
    if (entry?.heartbeatHandle) {
      clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
    try {
      const updated = updatePresence(this.root, sessionId, {
        state: finalState,
        heartbeatAt: nowIso()
      });
      if (finalState === "closed" || finalState === "expired") {
        deletePresence(this.root, sessionId);
      }
      return updated;
    } finally {
      this.retire(sessionId, entry);
    }
  }

  async closeAsync(
    sessionId: string,
    finalState: H2ASessionState = "closed",
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<H2ASession | undefined> {
    if (this.nativeReader?.id === sessionId) this.nativeReader = undefined;
    const entry = this.entries.get(sessionId);
    if (entry?.heartbeatHandle) {
      clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
    try {
      const updated = await updatePresenceAsync(this.root, sessionId, {
        state: finalState,
        heartbeatAt: nowIso()
      }, options);
      if (finalState === "closed" || finalState === "expired") {
        await deletePresenceAsync(this.root, sessionId, options);
      }
      return updated;
    } finally {
      this.retire(sessionId, entry);
    }
  }

  /**
   * Install (or replace) the host-native display-name resolver for a session.
   * Spec 2026-07-25-h2a-lane-addressing §D1b. Idempotent on unknown ids.
   */
  setDisplayNameResolver(
    sessionId: string,
    resolve: () => string | undefined
  ): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.resolveDisplayName = resolve;
  }

  /**
   * Re-derive the host-native display name for a session, returning it only
   * when it is a real CHANGE worth writing.
   *
   * Deliberately conservative in three ways (spec §D1b):
   * - a resolver that throws is swallowed — a naming bug must never break the
   *   heartbeat, which is what liveness is computed from;
   * - `undefined` (transcript rotated, deleted, or not yet findable) keeps the
   *   name we already have. It must NEVER downgrade a real host-native name back
   *   to the cwd basename — refresh is monotonic in confidence;
   * - an unchanged value returns undefined so the patch key is omitted entirely
   *   rather than re-writing the same string.
   */
  private nextDisplayName(entry: SessionEntry): string | undefined {
    if (!entry.resolveDisplayName) return undefined;
    let resolved: string | undefined;
    try {
      resolved = entry.resolveDisplayName();
    } catch {
      return undefined;
    }
    if (!resolved) return undefined;
    if (resolved === entry.session.name) return undefined;
    return resolved;
  }

  /** Mark heartbeat on disk for a known session. Idempotent on unknown ids. */
  touch(sessionId: string): H2ASession | undefined {
    const entry = this.entries.get(sessionId);
    // A closed session keeps no presence: its heartbeat must never resurrect it.
    if (!entry || entry.closed) return undefined;
    if (!this.agentHoldsPlace(sessionId, entry)) return undefined;
    const nextName = this.nextDisplayName(entry);
    let updated = updatePresence(this.root, sessionId, {
      heartbeatAt: nowIso(),
      // WP-F: flush the latest in-memory MCP-activity timestamp alongside the
      // blind heartbeat. Unlike heartbeatAt (which the external keepalive prober
      // can also refresh), this only advances on real inbound MCP traffic.
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      ...(nextName ? { name: nextName } : {})
    });
    if (!updated) {
      updated = {
        ...entry.session,
        heartbeatAt: nowIso(),
        ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
        ...(nextName ? { name: nextName } : {})
      };
      if (!this.republish(sessionId, entry, updated)) return undefined;
    }
    if (updated) {
      entry.session = updated;
      entry.lastHeartbeatMs = Date.parse(updated.heartbeatAt);
    }
    return updated;
  }

  async touchAsync(
    sessionId: string,
    options?: { timeoutMs?: number; nonBlocking?: boolean; waitMs?: number }
  ): Promise<H2ASession | undefined> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed || entry.touchInFlight) return undefined;
    if (!this.agentHoldsPlace(sessionId, entry)) return undefined;
    entry.touchInFlight = true;
    // `nonBlocking` answers a refused flock by throwing, and a refusal is not
    // "nothing to do": recording it is the only way the backoff ever engages.
    // The lock that refused comes from the presence layer, which is the only
    // code that knows whether presence ownership still needed the mutation lock.
    const refused = { lock: undefined as "presence" | "mutation" | undefined };
    const attemptOptions = {
      ...options,
      onLockAttempt: (lock: "presence" | "mutation", result: "taken" | "refused"): void => {
        if (result === "refused") refused.lock ??= lock;
      }
    };
    try {
      const nextName = this.nextDisplayName(entry);
      let updated: H2ASession | undefined;
      try {
        updated = await updatePresenceAsync(this.root, sessionId, () => ({
          heartbeatAt: nowIso(),
          ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
          ...(nextName ? { name: nextName } : {})
        }), attemptOptions);
        if (!updated) {
          updated = {
            ...entry.session,
            heartbeatAt: nowIso(),
            ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
            ...(nextName ? { name: nextName } : {})
          };
          if (!(await this.republishAsync(sessionId, entry, updated, attemptOptions))) return undefined;
        }
      } catch (error) {
        // A refused lock or write error leaves the row untouched, so nothing
        // was refreshed and the attempt must count as a failure.
        this.recordAttempt(entry, { sessionId, lock: refused.lock, ok: false }, error);
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { heartbeatRecorded: true });
      }
      entry.session = updated;
      entry.lastHeartbeatMs = Date.parse(updated.heartbeatAt);
      this.recordAttempt(entry, { sessionId, lock: refused.lock, ok: true });
      return updated;
    } finally {
      entry.touchInFlight = false;
    }
  }

  /**
   * Re-publish this session's presence when it is no longer a LIVE row while the
   * session lives on — the sweep case: a janitor pass (or an external reaper)
   * removes a live row during an event-loop stall, nothing used to put it back,
   * and the claim folds to its holder only through that row.
   *
   * Liveness is the ROW's, not this process's belief: a row that is gone, stale
   * (a heartbeat the stall outran) or parked (`opening`, the state a session is
   * left in when it never reached its handshake) is invisible to the election.
   * Repairing the row means writing it live again.
   *
   * Idempotent by construction: a fresh, visible row is left untouched, and an
   * unknown or explicitly closed id is never resurrected — close is a decision,
   * a gap is not.
   *
   * @returns `{ repaired }` — true only when the row was written back.
   */
  reassertPresence(sessionId: string): { repaired: boolean; session?: H2ASession } {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false };
    if (!this.agentHoldsPlace(sessionId, entry)) return { repaired: false };
    const now = nowIso();
    const next: H2ASession = {
      ...entry.session,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      heartbeatAt: now
    };
    const patch = {
      heartbeatAt: now,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {})
    };
    let repaired = false;
    const current = readPresence(this.root, sessionId);
    // An update only reaches a row the store still reads back. A swept row, and
    // a stale one the janitor would ignore, are both written whole instead.
    const visible = current !== undefined &&
      !isSessionExpired(current, { expiryMs: this.expiryMs });
    let updated: H2ASession | undefined;
    if (visible) {
      updated = updatePresence(this.root, sessionId, patch);
    } else if (current?.state === "opening") {
      updated = updatePresence(this.root, sessionId, { ...patch, state: entry.session.state });
    }
    if (!updated) {
      if (!this.republish(sessionId, entry, next)) return { repaired: false };
      updated = next;
      repaired = true;
    } else if (current?.state === "opening") {
      repaired = true;
    }
    entry.session = updated;
    entry.lastHeartbeatMs = Date.parse(updated.heartbeatAt);
    return { repaired, session: updated };
  }

  async reassertPresenceAsync(
    sessionId: string,
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<{ repaired: boolean; session?: H2ASession }> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false };
    if (!this.agentHoldsPlace(sessionId, entry)) return { repaired: false };
    const now = nowIso();
    const next: H2ASession = {
      ...entry.session,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {}),
      heartbeatAt: now
    };
    const patch = {
      heartbeatAt: now,
      ...(entry.lastActivityAt ? { lastMcpActivityAt: entry.lastActivityAt } : {})
    };
    let repaired = false;
    const current = readPresence(this.root, sessionId);
    const visible = current !== undefined &&
      !isSessionExpired(current, { expiryMs: this.expiryMs });
    let updated: H2ASession | undefined;
    if (visible) {
      updated = await updatePresenceAsync(this.root, sessionId, patch, options);
    } else if (current?.state === "opening") {
      updated = await updatePresenceAsync(this.root, sessionId, { ...patch, state: entry.session.state }, options);
    }
    if (!updated) {
      if (!(await this.republishAsync(sessionId, entry, next, options))) return { repaired: false };
      updated = next;
      repaired = true;
    } else if (current?.state === "opening") {
      repaired = true;
    }
    entry.session = updated;
    entry.lastHeartbeatMs = Date.parse(updated.heartbeatAt);
    return { repaired, session: updated };
  }

  /**
   * The bridge-side repair, on the heartbeat that already runs: re-publish a
   * row that is no longer live while this session lives, then re-assert a claim
   * this instance still holds. Never after a close, never over another LIVE
   * claim, never for a claim a release took away. Heartbeat and reconnect
   * callers pass `maxAttempts: 1`: the tick-level #706 backoff spaces retries,
   * so a sick store never takes a burst per tick.
   */
  async reassertAsync(sessionId: string, options?: { readonly maxAttempts?: number }): Promise<ReassertResult> {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.closed) return { repaired: false, reasserted: false, attempts: 0 };
    if (!this.agentHoldsPlace(sessionId, entry)) return { repaired: false, reasserted: false, attempts: 0 };
    const attemptOptions = options?.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {};
    return reassertAttachment(
      {
        sessionId,
        instance: entry.session.instance,
        ...(entry.session.workspace !== undefined ? { workspace: entry.session.workspace } : {})
      },
      {
        holds: (id) => this.holds(id),
        publish: () => this.reassertPresenceAsync(sessionId),
        readClaims: () => listConductorClaims(this.root),
        claimsRoot: this.root,
        // Ourselves included: the re-assertion reads this view AFTER the publish
        // and excludes its own row, so it must see every LIVE row to tell a
        // repaired holder from a rival holding the workspace.
        liveInWorkspace: (workspaceId) =>
          liveWorkspaceInstances(this.root, workspaceId),
        appendClaim: (event) => appendConductorClaim(this.root, event)
      },
      attemptOptions
    );
  }

  /** True while this id is held by a live (not explicitly closed) session. */
  holds(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    return entry !== undefined && !entry.closed;
  }

  /**
   * WP-F: record that the MCP channel carried an inbound line right now. Cheap
   * (in-memory only); flushed to the presence file by the next heartbeat
   * `touch()`. No-op on an unknown session id.
   */
  markActivity(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (entry) entry.lastActivityAt = nowIso();
  }

  /** Snapshot of the live in-memory sessions held by this process. */
  list(): H2ASession[] {
    return Array.from(this.entries.values())
      .filter((entry) => !entry.closed)
      .map((entry) => entry.session);
  }

  /** Suspend owner heartbeats without deleting the checkpointed presence. */
  suspend(): void {
    for (const entry of this.entries.values()) {
      if (entry.heartbeatHandle) clearInterval(entry.heartbeatHandle);
      entry.heartbeatHandle = undefined;
    }
  }

  /**
   * Re-arm owner heartbeats after a suspend, and re-assert what is still held
   * (the central-reconnect path): a reconnect may have voided the claim while
   * the presence survived, so every live session is flagged and re-asserted
   * immediately instead of waiting a full interval. Bounded: one attempt per
   * session, sequential, never stacked across reconnects; a store error keeps
   * the flag so the next eligible tick retries through the #706 backoff.
   */
  resume(): void {
    if (!this.autoHeartbeat) return;
    for (const [id, entry] of this.entries) {
      if (!entry.heartbeatHandle && !entry.closed) {
        this.armHeartbeat(id, entry);
      }
      if (!entry.closed) entry.needsReassert = true;
    }
    void this.resumeReassertAll();
  }

  private async resumeReassertAll(): Promise<void> {
    if (this.resumeReasserting) return;
    this.resumeReasserting = true;
    try {
      for (const [id, entry] of this.entries) {
        if (entry.closed || !entry.needsReassert || entry.reassertInFlight) continue;
        entry.reassertInFlight = true;
        try {
          const outcome = await this.reassertAsync(id, { maxAttempts: 1 });
          if (outcome.error === undefined) {
            entry.needsReassert = false;
          } else {
            this.recordAttempt(entry, { sessionId: id, lock: undefined, ok: false }, new Error(outcome.error));
          }
        } catch (error) {
          this.recordAttempt(entry, { sessionId: id, lock: undefined, ok: false }, error);
        } finally {
          entry.reassertInFlight = false;
        }
      }
    } finally {
      this.resumeReasserting = false;
    }
  }

  /**
   * Scan all presence files under root (own + peers), filtered by freshness.
   *
   * L2: `sweep:false` also disables orphan temporary-file collection so
   * discovery / inbox reads on pending identity or a read-only store never
   * attempt a write. Published presence files are never deleted by a scan.
   */
  scanFresh(now: number = Date.now(), options?: { sweep?: boolean }): H2ASession[] {
    return listPresence(this.root, {
      now,
      expiryMs: this.expiryMs,
      ...(options?.sweep !== undefined ? { sweep: options.sweep } : {})
    });
  }

  /**
   * Close every live session held by this process. Idempotent. Used by
   * mcp-serve's shutdown hook when stdin reaches EOF or a signal lands.
   */
  closeAll(finalState: H2ASessionState = "closed"): void {
    for (const sessionId of Array.from(this.entries.keys())) {
      try {
        this.close(sessionId, finalState);
      } catch {
        // best-effort cleanup
      }
    }
  }

  async closeAllAsync(
    finalState: H2ASessionState = "closed",
    options?: { timeoutMs?: number; nonBlocking?: boolean }
  ): Promise<void> {
    for (const sessionId of Array.from(this.entries.keys())) {
      try {
        await this.closeAsync(sessionId, finalState, options);
      } catch {
        // best-effort cleanup
      }
    }
  }
}
