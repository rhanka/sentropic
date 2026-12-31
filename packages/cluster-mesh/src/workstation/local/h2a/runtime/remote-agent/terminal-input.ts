/**
 * LH-09 remote terminal input, control lease, replay, filter & surveillance module.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

// PORT-EDGE: inject (P8)
import { loadH2aRuntime } from "../../inject-ports.js";

import { isRemoteControlKilledByEnv } from "./flag.js";
import {
  askRunnerAuthority,
  denyAllRunnerAuthority,
  type RunnerAuthorityCheck
} from "./runner-authority.js";
import type { ShareAllowedResult } from "./exclusions.js";
import { readRemoteControlKillFlag } from "./service.js";
import type { LeaseDeadlineClock } from "./lease-deadline.js";
import type { NativeObserverScreen, NativeObserverSessionState } from "./terminal-bridge.js";
import type { ClaudeFinal, ClaudeOrder, ClaudeRefusal } from "../../../../../trunk/claude-change.js";
import { completeClaudeFrame } from "../../../../terminal/claude-picker.js";
import { claudeKeys, type ClaudeKey, type ClaudeWrite, type GuardedClaudePort } from "../../../../conversation/claude-change.js";
import {
  inputLogFilePath,
  openTerminalInputLog,
  purgeStaleIncarnationLogs,
  type EpochEndReason,
  type TerminalInputLog
} from "./terminal-input-log.js";
import {
  createTerminalReplyFilter,
  type TerminalReplyFilter
} from "../../../../terminal/index.js";
import type { TrunkChannelContext, TrunkTerminalConsumer } from "./trunk-client.js";
import type { TypingGuard } from "./typing-guard.js";
import type { Cli } from "../../../../conversation/adapters/contract.js";
import type { AttachedMessage, SessionFileStore } from "./file-store.js";
import {
  TERMINAL_INPUT_MAX_BYTES,
  type ControlState,
  type TermCtl,
  type TermIn,
  type TermInSync,
  type TermResize,
  type TermStop,
  type TrunkTerminalRecord
} from "./types.js";

export const REMOTE_CONTROL_ACTIVITY_WINDOW_MS = 30_000 as const;
export const REMOTE_CONTROL_IDLE_TIMEOUT_MS = 900_000 as const;
export const REMOTE_CONTROL_GRACE_TIMEOUT_MS = 30_000 as const;
export const REMOTE_CONTROL_WATCH_INTERVAL_MS = 250 as const;
export const TERMINAL_CONTROL_PORT_TIMEOUT_MS = 5_000 as const;
/** BRIEF §7.3: a forwarded acquire below this remaining time is refused. */
export const MIN_LEASE_MS = 5_000 as const;
/** BRIEF §7.4: the continuity tick that detects a suspend or a clock step. */
export const CLOCK_CONTINUITY_TICK_MS = 1_000 as const;
export const TERMINAL_SIZE_MIN = 1 as const;
export const TERMINAL_SIZE_MAX = 65_535 as const;

export type TerminalChannelCloseReason =
  | "peer-close"
  | "excluded"
  | "error"
  | "exit"
  | "dispose"
  | "link";

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * REVUE PR #691 P1-2: the revision a gate call must present.
 *
 * A frame that names its own revision is a peer that has learned one; the
 * channel's copy is the revision it was OPENED under. Both matter: the frame
 * catches a peer replaying an old buffer, the channel catches the common case
 * where the peer sends nothing and only the opt-in moved. When the frame names
 * none, the channel's revision is authoritative -- never `undefined`, or a
 * superseded channel would slip through the comparison for lack of an input.
 */
function frameRevision(fromFrame?: string, fromChannel?: string): string | undefined {
  return fromFrame ?? fromChannel;
}
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * H9: resolve with the work's value, or with `null` once `ms` has passed.
 *
 * Use an unref'd timer so a silent native port cannot hold the process open.
 * On exit the injected clock may already have stopped.
 */
function settlesWithin<T>(work: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms));
    (timer as { unref?: () => void }).unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      }
    );
  });
}

export interface TerminalControlLease {
  readonly role: "controller";
  readonly id: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly controllerId: string;
  readonly epoch: number;
}

export type TerminalControlAcquireResult =
  | { readonly granted: true; readonly lease: TerminalControlLease }
  | {
      readonly granted: false;
      readonly reason: "recent-human" | "held-by-automation" | "held-by-remote" | "already-held";
      readonly controllerEpoch: number;
    };

type ChatLeaseRequest = {
  readonly sid: string;
  readonly epoch: number;
  readonly grantExpiresAtMs: number;
} & ({ operation: "sx.input"; decision?: never; fileTool?: Cli } |
  { operation: "sx.permission"; decision: "allow-once" | "deny"; fileTool?: never });

export interface TerminalControlPort {
  snapshot?(id: string): Promise<NativeObserverScreen>;
  writeIfSeq?(lease: TerminalControlLease, expectedSeq: number, data: string): Promise<ClaudeWrite>;
  chatControl?(lease: TerminalControlLease, action: unknown): Promise<unknown>;
  validateRemoteOperation?(lease: TerminalControlLease, operation: ChatLeaseRequest["operation"],
    decision?: ChatLeaseRequest["decision"]): Promise<boolean>;
  acquire(id: string, controllerId: string, activityWindowMs: number): Promise<TerminalControlAcquireResult>;
  write(lease: TerminalControlLease, data: string): Promise<void>;
  resize(lease: TerminalControlLease, cols: number, rows: number): Promise<void>;
  release(lease: TerminalControlLease): Promise<unknown>;
  state(id: string): Promise<NativeObserverSessionState>;
  stopIfIncarnation(id: string, generation: string, incarnation: string): Promise<NativeObserverSessionState>;
  close(): void;
}

export type TerminalControlPortFactory = (
  socketPath: string,
  options?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
) => Promise<TerminalControlPort>;

export interface TerminalInputClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * H9: what a bounded `releaseAllAsync` achieved. `timedOut` means the budget
 * expired before every host answered; the leases are closed locally either way,
 * because a drain that waits for a silent host is a drain that does not end.
 */
export interface TerminalLeaseReleaseReport {
  readonly released: number;
  readonly timedOut: boolean;
}

export interface TerminalInputAuditEvent {
  readonly kind: string;
  readonly ch: number;
  readonly sid: string;
  readonly reason?: string;
  readonly result?: string;
  readonly count?: number;
  readonly at: number;
}

export interface TerminalInputOptions {
  readonly root: string;
  readonly scope: string;
  readonly clock?: TerminalInputClock;
  readonly connectControlPort?: TerminalControlPortFactory | null;
  readonly isKilled?: () => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly withLiveChatAllowed?: (sid: string, revision: string, enqueue: () => void, tool?: Cli | null) => ShareAllowedResult;
  readonly fileStore?: SessionFileStore;
  readonly withShareAllowed: (
    sid: string,
    enqueue: () => void,
    frame?: { readonly shareRevision?: string }
  ) => ShareAllowedResult;
  /**
   * BRIEF r4 §8: the native host's own authorization, asked at the EFFECT
   * boundary -- in the same synchronous turn as the PTY dispatch, not at the
   * remote-agent queue insertion. Absent means "no runner authority check
   * wired", which DENIES: the interface fails closed until lane B supplies the
   * real check.
   */
  readonly runnerAuthority?: RunnerAuthorityCheck;
  readonly onAudit?: (event: TerminalInputAuditEvent) => void;
  /** Asked before a person's bytes, ahead of the share, time and authority checks. It can take two seconds. */
  readonly typingGuard?: TypingGuard;
  /**
   * RA-3b (BRIEF §7.2–§7.4): the per-lease deadline. When present, an
   * `acquire` must carry `leaseExpiresAtMs` and every PTY mutation is
   * refused once the conservative server-time estimate reaches it.
   */
  readonly deadlineClock?: LeaseDeadlineClock;
  /**
   * H7 (ruling Q6): asked once, in the same turn as the leases are released, when
   * the continuity check fails. The recovery — fence the durable authority, close
   * the old link, hold off, re-handshake — belongs to the link and not to the
   * terminal input, so this is a notification and not an action.
   */
  readonly onClockDiscontinuity?: (
    info: { readonly reason: "clock-jump" | "clock-uncertain" }
  ) => void;
  /**
   * H6 (ruling Q4): where the LIVE deadline clock is read. `ready` publishes the
   * authority record and the qualified anchor the clock is built from, and a
   * fenced link removes the record, so a caller must ASK for the clock rather
   * than hand over the one it had at construction — which, before `ready`, is
   * `undefined` for the life of the process. The reader wins over
   * `deadlineClock`; `undefined` means no deadline is judged.
   */
  readonly readDeadlineClock?: () => LeaseDeadlineClock | undefined;
}

export interface TerminalInputChannelAttachment {
  /** Last completed screen or gap replay, null while it is being replaced. */
  readonly outputBoundary?: () => number | null;
  readonly ch: number;
  readonly sid: string;
  readonly cliHost?: Cli | null;
  readonly nativeId: string;
  readonly socketPath: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly ctx: TrunkChannelContext;
  /** P1-2: the revision named by the `term.open` that created this channel. */
  readonly shareRevision?: string;
}

export interface TerminalInputModule {
  changeBusy(sid: string): boolean;
  changeNow(): number | null;
  beginChange(ch: number, request: ClaudeOrder, binding: string, current: () => boolean,
    run: (port: GuardedClaudePort, valid: (cleanup: boolean) => ClaudeRefusal | "control-lost" | "lost-link" | null) => Promise<ClaudeFinal>,
  ): Promise<ClaudeFinal | null>;
  /** Callback only checks admission. For effects pass input ID/text or alias/argsDigest. Rejection means uncertain. */
  withChatLease(ch: number, request: ChatLeaseRequest,
    enqueue: ((lease: TerminalControlLease, remainingMs: number) => void) | { id: string; value: string }): Promise<boolean>;
  attachChannel(attachment: TerminalInputChannelAttachment): void;
  onRecord(ch: number, record: TrunkTerminalRecord): void;
  onChannelClose(ch: number, reason: TerminalChannelCloseReason): void;
  onSuspendedExit?(sid: string, generation: string, incarnation: string): void;
  onLinkLost(info: { readonly linkGeneration: number; readonly reason: string; readonly at: number }): void;
  onLinkTerminated(info: {
    readonly cause: Parameters<NonNullable<TrunkTerminalConsumer["onLinkTerminated"]>>[0]["cause"];
    readonly at: number;
  }): void;
  releaseAll(cause?: string): void;
  /**
   * H9 (ruling Q7 step 2): release every lease and WAIT for the host to confirm,
   * while the channels are still open so the final `term.ctl.state` is written
   * on a live trunk. Bounded: a host that never answers is reported, not
   * waited on.
   */
  releaseAllAsync(budgetMs: number): Promise<TerminalLeaseReleaseReport>;
  /** RA-3b §7.4: release every lease if the clocks jumped. */
  checkClockContinuity(): void;
  /** H6: how many leases this module still holds, for the drain and for tests. */
  heldLeaseCount(): number;
  /**
   * H7: where the link registers its recovery. The consumer is built before the
   * trunk client exists, so the callback is installed rather than passed.
   */
  setClockDiscontinuityListener(
    listener: ((info: { readonly reason: "clock-jump" | "clock-uncertain" }) => void) | null
  ): void;
  getLog(sid: string, generation: string, incarnation: string): TerminalInputLog | undefined;
  dispose(): void;
}

interface AttachedChannelState {
  readonly outputBoundary?: () => number | null;
  readonly allocation: symbol;
  readonly ch: number;
  readonly sid: string;
  readonly cliHost?: Cli | null;
  readonly nativeId: string;
  readonly socketPath: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly ctx: TrunkChannelContext;
  readonly replyFilter: TerminalReplyFilter;
  /**
   * REVUE PR #691 P1-2: the share revision this channel was opened under. Kept
   * with the channel so every effect asks the gate with it and an `off`/`on`
   * mints a revision that no longer matches.
   */
  readonly shareRevision?: string;
  closed: boolean;
}

interface ActiveLeaseState {
  readonly lease: TerminalControlLease;
  readonly port: TerminalControlPort;
  readonly log: TerminalInputLog;
  readonly sid: string;
  readonly generation: string;
  readonly incarnation: string;
  /** P1-2: the revision the channel opened under, carried into every lease check. */
  readonly shareRevision?: string;
  allocation: symbol;
  boundCh: number | null;
  queue: Promise<void>;
  ordinaryEffects?: number;
  change?: { stopAt?: number; done?: Promise<unknown>; cleanup: boolean };
  orders?: Map<string, { digest: string; receipt?: ClaudeFinal }>;
  attachment?: AttachedMessage;
  attachmentRefused?: boolean;
  releasing?: Promise<boolean>;
  closing: boolean;
  incarnationEnded: boolean;
  writeInFlight: boolean;
  watchInFlight: boolean;
  idleTimer: unknown;
  graceTimer: unknown;
  watchTimer: unknown;
  /** RA-3b: the deadline forwarded by the broker, in server milliseconds. */
  leaseExpiresAtMs: number | null;
  /** RA-3b: the local timer that releases the lease at that deadline. */
  deadlineTimer: unknown;
}

/**
 * Default control port over the injected runtime loader's
 * `NativeTerminalClient` (P13/F2): the peer loads in host scope,
 * never by name from here.
 */
export async function defaultConnectNativeControlPort(
  socketPath: string,
  options?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
): Promise<TerminalControlPort> {
  const runtime = (await loadH2aRuntime()) as {
    NativeTerminalClient?: {
      connect(
        socketPath: string,
        opts?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
      ): Promise<{
        acquireRemoteControllerIfNoRecentHuman(
          id: string,
          controllerId: string,
          activityWindowMs: number
        ): Promise<TerminalControlAcquireResult>;
        chatControl?: TerminalControlPort["chatControl"];
        snapshot?: TerminalControlPort["snapshot"];
        writeIfSeq?: TerminalControlPort["writeIfSeq"];
        validateRemoteOperation?: TerminalControlPort["validateRemoteOperation"];
        write(lease: TerminalControlLease, data: string): Promise<void>;
        resize(lease: TerminalControlLease, cols: number, rows: number): Promise<void>;
        releaseController(lease: TerminalControlLease): Promise<unknown>;
        state(id: string): Promise<NativeObserverSessionState>;
        stopIfIncarnation(
          id: string,
          generation: string,
          incarnation: string
        ): Promise<NativeObserverSessionState>;
        close(): void;
      }>;
    };
  };
  if (!runtime.NativeTerminalClient) {
    throw new Error("runtime NativeTerminalClient is unavailable");
  }
  const connectTimeoutMs = options?.connectTimeoutMs ?? TERMINAL_CONTROL_PORT_TIMEOUT_MS;
  const requestTimeoutMs = options?.requestTimeoutMs ?? TERMINAL_CONTROL_PORT_TIMEOUT_MS;
  const client = await runtime.NativeTerminalClient.connect(socketPath, {
    connectTimeoutMs,
    requestTimeoutMs
  });
  return {
    acquire: (id, controllerId, activityWindowMs) =>
      client.acquireRemoteControllerIfNoRecentHuman(id, controllerId, activityWindowMs),
    chatControl: client.chatControl?.bind(client),
    snapshot: client.snapshot?.bind(client),
    writeIfSeq: client.writeIfSeq?.bind(client),
    validateRemoteOperation: client.validateRemoteOperation?.bind(client),
    write: (lease, data) => client.write(lease, data),
    resize: (lease, cols, rows) => client.resize(lease, cols, rows),
    release: (lease) => client.releaseController(lease),
    state: (id) => client.state(id),
    stopIfIncarnation: (id, generation, incarnation) =>
      client.stopIfIncarnation(id, generation, incarnation),
    close: () => client.close()
  };
}

const DEFAULT_CLOCK: TerminalInputClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  }
};

function getHostErrorCode(err: unknown): string | null {
  if (err instanceof Error && err.name === "NativeTerminalRemoteError") {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return null;
}

function decodeStrictInputPayload(dataB64: string): string | null {
  if (typeof dataB64 !== "string" || dataB64.length === 0) return null;
  if (!STRICT_BASE64_RE.test(dataB64)) return null;
  const bytes = Buffer.from(dataB64, "base64");
  if (bytes.byteLength < 1 || bytes.byteLength > TERMINAL_INPUT_MAX_BYTES) return null;
  try {
    return utf8Decoder.decode(bytes);
  } catch {
    return null;
  }
}

export function createTerminalInput(options: TerminalInputOptions): TerminalInputModule {
  const root = options.root;
  const scope = options.scope;
  const clock = options.clock ?? DEFAULT_CLOCK;
  const connectControlPort =
    options.connectControlPort === null
      ? undefined
      : (options.connectControlPort ?? defaultConnectNativeControlPort);
  const env = options.env ?? process.env;
  const isKilled =
    options.isKilled ??
    (() => isRemoteControlKilledByEnv(env) || readRemoteControlKillFlag(root).kill);
  const withShareAllowed = options.withShareAllowed;
  // No wired check refuses: an unqualified runner authority never authorizes.
  const runnerAuthority = options.runnerAuthority ?? denyAllRunnerAuthority;
  const onAudit = options.onAudit;

  const channels = new Map<number, AttachedChannelState>();
  const logsByIncarnation = new Map<string, TerminalInputLog>();
  const leasesBySid = new Map<string, ActiveLeaseState>();
  const acquireInFlight = new Set<string>();
  const stopsInFlight = new Map<string, number>();
  let disposed = false;

  /**
   * H6: the clock to judge with RIGHT NOW. The reader answers the binding the
   * live link published and `undefined` while the link is fenced, so no effect
   * is ever judged on the clock of a link that is gone.
   */
  let clockDiscontinuityListener = options.onClockDiscontinuity ?? null;

  function liveDeadlineClock(): LeaseDeadlineClock | undefined {
    return options.readDeadlineClock?.() ?? options.deadlineClock;
  }

  function heldLeaseCount(): number {
    let held = 0;
    for (const lease of leasesBySid.values()) {
      if (!lease.closing && !lease.incarnationEnded) held += 1;
    }
    return held;
  }

  function incKey(sid: string, generation: string, incarnation: string): string {
    return `${sid}\0${generation}\0${incarnation}`;
  }

  function getOrOpenLog(sid: string, generation: string, incarnation: string): TerminalInputLog {
    const key = incKey(sid, generation, incarnation);
    let log = logsByIncarnation.get(key);
    if (!log) {
      log = openTerminalInputLog(root, scope, sid, generation, incarnation);
      logsByIncarnation.set(key, log);
    }
    return log;
  }

  function audit(
    kind: string,
    ch: number,
    sid: string,
    extra: { readonly reason?: string; readonly result?: string; readonly count?: number } = {}
  ): void {
    onAudit?.({
      kind,
      ch,
      sid,
      ...(extra.reason !== undefined ? { reason: extra.reason } : {}),
      ...(extra.result !== undefined ? { result: extra.result } : {}),
      ...(extra.count !== undefined ? { count: extra.count } : {}),
      at: clock.now()
    });
  }

  function matchesChannelIncarnation(
    chState: AttachedChannelState,
    rec: { readonly sid: string; readonly generation: string; readonly incarnation: string }
  ): boolean {
    return (
      rec.sid === chState.sid &&
      rec.generation === chState.generation &&
      rec.incarnation === chState.incarnation
    );
  }

  function sendTermInAck(
    chState: AttachedChannelState,
    inSeq: number,
    result: "applied" | "refused" | "uncertain",
    reason?: string
  ): void {
    if (chState.closed || disposed) return;
    chState.ctx.sendControl({
      t: "term.in.ack",
      inSeq,
      result,
      ...(reason !== undefined ? { reason } : {})
    });
  }

  /**
   * RA-3b: drop the continuity tick from the event-loop refcount when the
   * injected clock returns a real Node timer. A test clock that returns an
   * opaque handle simply has nothing to unref.
   */
  function unrefTimer(handle: unknown): void {
    if (handle !== null && typeof handle === "object" && "unref" in handle) {
      const candidate = handle as { unref?: () => void };
      if (typeof candidate.unref === "function") candidate.unref();
    }
  }

  function channelIdentity({ sid, generation, incarnation }: AttachedChannelState) {
    return { sid, generation, incarnation };
  }

  function sendControlState(channel: AttachedChannelState, state: ControlState, epoch?: number): void {
    if (channel.closed || channels.get(channel.ch) !== channel) return;
    channel.ctx.sendControl({
      t: "term.ctl.state",
      ...channelIdentity(channel),
      state,
      ...(epoch !== undefined ? { epoch } : {})
    });
  }

  function sendErr(chState: AttachedChannelState, code: string, retryable = false): void {
    if (chState.closed || disposed || channels.get(chState.ch) !== chState) return;
    chState.ctx.sendControl({
      t: "err",
      ...channelIdentity(chState),
      code,
      retryable: retryable || code === "catalogue-stale"
    });
  }

  /**
   * RA-3b: is this lease past its deadline? The clock answers `expired` on
   * uncertainty too, so this is the fail-closed half of the guard.
   */
  function leaseExpired(lease: ActiveLeaseState): boolean {
    if (lease.leaseExpiresAtMs === null) return false;
    const deadlineClock = liveDeadlineClock();
    if (deadlineClock === undefined) return false;
    return deadlineClock.expired(lease.leaseExpiresAtMs);
  }

  /**
   * BRIEF §7.5/§7.10: the authority bounds — the broker generation's deadline
   * and the absolute hard expiry — are checked with the qualified clock, in
   * the same synchronous turn as the effect. The earliest bound wins, and a
   * clock the workstation cannot vouch for counts as expired.
   */
  function authorityExpired(): boolean {
    const deadlineClock = liveDeadlineClock();
    if (deadlineClock === undefined) return false;
    return deadlineClock.earliestExpired() !== null;
  }

  /**
   * `lease-deadline-missing` when the broker forwarded no deadline (the
   * workstation must never invent one) and `lease-too-short` when less than
   * `MIN_LEASE_MS` would remain. The deadline is in SERVER time, so the
   * remaining budget is measured with the conservative mapping.
   */
  function validateLeaseDeadline(leaseExpiresAtMs: number | undefined): string | null {
    const deadlineClock = liveDeadlineClock();
    if (deadlineClock === undefined) return null;
    if (leaseExpiresAtMs === undefined || !Number.isFinite(leaseExpiresAtMs)) {
      return "lease-deadline-missing";
    }
    if (!deadlineClock.certain()) return "lease-deadline-missing";
    if (deadlineClock.estServerNow() + MIN_LEASE_MS > leaseExpiresAtMs) return "lease-too-short";
    return null;
  }

  /**
   * Release the lease locally and stop the epoch. This never waits for the
   * broker: the deadline is enforced on the workstation (BRIEF §7.3).
   */
  function closeLeaseAtDeadline(lease: ActiveLeaseState, reason: "lease-expired" | "clock-jump"): void {
    if (lease.closing || lease.incarnationEnded) return;
    if (lease.deadlineTimer !== null) {
      clock.clearTimeout(lease.deadlineTimer);
      lease.deadlineTimer = null;
    }
    try {
      void lease.port.release(lease.lease).catch(() => {});
    } catch {
      // The host releases the lease when the port closes anyway.
    }
    closeEpoch(lease, reason);
    audit(reason === "clock-jump" ? "control-clock-jump" : "control-deadline", lease.boundCh ?? 0, lease.sid, {
      reason
    });
  }

  function armDeadlineTimer(lease: ActiveLeaseState): void {
    if (lease.deadlineTimer !== null) {
      clock.clearTimeout(lease.deadlineTimer);
      lease.deadlineTimer = null;
    }
    if (lease.leaseExpiresAtMs === null) return;
    const deadlineClock = liveDeadlineClock();
    if (deadlineClock === undefined) return;
    const remaining = lease.leaseExpiresAtMs - deadlineClock.estServerNow();
    if (!(remaining > 0)) {
      closeLeaseAtDeadline(lease, "lease-expired");
      return;
    }
    lease.deadlineTimer = clock.setTimeout(() => {
      lease.deadlineTimer = null;
      if (lease.closing || lease.incarnationEnded || disposed) return;
      closeLeaseAtDeadline(lease, "lease-expired");
    }, remaining);
  }

  /**
   * BRIEF §7.4: a divergence above the threshold is a suspend or a clock
   * step. Every remote lease is released at once and the caller re-handshakes,
   * because no deadline computed across the discontinuity is trustworthy.
   *
   * H6 (ruling Q4): the clock is re-read every tick, and a binding that CHANGED
   * — a fresh `ready` published a fresh authority — is not a discontinuity of
   * the machine: the new clock starts its own baseline. What it does change is
   * what the leases still held may do. They are re-judged against the new clock
   * before the next tick, so a lease whose deadline the new clock already shows
   * as spent is closed rather than revived across the gap the rebind happened
   * in, which is exactly the grace the ruling refuses to extend.
   */
  function checkClockContinuity(): void {
    if (disposed) return;
    const deadlineClock = liveDeadlineClock();
    if (deadlineClock === undefined) {
      lastDeadlineClock = undefined;
      return;
    }
    const rebound = deadlineClock !== lastDeadlineClock;
    lastDeadlineClock = deadlineClock;
    // The returning clock may still have a baseline from before a split renewal.
    const continuity = deadlineClock.observeContinuity();
    if (continuity.ok) {
      if (rebound) rejudgeHeldLeases(deadlineClock);
      return;
    }
    deadlineClock.invalidate(continuity.reason ?? "clock-uncertain");
    for (const lease of [...leasesBySid.values()]) {
      if (lease.closing || lease.incarnationEnded) continue;
      closeLeaseAtDeadline(lease, "clock-jump");
    }
    audit("control-clock-continuity", 0, "", { reason: continuity.reason });
    // H7: the leases are gone and the clock is invalid; the link has to be
    // re-established before anything can be authorized again.
    clockDiscontinuityListener?.({ reason: continuity.reason ?? "clock-uncertain" });
  }

  /** H6: judge every lease still held against the clock that now judges. */
  function rejudgeHeldLeases(deadlineClock: LeaseDeadlineClock): void {
    for (const lease of [...leasesBySid.values()]) {
      if (lease.closing || lease.incarnationEnded) continue;
      if (leaseExpired(lease)) {
        closeLeaseAtDeadline(lease, "lease-expired");
        continue;
      }
      armDeadlineTimer(lease);
    }
  }

  // RA-3b (BRIEF §7.4): the 1 s tick that detects a suspend or clock step.
  // Only a module that was given a way to read a deadline clock runs it, and
  // `unref` keeps a short-lived process from being held open by it. H6: the
  // tick runs whenever a clock COULD exist, because the binding is created by a
  // `ready` that arrives after this module is built.
  let continuityTimer: unknown = null;
  let lastDeadlineClock: LeaseDeadlineClock | undefined;
  scheduleContinuityTick();

  function hasDeadlineClockSource(): boolean {
    return options.readDeadlineClock !== undefined || options.deadlineClock !== undefined;
  }

  function scheduleContinuityTick(): void {
    if (disposed || !hasDeadlineClockSource()) return;
    continuityTimer = clock.setTimeout(() => {
      continuityTimer = null;
      if (disposed) return;
      checkClockContinuity();
      scheduleContinuityTick();
    }, CLOCK_CONTINUITY_TICK_MS);
    unrefTimer(continuityTimer);
  }

  function clearContinuityTick(): void {
    if (continuityTimer === null) return;
    clock.clearTimeout(continuityTimer);
    continuityTimer = null;
  }

  function checkLocalControlGuard(sid: string, shareRevision?: string): string | null {
    if (isKilled()) return "killed";
    const shareRes = withShareAllowed(
      sid,
      () => {},
      shareRevision !== undefined ? { shareRevision } : {}
    );
    if (!shareRes.allowed) {
      return shareRes.reason === "excluded" ? "excluded" : shareRes.reason;
    }
    return null;
  }

  function clearLeaseTimers(lease: ActiveLeaseState): void {
    if (lease.idleTimer !== null) {
      clock.clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }
    if (lease.graceTimer !== null) {
      clock.clearTimeout(lease.graceTimer);
      lease.graceTimer = null;
    }
    if (lease.watchTimer !== null) {
      clock.clearTimeout(lease.watchTimer);
      lease.watchTimer = null;
    }
    if (lease.deadlineTimer !== null) {
      clock.clearTimeout(lease.deadlineTimer);
      lease.deadlineTimer = null;
    }
  }

  function clearGraceTimer(lease: ActiveLeaseState): void {
    if (lease.graceTimer !== null) {
      clock.clearTimeout(lease.graceTimer);
      lease.graceTimer = null;
    }
  }

  function resetIdleTimer(lease: ActiveLeaseState): void {
    if (lease.idleTimer !== null) {
      clock.clearTimeout(lease.idleTimer);
      lease.idleTimer = null;
    }
    if (lease.closing || lease.incarnationEnded || disposed) return;
    lease.idleTimer = clock.setTimeout(() => {
      lease.idleTimer = null;
      if (lease.closing || lease.incarnationEnded || disposed) return;
      void releaseLease(lease, "idle-released");
    }, REMOTE_CONTROL_IDLE_TIMEOUT_MS);
  }

  function armGraceTimer(lease: ActiveLeaseState): void {
    if (lease.graceTimer !== null || lease.closing || lease.incarnationEnded || disposed) return;
    lease.graceTimer = clock.setTimeout(() => {
      lease.graceTimer = null;
      if (lease.closing || lease.incarnationEnded || lease.boundCh !== null || disposed) return;
      closeEpoch(lease, "lost-link");
    }, REMOTE_CONTROL_GRACE_TIMEOUT_MS);
  }

  function deleteIncarnationLogFiles(sid: string, generation: string, incarnation: string): void {
    const key = incKey(sid, generation, incarnation);
    const existingLog = logsByIncarnation.get(key);
    if (existingLog) {
      existingLog.drop();
      logsByIncarnation.delete(key);
      return;
    }
    const path = inputLogFilePath(root, scope, sid, generation, incarnation);
    if (existsSync(path)) {
      openTerminalInputLog(root, scope, sid, generation, incarnation).drop();
    }
  }

  function endIncarnation(sid: string, generation: string, incarnation: string): void {
    const lease = leasesBySid.get(sid);
    if (
      lease &&
      lease.generation === generation &&
      lease.incarnation === incarnation &&
      !lease.incarnationEnded
    ) {
      lease.incarnationEnded = true;
      lease.closing = true;
      clearLeaseTimers(lease);
      try {
        lease.port.close();
      } catch {
        // ignore
      }
      if (leasesBySid.get(sid) === lease) {
        leasesBySid.delete(sid);
      }
      lease.boundCh = null;
    }
    deleteIncarnationLogFiles(sid, generation, incarnation);
  }

  function scheduleWatch(lease: ActiveLeaseState): void {
    if (lease.watchTimer !== null || lease.closing || lease.incarnationEnded || disposed) return;
    lease.watchTimer = clock.setTimeout(() => {
      lease.watchTimer = null;
      void runWatchTick(lease);
    }, REMOTE_CONTROL_WATCH_INTERVAL_MS);
  }

  async function runWatchTick(lease: ActiveLeaseState): Promise<void> {
    if (lease.closing || lease.incarnationEnded || disposed || lease.watchInFlight) return;
    if (isKilled()) {
      releaseAll("killed");
      return;
    }
    const shareRes = withShareAllowed(
      lease.sid,
      () => {},
      lease.shareRevision !== undefined ? { shareRevision: lease.shareRevision } : {}
    );
    // A suspended lease may wait for a new list, never act on the old one.
    if (!shareRes.allowed && !(lease.boundCh === null && shareRes.reason === "catalogue-stale" && shareRes.awaitingList)) {
      void releaseLease(lease);
      return;
    }
    lease.watchInFlight = true;
    let st: NativeObserverSessionState;
    try {
      st = await lease.port.state(lease.lease.id);
    } catch (err) {
      lease.watchInFlight = false;
      if (lease.closing || lease.incarnationEnded || disposed) return;
      if (getHostErrorCode(err) === "operation-failed") {
        // Cas 1: unknown session -> incarnation ended.
        endIncarnation(lease.sid, lease.generation, lease.incarnation);
        return;
      }
      // Cas 3: no response (timeout, broken socket, or non-v1 code).
      if (lease.writeInFlight) {
        scheduleWatch(lease);
        return;
      }
      closeEpoch(lease, "lost-link");
      return;
    }
    lease.watchInFlight = false;
    if (lease.closing || lease.incarnationEnded || disposed) return;

    // Cas 1: Incarnation ended (checked BEFORE Cas 2 per host invalidation order).
    if (
      st.status === "exited" ||
      st.generation !== lease.generation ||
      st.incarnation !== lease.incarnation
    ) {
      endIncarnation(lease.sid, lease.generation, lease.incarnation);
      return;
    }

    // Cas 2: Lease lost.
    if (st.controllerEpoch !== lease.lease.epoch || st.holderKind !== "remote") {
      closeEpoch(lease, observedLoss(lease.lease, st));
      return;
    }

    // Cas 4: Lease intact.
    scheduleWatch(lease);
  }

  // The host invalidates the matching controller and advances its epoch
  // before replying. A local socket destroy has no such acknowledgement.
  function releaseConfirmed(lease: TerminalControlLease, reply: unknown): boolean {
    if (!reply || typeof reply !== "object") return false;
    const state = reply as Partial<NativeObserverSessionState>;
    return state.id === lease.id && state.generation === lease.generation && state.incarnation === lease.incarnation &&
      typeof state.controllerEpoch === "number" && Number.isSafeInteger(state.controllerEpoch) && state.controllerEpoch > lease.epoch;
  }

  function observedLoss(lease: TerminalControlLease, state: NativeObserverSessionState): EpochEndReason {
    if (state.id !== lease.id || state.generation !== lease.generation || state.incarnation !== lease.incarnation) return "lost-link";
    if (state.holderKind === "human" || state.holderKind === "automation") return "taken-back";
    return state.holderKind === "none" || releaseConfirmed(lease, state) ? "released" : "lost-link";
  }

  function releaseLease(
    lease: ActiveLeaseState, reason: "released" | "idle-released" = "released", after?: Promise<void>
  ): Promise<boolean> {
    if (lease.releasing) return lease.releasing;
    if (lease.closing || lease.incarnationEnded) return Promise.resolve(false);
    // Stop accepting work now. Waiting for in-flight input and confirming
    // release share one budget, including when the native port never answers.
    const change = lease.change;
    if (change) change.stopAt = performance.now() + 2000;
    lease.closing = true;
    clearLeaseTimers(lease);
    const deadline = performance.now() + TERMINAL_CONTROL_PORT_TIMEOUT_MS;
    const request = async () => {
      if (change?.done) await settlesWithin(change.done, 2000);
      if (after) await after;
      if (leasesBySid.get(lease.sid) !== lease || performance.now() >= deadline) return false;
      return releaseConfirmed(lease.lease, await lease.port.release(lease.lease));
    };
    lease.releasing = settlesWithin(request(), TERMINAL_CONTROL_PORT_TIMEOUT_MS).then(answer => {
      if (leasesBySid.get(lease.sid) !== lease) return false;
      const confirmed = answer === true && performance.now() < deadline;
      closeEpoch(lease, confirmed ? reason : "lost-link");
      return confirmed;
    });
    lease.queue = lease.releasing.then(() => {});
    return lease.releasing;
  }

  function closeEpoch(lease: ActiveLeaseState, reason: EpochEndReason): void {
    if (lease.incarnationEnded || leasesBySid.get(lease.sid) !== lease) return;
    lease.closing = true;
    const boundCh = lease.boundCh;

    // 1. Synced end line with motif and maxInSeq.
    lease.log.endEpoch(lease.lease.epoch, reason);

    // 2. Stop timers and surveillance.
    clearLeaseTimers(lease);

    // 3. Close and unbind before sending any final state.
    try {
      lease.port.close();
    } catch {
      // ignore
    }

    leasesBySid.delete(lease.sid);
    lease.boundCh = null;
    const channel = boundCh === null ? undefined : channels.get(boundCh);
    if (channel?.allocation === lease.allocation) sendControlState(channel, reason, lease.lease.epoch);
    audit("control-closed", boundCh ?? 0, lease.sid, { reason });
  }

  async function classifyAcquireFailure(
    chState: AttachedChannelState,
    port: TerminalControlPort,
    err: unknown
  ): Promise<{ readonly code: string; readonly retryable: boolean }> {
    const code = getHostErrorCode(err);
    if (code === "invalid-request") {
      return { code: "host-upgrade-required", retryable: false };
    }
    if (code === "operation-failed") {
      try {
        const st = await port.state(chState.nativeId);
        if (st.status === "exited") {
          return { code: "not-operable", retryable: false };
        }
        if (st.generation !== chState.generation || st.incarnation !== chState.incarnation) {
          return { code: "stale-incarnation", retryable: false };
        }
        return { code: "host-unavailable", retryable: true };
      } catch (stateErr) {
        if (getHostErrorCode(stateErr) === "operation-failed") {
          return { code: "not-operable", retryable: false };
        }
        return { code: "host-unavailable", retryable: true };
      }
    }
    return { code: "host-unavailable", retryable: true };
  }

  async function handleCtlAcquire(chState: AttachedChannelState, rec: TermCtl): Promise<void> {
    if (!matchesChannelIncarnation(chState, rec)) {
      sendErr(chState, "stale-incarnation", false);
      return;
    }
    // A close and the next acquire can arrive in the same poll. Wait only
    // for this session and run all authorization checks after the wait.
    if (leasesBySid.get(chState.sid)?.change) return sendControlState(chState, "refused-held");
    const pending = leasesBySid.get(chState.sid)?.releasing;
    if (pending) {
      const released = await pending;
      if (disposed || chState.closed || channels.get(chState.ch) !== chState) return;
      if (!released) return sendControlState(chState, "refused-held");
    }
    if (!connectControlPort) {
      sendErr(chState, "control-unavailable", false);
      return;
    }
    if (isKilled()) {
      sendErr(chState, "killed", false);
      return;
    }
    const shareRes = withShareAllowed(
      chState.sid,
      () => {},
      chState.shareRevision !== undefined ? { shareRevision: chState.shareRevision } : {}
    );
    if (!shareRes.allowed) {
      sendErr(chState, shareRes.reason === "excluded" ? "excluded" : shareRes.reason, false);
      return;
    }

    // REVUE PR #691 P1-1: `acquire` is on the §8 list, and it is the operation
    // that TAKES the shell. Refusing it only at `term.in` lets a controller hold
    // a lease it can never use: the peers are blocked out of the session and the
    // broker believes it is driven. The refusal therefore comes before
    // `connectControlPort`, so the native host is never contacted for a lease
    // nobody is allowed to hold.
    const acquireAuth = askRunnerAuthority(runnerAuthority, {
      sid: chState.sid,
      generation: chState.generation,
      incarnation: chState.incarnation,
      operation: "acquire",
      ...(rec.leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs: rec.leaseExpiresAtMs } : {}),
      ...(frameRevision(rec.shareRevision, chState.shareRevision) !== undefined
        ? { shareRevision: frameRevision(rec.shareRevision, chState.shareRevision) }
        : {})
    });
    if (!acquireAuth.allowed) {
      sendErr(chState, acquireAuth.reason, false);
      audit("control-refused", chState.ch, chState.sid, { reason: acquireAuth.reason });
      return;
    }

    // RA-3b (BRIEF §7.3): the deadline is required and must leave room for
    // at least one input round-trip. Both refusals happen before the native
    // host is contacted, so a refused acquire takes no lease at all.
    const deadlineRefusal = validateLeaseDeadline(rec.leaseExpiresAtMs);
    if (deadlineRefusal !== null) {
      sendErr(chState, deadlineRefusal, false);
      audit("control-refused", chState.ch, chState.sid, { reason: deadlineRefusal });
      return;
    }

    const existing = leasesBySid.get(chState.sid);
    if (existing && !existing.closing) {
      if (
        existing.boundCh === chState.ch &&
        existing.generation === chState.generation &&
        existing.incarnation === chState.incarnation
      ) {
        sendControlState(chState, "granted", existing.lease.epoch);
        return;
      }
      sendControlState(chState, "refused-held");
      return;
    }

    if (acquireInFlight.has(chState.sid)) {
      sendControlState(chState, "refused-held");
      return;
    }

    acquireInFlight.add(chState.sid);
    let port: TerminalControlPort | null = null;
    try {
      port = await connectControlPort(chState.socketPath);
      if (chState.closed || disposed) {
        port.close();
        return;
      }
      const postConnectGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
      if (postConnectGuard !== null) {
        port.close();
        sendErr(chState, postConnectGuard, false);
        return;
      }
      const controllerId = `h2a-remote:${randomUUID()}`;
      const res = await port.acquire(chState.nativeId, controllerId, REMOTE_CONTROL_ACTIVITY_WINDOW_MS);
      if (res.granted) {
        if (
          res.lease.id !== chState.nativeId ||
          res.lease.generation !== chState.generation ||
          res.lease.incarnation !== chState.incarnation
        ) {
          try {
            await port.release(res.lease);
          } catch {
            // ignore
          }
          port.close();
          sendErr(chState, "stale-incarnation", false);
          return;
        }
        if (chState.closed || disposed) {
          try {
            await port.release(res.lease);
          } catch {
            // ignore
          }
          port.close();
          return;
        }
        const postAcquireGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
        if (postAcquireGuard !== null) {
          try {
            await port.release(res.lease);
          } catch {
            // ignore
          }
          port.close();
          sendErr(chState, postAcquireGuard, false);
          return;
        }
        const log = getOrOpenLog(chState.sid, chState.generation, chState.incarnation);
        log.beginEpoch(res.lease.epoch);
        const leaseState: ActiveLeaseState = {
          lease: res.lease,
          port,
          log,
          sid: chState.sid,
          generation: chState.generation,
          incarnation: chState.incarnation,
          ...(chState.shareRevision !== undefined ? { shareRevision: chState.shareRevision } : {}),
          allocation: chState.allocation,
          boundCh: chState.ch,
          queue: Promise.resolve(),
          closing: false,
          incarnationEnded: false,
          writeInFlight: false,
          watchInFlight: false,
          idleTimer: null,
          graceTimer: null,
          watchTimer: null,
          leaseExpiresAtMs: rec.leaseExpiresAtMs ?? null,
          deadlineTimer: null
        };
        leasesBySid.set(chState.sid, leaseState);
        resetIdleTimer(leaseState);
        scheduleWatch(leaseState);
        armDeadlineTimer(leaseState);
        sendControlState(chState, "granted", res.lease.epoch);
        audit("control-acquired", chState.ch, chState.sid, { result: "granted" });
        return;
      }

      port.close();
      const state = res.reason === "recent-human" ? "refused-recent-human" : "refused-held";
      sendControlState(chState, state);
      audit("control-refused", chState.ch, chState.sid, { reason: res.reason });
    } catch (err) {
      if (port) {
        const classified = await classifyAcquireFailure(chState, port, err);
        try {
          port.close();
        } catch {
          // ignore
        }
        sendErr(chState, classified.code, classified.retryable);
      } else {
        sendErr(chState, "host-unavailable", true);
      }
    } finally {
      acquireInFlight.delete(chState.sid);
    }
  }

  function handleCtlRelease(chState: AttachedChannelState, rec: TermCtl): void {
    if (!matchesChannelIncarnation(chState, rec)) {
      sendErr(chState, "stale-incarnation", false);
      return;
    }
    const existing = leasesBySid.get(chState.sid);
    if (
      !existing ||
      existing.closing ||
      existing.boundCh !== chState.ch ||
      existing.generation !== chState.generation ||
      existing.incarnation !== chState.incarnation ||
      rec.epoch !== existing.lease.epoch
    ) {
      sendErr(chState, "not-controller", false);
      return;
    }
    void releaseLease(existing, "released", existing.queue);
  }

  /** The same control still holds the terminal. Otherwise the record is answered here. */
  function stillControls(chState: AttachedChannelState, lease: ActiveLeaseState, rec: TermIn): boolean {
    // An ack carries no epoch. Never send one from a timed-out queue into
    // the next controller's input stream.
    if (lease.closing && leasesBySid.get(chState.sid) !== lease) return false;
    if (
      lease.closing ||
      leasesBySid.get(chState.sid) !== lease ||
      lease.boundCh !== chState.ch ||
      lease.lease.epoch !== rec.epoch
    ) {
      const log = getOrOpenLog(chState.sid, chState.generation, chState.incarnation);
      const liveLease = leasesBySid.get(chState.sid);
      const hasLiveEpoch =
        liveLease !== undefined && !liveLease.closing && liveLease.lease.epoch === rec.epoch;
      const reason =
        !hasLiveEpoch && rec.epoch >= 1 && rec.epoch <= log.highestOpenedEpoch()
          ? "stale-epoch"
          : "not-controller";
      sendTermInAck(chState, rec.inSeq, "refused", reason);
      return false;
    }
    return true;
  }

  async function processTermIn(
    chState: AttachedChannelState,
    lease: ActiveLeaseState,
    rec: TermIn,
    boundary: number | null | undefined
  ): Promise<void> {
    // Re-check step 1 inside serialized queue in case an earlier queued input closed the epoch.
    if (!stillControls(chState, lease, rec)) return;

    const log = lease.log;

    // 2. Advance maxAckedInSeq and prune.
    log.advanceAck(rec.epoch, rec.ackThrough);

    // 3. Classify inSeq.
    const cls = log.classify(rec.epoch, rec.inSeq);
    if (cls.kind === "pruned") {
      sendTermInAck(chState, rec.inSeq, "refused", "already-acked");
      return;
    }
    if (cls.kind === "present") {
      sendTermInAck(chState, rec.inSeq, cls.entry.result, cls.entry.reason);
      return;
    }
    if (cls.kind === "hole") {
      sendTermInAck(chState, rec.inSeq, "refused", "log-full");
      return;
    }
    if (cls.kind === "ahead") {
      sendTermInAck(chState, rec.inSeq, "refused", "out-of-order");
      return;
    }

    // 4. Unacked overflow check (512).
    if (log.activeUnackedCount() >= 512) {
      log.skip(rec.epoch, rec.inSeq);
      sendTermInAck(chState, rec.inSeq, "refused", "log-full");
      return;
    }
    if (lease.change) {
      log.recordRefusal(rec.epoch, rec.inSeq, "channel-not-ready");
      sendTermInAck(chState, rec.inSeq, "refused", "channel-not-ready");
      return;
    }

    // 5. Payload, origin, and reply filter (refusal stored).
    const decodedText = decodeStrictInputPayload(rec.dataB64);
    if (decodedText === null) {
      log.recordRefusal(rec.epoch, rec.inSeq, "invalid-input");
      sendTermInAck(chState, rec.inSeq, "refused", "invalid-input");
      return;
    }
    if (rec.origin === "terminal-reply") {
      const filterRes = chState.replyFilter.check(decodedText, clock.now());
      if (!filterRes.allowed) {
        log.recordRefusal(rec.epoch, rec.inSeq, filterRes.reason);
        sendTermInAck(chState, rec.inSeq, "refused", filterRes.reason);
        if (filterRes.reason === "reply-rate-limited") {
          audit("terminal-reply-rate-limited", chState.ch, chState.sid, {
            reason: filterRes.reason,
            count: chState.replyFilter.rateLimitedCount()
          });
        }
        return;
      }
    } else if (rec.origin !== "user") {
      log.recordRefusal(rec.epoch, rec.inSeq, "invalid-input");
      sendTermInAck(chState, rec.inSeq, "refused", "invalid-input");
      return;
    }

    let attachment: AttachedMessage | undefined;
    const isReturn = rec.origin === "user" && (decodedText === "\r" || decodedText === "\n");
    const returning = isReturn ? lease.attachment : undefined;
    if (rec.files) {
      lease.attachmentRefused = true;
      const { sid, shareRevision, generation, incarnation, cliHost } = chState;
      const prepared = shareRevision && rec.chat && options.typingGuard && options.fileStore
        ? options.fileStore.message({ sid, shareRevision, generation, incarnation, epoch: rec.epoch }, rec.files, decodedText, cliHost)
        : { reason: "file-type" as const };
      const reason = "reason" in prepared ? prepared.reason :
        lease.attachment && !lease.attachment.receipt.submitted && lease.attachment.receipt !== prepared.receipt
          ? "text-left" : undefined;
      if (reason) {
        log.recordRefusal(rec.epoch, rec.inSeq, reason);
        sendTermInAck(chState, rec.inSeq, "refused", reason);
        return;
      }
      if ("line" in prepared) attachment = prepared;
    } else if (rec.chat && (isReturn ? lease.attachmentRefused : lease.attachment !== undefined)) {
      log.recordRefusal(rec.epoch, rec.inSeq, "text-left");
      sendTermInAck(chState, rec.inSeq, "refused", "text-left");
      return;
    }
    const duplicate = attachment?.alreadyWritten || (rec.chat && returning?.receipt.submitted);
    const typedText = attachment?.line ?? decodedText;
    const typing = !duplicate && rec.origin === "user" && options.typingGuard
      ? await options.typingGuard(chState, typedText, rec.chat === true).catch(() => ({ refused: "state-unknown" as const }))
      : undefined;
    // The control can be lost during the wait above.
    if (!stillControls(chState, lease, rec)) return;
    if (typing?.refused) {
      log.recordRefusal(rec.epoch, rec.inSeq, typing.refused);
      sendTermInAck(chState, rec.inSeq, "refused", typing.refused);
      audit("terminal-input", chState.ch, chState.sid, { result: "refused", reason: typing.refused });
      return;
    }

    // Reserve uncertain on disk (fsynced) BEFORE the last share and
    // authority checks: a withdrawal that commits during this flush is
    // then seen by those checks, which run in the same turn as the write.
    // A key refused below settles the reserved entry as refused.
    log.reserve(rec.epoch, rec.inSeq);

    // 6. Kill switch then exclusion (refusal stored).
    if (isKilled()) {
      log.settle(rec.epoch, rec.inSeq, "refused", "killed");
      sendTermInAck(chState, rec.inSeq, "refused", "killed");
      return;
    }
    const shareRes = withShareAllowed(
      chState.sid,
      () => {},
      chState.shareRevision !== undefined ? { shareRevision: chState.shareRevision } : {}
    );
    if (!shareRes.allowed) {
      const reason = shareRes.reason === "excluded" ? "excluded" : shareRes.reason;
      log.settle(rec.epoch, rec.inSeq, "refused", reason);
      sendTermInAck(chState, rec.inSeq, "refused", reason);
      return;
    }

    // 7. BRIEF §7.5/§7.10: the authority bounds are checked first, then the
    //    per-lease deadline. Both in the same synchronous turn as the write,
    //    AFTER the queue hop that may have outlived either.
    if (authorityExpired()) {
      log.settle(rec.epoch, rec.inSeq, "refused", "clock-uncertain");
      sendTermInAck(chState, rec.inSeq, "refused", "clock-uncertain");
      audit("terminal-input", chState.ch, chState.sid, { result: "refused", reason: "authority-expired" });
      return;
    }

    // 8. RA-3b (BRIEF §7.3): the deadline is checked here, in the same
    //    synchronous turn as the write, AFTER the queue hop that may have
    //    outlived it. Zero bytes on the PTY once the lease has expired.
    if (leaseExpired(lease)) {
      log.settle(rec.epoch, rec.inSeq, "refused", "lease-expired");
      sendTermInAck(chState, rec.inSeq, "refused", "lease-expired");
      audit("terminal-input", chState.ch, chState.sid, {
        result: "refused",
        reason: "lease-expired"
      });
      closeLeaseAtDeadline(lease, "lease-expired");
      return;
    }

    // 9. REVUE PR #691 P0-1: the native authority is asked HERE, in the same
    //    synchronous turn as the write and after every queue hop that may have
    //    outlived it. This is the most frequent effect of all -- bytes into a
    //    shell -- and it used to be the one that never asked: a revoked share,
    //    an expired runner authority, a latched runner or a superseded revision
    //    all left a still-valid local lease able to type. `withShareAllowed`
    //    above reads the agent's own allowlist, not the gate's four layers, and
    //    `authorityExpired` answers "no" when no deadline is wired, so neither
    //    could stand in for this call.
    const inputAuth = askRunnerAuthority(runnerAuthority, {
      sid: chState.sid,
      generation: chState.generation,
      incarnation: chState.incarnation,
      operation: "term.in",
      epoch: String(lease.lease.epoch),
      ...(frameRevision(rec.shareRevision, chState.shareRevision) !== undefined
        ? { shareRevision: frameRevision(rec.shareRevision, chState.shareRevision) }
        : {})
    });
    if (!inputAuth.allowed) {
      log.settle(rec.epoch, rec.inSeq, "refused", inputAuth.reason);
      sendTermInAck(chState, rec.inSeq, "refused", inputAuth.reason);
      audit("terminal-input", chState.ch, chState.sid, {
        result: "refused",
        reason: inputAuth.reason
      });
      return;
    }

    // A flood can prevent a repaint from finishing. Only a single user Ctrl-C
    // may interrupt it. Check the original byte (UTF-8 decoding strips a BOM).
    const interrupt = rec.origin === "user" && rec.dataB64 === "Aw==";
    if (!interrupt && (boundary === null || chState.outputBoundary?.() !== boundary)) {
      // A queued key can outlive a repaint. Never type it on a later retry.
      log.settle(rec.epoch, rec.inSeq, "refused", "channel-not-ready");
      sendTermInAck(chState, rec.inSeq, "refused", "channel-not-ready");
      return;
    }

    if (attachment || returning) {
      const available = attachment ? attachment.reserve() : returning?.valid();
      const live = chState.shareRevision && options.withLiveChatAllowed?.(
        chState.sid, chState.shareRevision, () => {}, chState.cliHost);
      const reason = !live || !live.allowed ? "excluded" :
        !available ? "file-gone" : authorityExpired() || leaseExpired(lease) ? "lease-expired" : undefined;
      if (reason) {
        if (available) attachment?.rollback();
        log.settle(rec.epoch, rec.inSeq, "refused", reason);
        sendTermInAck(chState, rec.inSeq, "refused", reason);
        return;
      }
    }

    // 10. Call host write, settle and ack. The reserve above is already durable.
    lease.writeInFlight = true;
    typing?.note("writing");
    const firstReturn = returning && !returning.receipt.submitted;
    if (firstReturn) returning.receipt.submitted = true;
    try {
      if (!duplicate && !typing?.waits) await lease.port.write(lease.lease, typedText);
      lease.writeInFlight = false;
      typing?.note("applied");
      if (rec.origin === "user") {
        if (attachment || isReturn || rec.chat) lease.attachment = attachment;
        if (!isReturn) lease.attachmentRefused = false;
      }
      if (leasesBySid.get(chState.sid) !== lease) return;
      if (!lease.incarnationEnded) {
        log.settle(rec.epoch, rec.inSeq, "applied");
        if (rec.origin === "user" && !lease.closing) {
          resetIdleTimer(lease);
        }
      }
      sendTermInAck(chState, rec.inSeq, "applied");
      audit("terminal-input", chState.ch, chState.sid, { result: "applied" });
    } catch (err) {
      lease.writeInFlight = false;
      if (getHostErrorCode(err) !== null) {
        typing?.note("refused");
        attachment?.rollback();
        if (firstReturn) returning.receipt.submitted = false;
      }
      if (leasesBySid.get(chState.sid) !== lease) return;
      if (getHostErrorCode(err) !== null) {
        if (!lease.incarnationEnded) {
          log.settle(rec.epoch, rec.inSeq, "refused", "stale-epoch");
        }
        sendTermInAck(chState, rec.inSeq, "refused", "stale-epoch");
        if (!lease.incarnationEnded) {
          let closeReason: EpochEndReason = "lost-link";
          try {
            closeReason = observedLoss(lease.lease, await lease.port.state(chState.nativeId));
          } catch {
            // No confirmation from the host.
          }
          closeEpoch(lease, closeReason);
        }
      } else {
        // No response (timeout / broken socket): stays uncertain in log, never retried.
        sendTermInAck(chState, rec.inSeq, "uncertain");
        audit("terminal-input", chState.ch, chState.sid, { result: "uncertain" });
        if (!lease.incarnationEnded) {
          closeEpoch(lease, "lost-link");
        }
      }
    }
  }

  function handleTermIn(chState: AttachedChannelState, rec: TermIn): void {
    // 1. Ownership check before touching log or storage.
    if (!matchesChannelIncarnation(chState, rec)) {
      sendTermInAck(chState, rec.inSeq, "refused", "not-controller");
      return;
    }

    const liveLease = leasesBySid.get(chState.sid);
    if (
      liveLease &&
      !liveLease.closing &&
      liveLease.boundCh === chState.ch &&
      liveLease.generation === chState.generation &&
      liveLease.incarnation === chState.incarnation &&
      liveLease.lease.epoch === rec.epoch
    ) {
      const boundary = chState.outputBoundary?.();
      if (liveLease.change) void processTermIn(chState, liveLease, rec, boundary);
      else enqueueEffect(liveLease, () => processTermIn(chState, liveLease, rec, boundary));
      return;
    }

    const log = getOrOpenLog(chState.sid, chState.generation, chState.incarnation);
    const epochHasLiveLease =
      liveLease !== undefined &&
      !liveLease.closing &&
      liveLease.generation === chState.generation &&
      liveLease.incarnation === chState.incarnation &&
      liveLease.lease.epoch === rec.epoch;
    const reason =
      !epochHasLiveLease && rec.epoch >= 1 && rec.epoch <= log.highestOpenedEpoch()
        ? "stale-epoch"
        : "not-controller";
    sendTermInAck(chState, rec.inSeq, "refused", reason);
  }

  function executeTermInSync(chState: AttachedChannelState, rec: TermInSync): void {
    if (chState.closed || disposed) return;

    // 1. Check (sid, generation, incarnation).
    if (!matchesChannelIncarnation(chState, rec)) {
      sendErr(chState, "stale-incarnation", false);
      return;
    }

    // A sync can rebind control. Check before rebinding or replaying the log.
    const guard = checkLocalControlGuard(chState.sid, chState.shareRevision);
    if (guard !== null) return sendErr(chState, guard);
    const log = getOrOpenLog(chState.sid, chState.generation, chState.incarnation);
    const liveLease = leasesBySid.get(chState.sid);

    // 2 & 3. Live lease matching epoch?
    if (
      liveLease &&
      !liveLease.closing &&
      liveLease.generation === chState.generation &&
      liveLease.incarnation === chState.incarnation &&
      liveLease.lease.epoch === rec.epoch
    ) {
      if (liveLease.boundCh !== null && liveLease.boundCh !== chState.ch) {
        sendErr(chState, "not-controller", false);
        return;
      }
      if (liveLease.shareRevision !== chState.shareRevision) return sendErr(chState, "stale-share-revision", false);
      // REVUE PR #691 P2-2: a sync does not write to the PTY, but it decides
      // what the peer REPLAYS, and a replay is a batch of `term.in`. Authorizing
      // a replay after the share was revoked would launder the very refusal
      // `term.in` now enforces, one frame later. So the gate is asked here too,
      // before the log answers, and a refusal leaves the prefix unacknowledged.
      const syncAuth = askRunnerAuthority(runnerAuthority, {
        sid: chState.sid,
        generation: chState.generation,
        incarnation: chState.incarnation,
        operation: "term.in",
        epoch: String(rec.epoch),
        ...(frameRevision(rec.shareRevision, chState.shareRevision) !== undefined
          ? { shareRevision: frameRevision(rec.shareRevision, chState.shareRevision) }
          : {})
      });
      if (!syncAuth.allowed) {
        audit("terminal-input", chState.ch, chState.sid, {
          result: "refused",
          reason: syncAuth.reason
        });
        sendErr(chState, syncAuth.reason, false);
        return;
      }
      if (liveLease.boundCh === null) {
        clearGraceTimer(liveLease);
        liveLease.allocation = chState.allocation;
        liveLease.boundCh = chState.ch;
      }
      const replay = log.replayAfter(rec.epoch, rec.lastAckedInSeq);
      for (const entry of replay.entries) {
        sendTermInAck(chState, entry.inSeq, entry.result, entry.reason);
      }
      if (!chState.closed && !disposed) {
        chState.ctx.sendControl({
          t: "term.in.synced",
          sid: chState.sid,
          epoch: rec.epoch,
          syncedThroughInSeq: replay.syncedThroughInSeq,
          evicted: false
        });
      }
      return;
    }

    // 4, 5, 6. Ended, evicted, or unknown epoch.
    const status = log.epochStatus(rec.epoch);
    if (status.status === "ended") {
      const replay = log.replayAfter(rec.epoch, rec.lastAckedInSeq);
      for (const entry of replay.entries) {
        sendTermInAck(chState, entry.inSeq, entry.result, entry.reason);
      }
      if (!chState.closed && !disposed) {
        chState.ctx.sendControl({
          t: "term.in.synced",
          sid: chState.sid,
          epoch: rec.epoch,
          syncedThroughInSeq: replay.syncedThroughInSeq,
          evicted: false
        });
        sendControlState(chState, status.reason, rec.epoch);
      }
      return;
    }

    if (status.status === "evicted") {
      if (!chState.closed && !disposed) {
        chState.ctx.sendControl({
          t: "term.in.synced",
          sid: chState.sid,
          epoch: rec.epoch,
          syncedThroughInSeq: rec.lastAckedInSeq,
          evicted: true
        });
        sendControlState(chState, "lost-link", rec.epoch);
      }
      return;
    }

    sendErr(chState, "stale-epoch", false);
  }

  function handleTermInSync(chState: AttachedChannelState, rec: TermInSync): void {
    const liveLease = leasesBySid.get(chState.sid);
    if (liveLease?.change) return sendErr(chState, "not-controller", false);
    if (
      liveLease &&
      !liveLease.closing &&
      (liveLease.boundCh === chState.ch || liveLease.boundCh === null) &&
      liveLease.lease.epoch === rec.epoch
    ) {
      enqueueEffect(liveLease, () => executeTermInSync(chState, rec));
      return;
    }
    executeTermInSync(chState, rec);
  }

  function handleTermResize(chState: AttachedChannelState, rec: TermResize): void {
    if (leasesBySid.get(chState.sid)?.change) return sendErr(chState, "change-busy", false);
    const entryGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
    if (entryGuard !== null) {
      sendErr(chState, entryGuard, false);
      return;
    }
    const existing = leasesBySid.get(chState.sid);
    if (
      !existing ||
      existing.closing ||
      existing.incarnationEnded ||
      rec.sid !== chState.sid ||
      existing.boundCh !== chState.ch ||
      existing.generation !== chState.generation ||
      existing.incarnation !== chState.incarnation
    ) {
      sendErr(chState, "not-controller", false);
      return;
    }
    if (
      !Number.isSafeInteger(rec.cols) ||
      rec.cols < TERMINAL_SIZE_MIN ||
      rec.cols > TERMINAL_SIZE_MAX ||
      !Number.isSafeInteger(rec.rows) ||
      rec.rows < TERMINAL_SIZE_MIN ||
      rec.rows > TERMINAL_SIZE_MAX
    ) {
      sendErr(chState, "invalid-size", false);
      return;
    }
    const cols = rec.cols;
    const rows = rec.rows;
    enqueueEffect(existing, async () => {
      if (chState.closed || disposed) {
        return;
      }
      const queuedGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
      if (queuedGuard !== null) {
        sendErr(chState, queuedGuard, false);
        return;
      }
      // BRIEF §7.5: the authority bounds bound a resize like every other
      // effect, in this same turn rather than at the queue hop.
      if (authorityExpired()) {
        sendErr(chState, "clock-uncertain", false);
        audit("control-refused", chState.ch, chState.sid, { reason: "authority-expired" });
        return;
      }
      // RA-3b: a resize is a PTY mutation like any other.
      if (leaseExpired(existing)) {
        sendErr(chState, "lease-expired", false);
        closeLeaseAtDeadline(existing, "lease-expired");
        return;
      }
      if (
        existing.closing ||
        existing.incarnationEnded ||
        leasesBySid.get(chState.sid) !== existing ||
        existing.boundCh !== chState.ch
      ) {
        sendErr(chState, "not-controller", false);
        return;
      }
      // BRIEF r4 §8: the native authority is asked in this same turn, right
      // before the resize, not at the queue hop that may have outlived it.
      const resizeAuth = askRunnerAuthority(runnerAuthority, {
        sid: chState.sid,
        generation: chState.generation,
        incarnation: chState.incarnation,
        operation: "term.resize",
        epoch: String(existing.lease.epoch),
        ...(frameRevision(undefined, chState.shareRevision) !== undefined
          ? { shareRevision: frameRevision(undefined, chState.shareRevision) }
          : {})
      });
      if (!resizeAuth.allowed) {
        sendErr(chState, resizeAuth.reason, false);
        audit("control-refused", chState.ch, chState.sid, { reason: resizeAuth.reason });
        return;
      }
      try {
        await existing.port.resize(existing.lease, cols, rows);
        audit("terminal-resize", chState.ch, chState.sid);
      } catch (err) {
        if (getHostErrorCode(err) !== null) {
          sendErr(chState, "stale-epoch", false);
        } else {
          sendErr(chState, "host-unavailable", true);
        }
      }
    });
  }

  async function handleTermStop(chState: AttachedChannelState, rec: TermStop): Promise<void> {
    if (leasesBySid.get(chState.sid)?.change) return sendErr(chState, "change-busy", false);
    if (!matchesChannelIncarnation(chState, rec)) {
      sendErr(chState, "stale-incarnation", false);
      return;
    }
    if (!connectControlPort) {
      sendErr(chState, "control-unavailable", false);
      return;
    }
    const entryGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
    if (entryGuard !== null) {
      sendErr(chState, entryGuard, false);
      return;
    }
    const existing = leasesBySid.get(chState.sid);
    if (
      existing &&
      !existing.closing &&
      !existing.incarnationEnded &&
      existing.generation === chState.generation &&
      existing.incarnation === chState.incarnation
    ) {
      // BRIEF r4 §8: stopping a CLI is an effect like any other -- it asks the
      // native authority in the same turn, immediately before the dispatch.
      // A valid controller lease is one of the things it requires, and the 1 s
      // tick is a cleaner, not the guarantee: "Timers accelerate cleanup when
      // scheduled. The synchronous native check guarantees safety when a timer
      // was delayed by suspend or scheduling."
      if (authorityExpired()) {
        sendErr(chState, "clock-uncertain", false);
        audit("control-refused", chState.ch, chState.sid, { reason: "authority-expired" });
        return;
      }
      if (leaseExpired(existing)) {
        sendErr(chState, "lease-expired", false);
        audit("control-refused", chState.ch, chState.sid, { reason: "lease-expired" });
        closeLeaseAtDeadline(existing, "lease-expired");
        return;
      }
      const stopAuth = askRunnerAuthority(runnerAuthority, {
        sid: chState.sid,
        generation: chState.generation,
        incarnation: chState.incarnation,
        operation: "term.stop",
        epoch: String(existing.lease.epoch),
        ...(frameRevision(undefined, chState.shareRevision) !== undefined
          ? { shareRevision: frameRevision(undefined, chState.shareRevision) }
          : {})
      });
      if (!stopAuth.allowed) {
        sendErr(chState, stopAuth.reason, false);
        audit("control-refused", chState.ch, chState.sid, { reason: stopAuth.reason });
        return;
      }
      try {
        await existing.port.stopIfIncarnation(chState.nativeId, chState.generation, chState.incarnation);
        audit("terminal-stop", chState.ch, chState.sid, { result: "stopped" });
      } catch (err) {
        if (getHostErrorCode(err) !== null) {
          sendErr(chState, "stale-incarnation", false);
        } else {
          sendErr(chState, "host-unavailable", true);
        }
      }
      return;
    }
    let port: TerminalControlPort | null = null;
    try {
      port = await connectControlPort(chState.socketPath);
      if (chState.closed || disposed) return;
      const postConnectGuard = checkLocalControlGuard(chState.sid, chState.shareRevision);
      if (postConnectGuard !== null) {
        sendErr(chState, postConnectGuard, false);
        return;
      }
      if (authorityExpired()) {
        sendErr(chState, "clock-uncertain", false);
        audit("control-refused", chState.ch, chState.sid, { reason: "authority-expired" });
        return;
      }
      const lateStopAuth = askRunnerAuthority(runnerAuthority, {
        sid: chState.sid,
        generation: chState.generation,
        incarnation: chState.incarnation,
        operation: "term.stop",
        ...(frameRevision(undefined, chState.shareRevision) !== undefined
          ? { shareRevision: frameRevision(undefined, chState.shareRevision) }
          : {})
      });
      if (!lateStopAuth.allowed) {
        sendErr(chState, lateStopAuth.reason, false);
        audit("control-refused", chState.ch, chState.sid, { reason: lateStopAuth.reason });
        return;
      }
      await port.stopIfIncarnation(chState.nativeId, chState.generation, chState.incarnation);
      audit("terminal-stop", chState.ch, chState.sid, { result: "stopped" });
    } catch (err) {
      if (getHostErrorCode(err) !== null) {
        sendErr(chState, "stale-incarnation", false);
      } else {
        sendErr(chState, "host-unavailable", true);
      }
    } finally {
      if (port) {
        try {
          port.close();
        } catch {
          // ignore
        }
      }
    }
  }

  function releaseAll(_cause = "released"): void {
    for (const lease of [...leasesBySid.values()]) {
      if (!lease.closing && !lease.incarnationEnded) {
        try {
          void lease.port.release(lease.lease).catch(() => {});
        } catch {
          // ignore
        }
      }
      // A stop preempts even an outstanding native request.
      closeEpoch(lease, "lost-link");
    }
  }

  /**
   * H9 (ruling Q7 step 2): the same release, awaited.
   *
   * The drain has its own real-time budget. It preempts pending releases
   * and reports an unconfirmed loss if a new request outlasts that budget.
   */
  async function releaseAllAsync(budgetMs: number): Promise<TerminalLeaseReleaseReport> {
    const held = [...leasesBySid.values()];
    if (held.length === 0) return { released: 0, timedOut: false };
    let released = 0;
    let timedOut = false;
    await Promise.all(
      held.map(async (lease) => {
        const answered = lease.releasing ? false : await settlesWithin(releaseLease(lease), budgetMs);
        if (answered) released += 1;
        else {
          timedOut = true;
          closeEpoch(lease, "lost-link");
        }
      })
    );
    return { released, timedOut };
  }

  function enqueueEffect(held: ActiveLeaseState, effect: () => void | Promise<void>) {
    held.ordinaryEffects = (held.ordinaryEffects ?? 0) + 1;
    held.queue = held.queue.then(effect).finally(() => { held.ordinaryEffects!--; });
  }

  const decisionNow = () => {
    const clock = liveDeadlineClock();
    if (!clock?.suspendAware || !clock.certain() || clock.earliestExpired() !== null) return null;
    const now = clock.estServerNow();
    return Number.isFinite(now) && now > 0 ? now : null;
  };

  return {
    changeBusy(sid) { return !!leasesBySid.get(sid)?.change; },
    changeNow: decisionNow,
    async beginChange(ch, request, binding, isBound, run) {
      const { sid, epoch, orderId, grantExpiresAtMs, capRevision, action } = request;
      const refused = (reason: ClaudeRefusal): ClaudeFinal => ({ orderId, disposition: "refused", reason });
      const channel = channels.get(ch);
      const held = leasesBySid.get(sid);
      const live = options.withLiveChatAllowed;
      if (!channel || channel.sid !== sid || !held || !live || held.boundCh !== ch ||
          held.allocation !== channel.allocation || held.lease.epoch !== epoch || !matchesChannelIncarnation(channel, held) ||
          held.closing || held.incarnationEnded) return refused("not-controller");
      const { port, lease, shareRevision, leaseExpiresAtMs } = held;
      if (!shareRevision || shareRevision !== channel.shareRevision ||
          checkLocalControlGuard(sid, shareRevision) !== null || !isBound()) return refused("revoked");
      if (!port.writeIfSeq || !port.snapshot) return refused("no-guard");
      checkClockContinuity();
      const now = decisionNow();
      const leaseClock = liveDeadlineClock();
      if (now === null || leaseExpiresAtMs === null ||
          leaseClock?.checkDeadline(Math.min(leaseExpiresAtMs, grantExpiresAtMs)).state !== "valid") return refused("deadline");
      const normalized = "model" in action ? { revision: action.revision, model: action.model,
        allowReread: action.allowReread === true } : "level" in action ? { revision: action.revision, level: action.level } : action;
      const digest = JSON.stringify([binding, shareRevision, capRevision, normalized]);
      const existing = held.orders?.get(orderId);
      if (existing) return existing.digest === digest ? existing.receipt ?? null : refused("conflict");
      if (Math.min(leaseExpiresAtMs, grantExpiresAtMs) - now < 15_000) return refused("deadline");
      const orders = held.orders ??= new Map();
      if (held.change || held.ordinaryEffects || held.writeInFlight || stopsInFlight.has(sid) || orders.size >= 256 ||
          channel.outputBoundary?.() == null) return refused("busy");
      const entry: { digest: string; receipt?: ClaudeFinal } = { digest };
      orders.set(orderId, entry);
      const change: NonNullable<ActiveLeaseState["change"]> = { cleanup: false };
      held.change = change;
      const deadline = Math.min(leaseExpiresAtMs, grantExpiresAtMs);
      const valid = (cleanup: boolean) => {
        change.cleanup = cleanup;
        checkClockContinuity();
        if (disposed || held.change !== change || leasesBySid.get(sid) !== held || held.incarnationEnded ||
            held.boundCh !== ch || held.allocation !== channel.allocation) return "control-lost";
        if (change.stopAt !== undefined && performance.now() >= change.stopAt) return "control-lost";
        if (held.closing && !cleanup) return "stale";
        if ((!isBound() || channel.closed || channels.get(ch) !== channel) && !(cleanup && held.closing)) return "lost-link";
        if (!leaseClock || liveDeadlineClock() !== leaseClock || leaseClock.checkDeadline(deadline).state !== "valid") return "deadline";
        if (isKilled() || checkLocalControlGuard(sid, shareRevision) !== null ||
            !askRunnerAuthority(runnerAuthority, { sid, generation: held.generation, incarnation: held.incarnation,
              operation: "sx.claude", epoch: String(epoch), shareRevision, leaseExpiresAtMs, grantExpiresAtMs }).allowed) return "revoked";
        return null;
      };
      const endsAt = performance.now() + 10_000;
      const remaining = () => Math.max(0, endsAt - performance.now());
      const snapshot = async () => {
        const shot = await port.snapshot!(lease.id);
        const state = shot.state;
        if (shot.generation !== lease.generation || shot.incarnation !== lease.incarnation ||
            !state || state.id !== lease.id ||
            state.generation !== lease.generation || state.incarnation !== lease.incarnation ||
            (channel.pid !== undefined && state.pid !== channel.pid) ||
            (channel.startedAt !== undefined && state.startedAt !== channel.startedAt) ||
            state.controllerEpoch !== epoch || state.holderKind !== "remote" || state.exit !== null) return null;
        return shot;
      };
      let unknown = false;
      const execute = async (): Promise<ClaudeFinal> => {
        const first = await settlesWithin(snapshot(), 1000);
        const state = first?.state;
        if (!state) return refused("stale");
        if (state.writeIfSeq !== 1) return refused("no-guard");
        if (state.latestSeq !== first.latestSeq || !completeClaudeFrame(first.frame, first.latestSeq)) return refused("stale");
        const activity = state.lastHumanActivityAt;
        if (activity !== null && (activity === undefined || !Number.isSafeInteger(activity) ||
            clock.now() - activity < 15_000)) return refused("recent-human");
        const guarded: GuardedClaudePort = {
          snapshot: async () => {
            const shot = await settlesWithin(snapshot(), remaining());
            return shot?.state?.writeIfSeq === 1 && shot.state.latestSeq === shot.latestSeq &&
              shot.state.lastHumanActivityAt === activity ? shot : null;
          },
          writeIfSeq: async (seq, data) => {
            if (!Number.isSafeInteger(seq) || seq <= 0 || !claudeKeys.includes(data as ClaudeKey) ||
                valid(change.cleanup) || await settlesWithin(
                  Promise.resolve(port.validateRemoteOperation?.(lease, "sx.input")), remaining()) !== true) return "stale-epoch";
            if (valid(change.cleanup)) return "stale-epoch";
            const current = await guarded.snapshot();
            if (!current || valid(change.cleanup)) return "stale-epoch";
            if (current.latestSeq !== seq || !completeClaudeFrame(current.frame, seq)) return "stale-screen";
            let effect: Promise<ClaudeWrite> | undefined;
            live(sid, shareRevision, () => {
              if (!valid(change.cleanup)) {
                unknown = true;
                effect = port.writeIfSeq!(lease, seq, data);
              }
            });
            if (!effect) return "stale-epoch";
            const reply = await effect;
            if (reply === "written" || reply === "stale-screen" || reply === "stale-epoch") unknown = false;
            return reply;
          },
        };
        return run(guarded, valid);
      };
      const work = execute();
      change.done = work;
      let timedOut = false;
      try {
        const completed = await settlesWithin(work.catch((): ClaudeFinal =>
          ({ orderId, disposition: "uncertain", reason: "unproved" })), remaining());
        if (completed === null || remaining() === 0) {
          timedOut = true;
          entry.receipt = { orderId, disposition: "uncertain", reason: "timeout" };
        } else entry.receipt = completed;
        return entry.receipt;
      } finally {
        if (held.change === change) held.change = undefined;
        if (unknown || timedOut) closeEpoch(held, "lost-link");
      }
    },
    async withChatLease(ch, { sid, epoch, operation, decision, grantExpiresAtMs, fileTool }, enqueue) {
      const channel = channels.get(ch);
      const held = leasesBySid.get(sid);
      const live = options.withLiveChatAllowed;
      if (!channel || !held || held.change || !live || !Number.isSafeInteger(ch) || ch < 2 ||
          !Number.isSafeInteger(epoch) || epoch < 1 ||
          !Number.isSafeInteger(grantExpiresAtMs)) return false;
      if (operation === "sx.input" ? decision !== undefined :
          operation !== "sx.permission" || (decision !== "allow-once" && decision !== "deny")) return false;
      if (fileTool && (fileTool !== channel.cliHost || typeof enqueue !== "function")) return false;
      const { generation, incarnation, shareRevision } = channel;
      const { lease, leaseExpiresAtMs, port } = held;
      if (!shareRevision || shareRevision !== held.shareRevision ||
          leaseExpiresAtMs === null || !Number.isSafeInteger(leaseExpiresAtMs) ||
          !matchesChannelIncarnation(channel, held) || channel.nativeId !== lease.id || lease.epoch !== epoch) return false;
      const current = () => !disposed && !channel.closed && channels.get(ch) === channel &&
        leasesBySid.get(sid) === held && !held.closing && !held.incarnationEnded &&
        held.boundCh === ch && held.allocation === channel.allocation && lease.epoch === epoch;
      const readClock = options.readDeadlineClock ?? (() => options.deadlineClock);
      let clock: LeaseDeadlineClock | undefined;
      try { clock = readClock(); } catch { return false; }
      if (!current() || !clock) return false;
      const deadline = Math.min(leaseExpiresAtMs, grantExpiresAtMs);
      const timely = () => readClock() === clock && clock.earliestExpired() === null &&
        !clock.expired(deadline) && clock.checkDeadline(deadline).state === "valid";

      const command = typeof enqueue === "function" ? undefined :
        { operation, decision, id: enqueue.id, value: enqueue.value, shareRevision, deadline };
      const handoff = <T>(run: () => T): T | false => {
        checkClockContinuity();
        if (!current() || checkLocalControlGuard(sid, shareRevision) !== null) return false;
        if (!askRunnerAuthority(runnerAuthority, {
          sid, generation, incarnation, operation: fileTool ? "term.in" : operation,
          epoch: String(epoch), shareRevision, leaseExpiresAtMs, grantExpiresAtMs
        }).allowed) return false;

        let admitted: T | false = false;
        live(sid, shareRevision, () => {
          if (!current() || isKilled() || !timely()) return;
          admitted = run();
        }, fileTool);
        return admitted;
      };
      let dispatched = false;
      held.ordinaryEffects = (held.ordinaryEffects ?? 0) + 1;
      const result = held.queue.then(async () => {
        checkClockContinuity();
        if (!current() || !timely() || checkLocalControlGuard(sid, shareRevision) !== null) return false;
        if (fileTool) {
          const state = await port.state(channel.nativeId);
          if (state.id !== channel.nativeId || state.generation !== generation || state.incarnation !== incarnation ||
              state.exit !== null || state.holderKind !== "remote" || state.controllerEpoch !== epoch) return false;
        } else if (await port.validateRemoteOperation?.(lease, operation, decision) !== true) return false;
        if (typeof enqueue === "function") return handoff(() => {
          const remainingMs = clock.remainingMs(deadline);
          if (!Number.isFinite(remainingMs) || remainingMs <= 0) return false;
          enqueue(lease, remainingMs);
          return true;
        });
        const control = port.chatControl?.bind(port);
        if (!control) return false;
        const ticket = await handoff(() => control(lease, command));
        if (typeof ticket !== "string" || !ticket) return false;
        const receipt = await handoff(() => {
          dispatched = true;
          return control(lease, ticket);
        });
        if (typeof receipt !== "boolean") throw new Error("missing receipt");
        return receipt;
      }).catch(() => {
        if (dispatched) throw new Error("chat outcome uncertain");
        return false;
      }).finally(() => { held.ordinaryEffects!--; });
      held.queue = result.then(() => {}, () => {});
      return result;
    },

    attachChannel(attachment: TerminalInputChannelAttachment): void {
      if (disposed) return;
      const existingLease = leasesBySid.get(attachment.sid);
      if (
        existingLease &&
        (existingLease.generation !== attachment.generation ||
          existingLease.incarnation !== attachment.incarnation)
      ) {
        endIncarnation(existingLease.sid, existingLease.generation, existingLease.incarnation);
      }
      const currentLogKey = incKey(attachment.sid, attachment.generation, attachment.incarnation);
      const sidPrefix = `${attachment.sid}\0`;
      for (const key of [...logsByIncarnation.keys()]) {
        if (key.startsWith(sidPrefix) && key !== currentLogKey) {
          logsByIncarnation.delete(key);
        }
      }
      purgeStaleIncarnationLogs(
        root,
        scope,
        attachment.sid,
        attachment.generation,
        attachment.incarnation
      );
      channels.set(attachment.ch, {
        outputBoundary: attachment.outputBoundary,
        allocation: Symbol(),
        ch: attachment.ch,
        sid: attachment.sid,
        cliHost: attachment.cliHost,
        nativeId: attachment.nativeId,
        socketPath: attachment.socketPath,
        generation: attachment.generation,
        incarnation: attachment.incarnation,
        pid: attachment.pid,
        startedAt: attachment.startedAt,
        ...(attachment.shareRevision !== undefined
          ? { shareRevision: attachment.shareRevision }
          : {}),
        ctx: attachment.ctx,
        replyFilter: createTerminalReplyFilter(clock),
        closed: false
      });
    },

    onRecord(ch: number, record: TrunkTerminalRecord): void {
      if (disposed) return;
      const chState = channels.get(ch);
      if (!chState || chState.closed) return;

      switch (record.t) {
        case "term.ctl":
          if (record.action === "acquire") {
            void handleCtlAcquire(chState, record);
          } else {
            handleCtlRelease(chState, record);
          }
          break;
        case "term.in":
          handleTermIn(chState, record);
          break;
        case "term.in.sync":
          handleTermInSync(chState, record);
          break;
        case "term.resize":
          handleTermResize(chState, record);
          break;
        case "term.stop": {
          const sid = chState.sid;
          stopsInFlight.set(sid, (stopsInFlight.get(sid) ?? 0) + 1);
          void handleTermStop(chState, record).finally(() => {
            const left = stopsInFlight.get(sid)! - 1;
            if (left === 0) stopsInFlight.delete(sid);
            else stopsInFlight.set(sid, left);
          });
          break;
        }
        default:
          break;
      }
    },

    onChannelClose(ch: number, reason: TerminalChannelCloseReason): void {
      const chState = channels.get(ch);
      if (reason === "exit") {
        if (chState) {
          chState.closed = true;
          channels.delete(ch);
          endIncarnation(chState.sid, chState.generation, chState.incarnation);
        }
        for (const lease of [...leasesBySid.values()]) {
          if (lease.boundCh === ch) {
            endIncarnation(lease.sid, lease.generation, lease.incarnation);
          }
        }
        return;
      }

      if (reason === "dispose") {
        releaseAll("dispose");
      } else if (reason === "peer-close" || reason === "excluded" || reason === "error") {
        for (const lease of [...leasesBySid.values()]) {
          if (lease.boundCh !== ch) continue;
          void releaseLease(lease);
        }
      } else if (reason === "link") {
        for (const lease of [...leasesBySid.values()]) {
          if (lease.boundCh !== ch || lease.closing || lease.incarnationEnded) continue;
          if (lease.orders?.size) {
            void releaseLease(lease);
            continue;
          }
          lease.boundCh = null;
          armGraceTimer(lease);
        }
      }

      if (chState) {
        chState.closed = true;
        channels.delete(ch);
      }
    },

    onSuspendedExit(sid, generation, incarnation) {
      if (leasesBySid.get(sid)?.boundCh === null) endIncarnation(sid, generation, incarnation);
    },

    onLinkLost(): void {
      for (const lease of [...leasesBySid.values()]) {
        if (lease.boundCh === null || lease.closing || lease.incarnationEnded) continue;
        if (lease.orders?.size) {
          void releaseLease(lease);
          continue;
        }
        lease.boundCh = null;
        armGraceTimer(lease);
      }
    },

    onLinkTerminated(info): void {
      releaseAll(info.cause);
    },

    releaseAll(cause = "released"): void {
      releaseAll(cause);
    },

    releaseAllAsync(budgetMs: number): Promise<TerminalLeaseReleaseReport> {
      return releaseAllAsync(budgetMs);
    },

    getLog(sid: string, generation: string, incarnation: string): TerminalInputLog | undefined {
      return logsByIncarnation.get(incKey(sid, generation, incarnation));
    },

    /** RA-3b: run the continuity check now (the tick does it every second). */
    checkClockContinuity(): void {
      checkClockContinuity();
    },

    heldLeaseCount(): number {
      return heldLeaseCount();
    },

    setClockDiscontinuityListener(listener): void {
      clockDiscontinuityListener = listener;
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearContinuityTick();
      releaseAll("dispose");
      for (const chState of channels.values()) {
        chState.closed = true;
      }
      channels.clear();
      logsByIncarnation.clear();
    }
  };
}
