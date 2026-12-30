/**
 * LH-08 observe-only native PTY terminal bridge.
 *
 * Connects to the single authoritative native host resolved by LH-06,
 * attaches as an observer, sends `term.opened` / `term.gap` / `term.out` /
 * `term.exit` under LH-07 per-channel credit and LH-06 `withShareAllowed`,
 * and refuses all active control/input/resize/stop operations.
 */

// PORT-EDGE: inject (P8)
import { loadH2aRuntime } from "../../inject-ports.js";
import { projectCapture, type CaptureEvidence, type CaptureProjection, type CaptureWatch } from "./capture-identity.js";
import { captureShareIdentity } from "./launch-share.js";
import type {
  ResolvedOpenTarget,
  CatalogueProjector,
  CatalogueUnavailableEvent
} from "./catalogue-watch.js";
import {
  CoalescedRangeIndex,
  TERMINAL_OUTPUT_COALESCE_MS,
  TERMINAL_OUTPUT_POLL_INTERVAL_MS,
  TerminalOutputAssembler
} from "./terminal-output.js";
import type {
  TerminalChannelCloseReason,
  TerminalInputModule,
  TerminalLeaseReleaseReport
} from "./terminal-input.js";
import type { ConversationChannel, ConversationFiles, ConversationModule } from "../../../../conversation/index.js";
import { sessionAttachmentTypes } from "../../../../conversation/session-file-text.js";
import { SESSION_FILE_MAX_BYTES, SESSION_FILE_MAX_COUNT, type SessionFileReply } from "../../../../../trunk/session-files.js";
import type { SessionFilesOption } from "../../../../../trunk/session-options.js";
import type { SessionFileStore } from "./file-store.js";
import { readRoot } from "../../../../conversation/adapters/registry.js";
import type { Cli, Root } from "../../../../conversation/adapters/contract.js";
import { boundedTerminalPaint, type HistoryPage, type ScreenFrame } from "../../../../terminal/screen-shadow.js";
import type { StoredShareOptInEntry } from "./share-allowlist.js";
import type { ShareRevocationController } from "./share-revocation.js";
import type {
  TrunkChannelContext,
  TrunkLinkTerminationCause,
  TrunkTerminalConsumer
} from "./trunk-client.js";
import { MAX_CREDIT_WINDOW_BYTES, type CreditAvailability } from "./trunk-credit.js";
import type {
  TermExit,
  TermOpen,
  TermOpened,
  TrunkConversationRecord,
  TrunkTerminalRecord
} from "./types.js";

export const TERMINAL_BRIDGE_DEFAULT_READ_TIMEOUT_MS = 30_000 as const;
export const TERMINAL_BRIDGE_SHARE_CHECK_INTERVAL_MS = 250 as const;
/** Below the 10 s the page waits. Past it, the kept output is sent instead. */
export const TERMINAL_BRIDGE_SCREEN_TIMEOUT_MS = 8_000 as const;
/** The lines above come with the screen only if both are ready, at the same number, by then. */
export const TERMINAL_BRIDGE_ABOVE_TIMEOUT_MS = 500 as const;
export const TERMINAL_BRIDGE_ABOVE_TRIES = 8 as const;
/** The largest page of history the host gives. */
export const TERMINAL_BRIDGE_ABOVE_LINES = 1_000 as const;
const SCREEN_RESET = "\x18\x1bc\x1b[?2026h";
const MAX_SCREEN_BYTES = 512 * 1024;
const MIN_SCREEN_SEQ = 3;
const GAP_PROBE_MS = 150;

export interface NativeObserverSessionState {
  readonly id: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly pid?: number;
  readonly startedAt?: number;
  readonly cols?: number;
  readonly rows?: number;
  readonly status: string;
  readonly latestSeq: number;
  readonly exit: { readonly exitCode: number; readonly signal?: number } | null;
  readonly stopSignal: string | null;
  readonly controlled: boolean;
  readonly holderKind?: "none" | "human" | "automation" | "remote";
  readonly controllerEpoch?: number;
  readonly lastHumanActivityAt?: number | null;
  readonly writeIfSeq?: 1;
}

export interface NativeObserverAttachment {
  readonly role: string;
  readonly id: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly controllerEpoch: number;
}

export interface NativeObserverReplay {
  readonly generation: string;
  readonly incarnation: string;
  readonly chunks: ReadonlyArray<{ readonly seq: number; readonly data: string }>;
  readonly gap: { readonly fromSeq: number; readonly toSeq: number } | null;
  readonly latestSeq: number;
  readonly terminalModePrefix?: string;
  readonly state?: NativeObserverSessionState;
}

export interface NativeObserverScreen {
  readonly generation: string;
  readonly incarnation: string;
  readonly latestSeq: number;
  readonly frame: ScreenFrame;
  readonly state?: NativeObserverSessionState;
}

type NativeHistory = HistoryPage & {
  readonly incarnation: string;
  readonly generation?: string;
  readonly cols?: number;
  readonly rows?: number;
};

type PresentScreen = NativeObserverReplay & { readonly filled: boolean };

export interface NativeTerminalObserverClient {
  attachObserver(id: string): Promise<NativeObserverAttachment>;
  state(id: string): Promise<NativeObserverSessionState>;
  readOutput(id: string, afterSeq: number, timeoutMs?: number): Promise<NativeObserverReplay>;
  /** Optional read-only calls. Older hosts only support retained replay. */
  snapshot?(id: string, timeoutMs?: number): Promise<NativeObserverScreen>;
  readonly writeIfSeq?: (...args: never[]) => unknown;
  readHistory?(id: string, options: { readonly count: number }, timeoutMs?: number): Promise<NativeHistory>;
  close(): void;
}

export interface TerminalBridgeClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TerminalBridgeAuditEvent {
  readonly kind: string;
  readonly ch: number;
  readonly sid: string;
  readonly code?: string;
  readonly at: number;
}

export interface TerminalBridgeOptions {
  readonly readCaptureEvidence?: (target: ResolvedOpenTarget) => readonly CaptureEvidence[] | Promise<readonly CaptureEvidence[]>;
  readonly catalogue: Pick<
    CatalogueProjector,
    "resolveOpen" | "withShareAllowed" | "onUnavailable"
  > & Partial<Pick<CatalogueProjector, "withLiveChatAllowed" | "conversationAllowed" | "conversationHandoff" | "answersAllowed" | "captureBindingAllowed" | "captureInstalled">>;
  readonly clock?: TerminalBridgeClock;
  readonly rangeIndex?: CoalescedRangeIndex;
  readonly connectNativeClient?: (
    socketPath: string,
    options?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
  ) => Promise<NativeTerminalObserverClient>;
  readonly readTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly coalesceMs?: number;
  readonly onAudit?: (event: TerminalBridgeAuditEvent) => void;
  readonly input?: TerminalInputModule;
  /** Sends the conversation of a shared session. Absent: a watch is left unanswered. */
  readonly conversation?: ConversationModule;
  readonly fileStore?: SessionFileStore;
  /**
   * The agent's own closure, asked before a channel opens and told about every
   * one that does.
   *
   * The opt-in store is the authorization, but an `off` typed in another
   * terminal removes that entry and then waits for THIS agent to acknowledge the
   * local cleanup. Until `createShareRevocationController` ran inside the
   * running agent, no production path ever answered, so every `off` against a
   * live worker ended `committed-cleanup-unconfirmed` and latched the
   * workstation closed -- the refusal the lh* suites read as "the session is
   * gone". The bridge is the one place that knows both the `sid` of a channel
   * and whether it is open, so it is where the closure lands.
   */
  readonly shareRevocation?: Pick<ShareRevocationController, "gateTerm" | "revokeLocal">;
}

export interface TerminalBridge extends TrunkTerminalConsumer {
  captureCapabilities(watch: CaptureWatch): Promise<CaptureProjection | null>;
  readonly rangeIndex: CoalescedRangeIndex;
  activeChannelCount(): number;
  /**
   * Apply this agent's own closure for `sid`: abort its channels the way an
   * exclusion does (`err(excluded)` plus `term.close` when one was opened) and
   * answer the channels it closed. `createShareRevocationController` is the
   * caller; nothing else may close channels behind the bridge's back.
   */
  revokeLocal(sid: string, current?: StoredShareOptInEntry): readonly number[];
  /**
   * Recheck every open channel now and close the refused ones with their
   * notice (`err` plus `term.close`). The trunk client calls this before
   * cutting its own link on a disabled stop, so the notice still leaves.
   */
  closeWithdrawnChannels(): void;
  /** The channels currently open for `sid`, for the closure record. */
  openChannels(sid: string): readonly number[];
  /** Includes readers parked during a socket change. */
  servedSids(): readonly string[];
  /**
   * H7 (ruling Q6): where the trunk client registers the recovery it runs when
   * the terminal input detects a clock discontinuity. The bridge is the object
   * both sides already share, so the callback travels through it rather than
   * through a second wiring path that could be forgotten.
   */
  onClockDiscontinuity(
    listener: ((info: { readonly reason: "clock-jump" | "clock-uncertain" }) => void) | null
  ): void;
  /**
   * H9 (ruling Q7 step 2): release every lease this agent still holds and wait,
   * within `budgetMs`, for the host to confirm -- while the channels are still
   * open, so the final `term.ctl.state` travels on a live trunk.
   */
  releaseAllLeases(budgetMs: number): Promise<TerminalLeaseReleaseReport>;
  dispose(): void;
}

const DEFAULT_CLOCK: TerminalBridgeClock = {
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

const VALID_HOLDER_KINDS = new Set(["none", "human", "automation", "remote"]);

function isSafeNonNegInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function isSafePosInt(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
}

interface ValidatedLh04State {
  readonly cols: number;
  readonly rows: number;
  readonly holderKind: "none" | "human" | "automation" | "remote";
  readonly latestSeq: number;
  readonly status: string;
  readonly generation: string;
  readonly incarnation: string;
  readonly controllerEpoch?: number;
  readonly exit: { readonly exitCode: number; readonly signal?: number } | null;
}

function validateLh04State(state: NativeObserverSessionState | undefined | null): ValidatedLh04State | null {
  if (!state || typeof state !== "object") return null;
  if (!isSafePosInt(state.cols) || !isSafePosInt(state.rows)) return null;
  if (typeof state.holderKind !== "string" || !VALID_HOLDER_KINDS.has(state.holderKind)) return null;
  if (!isSafeNonNegInt(state.latestSeq)) return null;
  if (typeof state.status !== "string" || state.status.length === 0) return null;
  if (typeof state.generation !== "string" || state.generation.length === 0) return null;
  if (typeof state.incarnation !== "string" || state.incarnation.length === 0) return null;
  return {
    cols: state.cols,
    rows: state.rows,
    holderKind: state.holderKind,
    latestSeq: state.latestSeq,
    status: state.status,
    generation: state.generation,
    incarnation: state.incarnation,
    ...(isSafeNonNegInt(state.controllerEpoch) ? { controllerEpoch: state.controllerEpoch } : {}),
    exit: state.exit ?? null
  };
}

function hasUsableCredit(avail: CreditAvailability): boolean {
  return avail.records >= 1 && avail.bytes > 0;
}

/**
 * Default observer client over the injected runtime loader (P13/F2):
 * the peer loads in host scope, never by name from here.
 */
export async function defaultConnectNativeObserverClient(
  socketPath: string,
  options?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
): Promise<NativeTerminalObserverClient> {
  const runtime = (await loadH2aRuntime()) as {
    NativeTerminalClient?: {
      connect(
        socketPath: string,
        opts?: { readonly connectTimeoutMs?: number; readonly requestTimeoutMs?: number }
      ): Promise<NativeTerminalObserverClient>;
    };
  };
  if (!runtime.NativeTerminalClient) {
    throw new Error("runtime NativeTerminalClient is unavailable");
  }
  return runtime.NativeTerminalClient.connect(socketPath, options);
}

interface ChannelState {
  readonly ch: number;
  readonly sid: string;
  readonly open: TermOpen;
  readonly ctx: TrunkChannelContext;
  closed: boolean;
  openedSent: boolean;
  attachedToInput: boolean;
  /** Input waits for the last segment at this head. Null while choosing a repair. */
  inputAfterSeq: number | null;
  lastBurstOutputAt?: number;
  gapProbe?: { seq: number; unchanged: boolean };
  exitSent: boolean;
  readInFlight: boolean;
  capture?: { threadId: string; originAgentSessionId: string; hostKind: string };
  pid?: number;
  cliHost?: Cli | null;
  conversationRoot?: Root | null;
  files?: { key: symbol; queued: number; cancelled: number; upload?: string; finished?: string; chain: Promise<void> };
  startedAt?: number;
  nativeId?: string;
  socketPath?: string;
  generation?: string;
  incarnation?: string;
  client: NativeTerminalObserverClient | null;
  cancelScreenRead?: () => void;
  exitAfterScreen?: NativeObserverSessionState["exit"];
  assembler: TerminalOutputAssembler | null;
  /** Last observed geometry and the last native chunk observed at that size. */
  geometry?: { cols: number; rows: number; through: number };
  pendingSize?: ChannelState["geometry"];
  pollTimer: unknown;
  coalesceTimer: unknown;
  lastShareCheckAtMs: number;
}

/**
 * REVUE PR #691 P1-2: the frame the channel was opened under, as the
 * `withShareAllowed` gate wants it. The channel's own revision is what makes
 * an `off`/`on` invalidate it: a revision minted after the open no longer
 * matches, and `withShareGateDecision` answers `stale-share-revision` without
 * waiting for the poll tick.
 */
function shareFrame(open: TermOpen): { readonly shareRevision?: string } {
  return open.shareRevision !== undefined ? { shareRevision: open.shareRevision } : {};
}

function errorAddress({ sid, generation, incarnation }: ChannelState) {
  return generation && incarnation ? { sid, generation, incarnation } : { sid };
}

/** Reset, scroll the last lines that fit above the grid, then paint the frame. */
function withLinesAbove(above: NativeHistory | undefined, rows: number, screen: string) {
  const only = SCREEN_RESET + screen;
  if (!above || !Array.isArray(above.lines) || !isSafeNonNegInt(above.from) ||
      above.from + above.lines.length !== above.total) return { data: only, complete: false };
  // Charge the reset, CRLFs and scrolling too. History never adds another credit window.
  let room = MAX_CREDIT_WINDOW_BYTES - Buffer.byteLength(only) - (rows - 1);
  const lines = above.lines;
  let from = lines.length;
  while (from > 0 && lines.length - from < TERMINAL_BRIDGE_ABOVE_LINES) {
    const line = lines[from - 1];
    if (typeof line !== "string" || (room -= Buffer.byteLength(line) + 2) < 0) break;
    from--;
  }
  const data = from === lines.length ? only
    : SCREEN_RESET + lines.slice(from).join("\r\n") + "\r\n" + "\n".repeat(rows - 1) + screen;
  return { data, complete: lines.length - from === Math.min(above.total, TERMINAL_BRIDGE_ABOVE_LINES) };
}

export function createTerminalBridge(options: TerminalBridgeOptions): TerminalBridge {
  const catalogue = options.catalogue;
  const clock = options.clock ?? DEFAULT_CLOCK;
  const rangeIndex = options.rangeIndex ?? new CoalescedRangeIndex();
  const connectNativeClient = options.connectNativeClient ?? defaultConnectNativeObserverClient;
  const readTimeoutMs = options.readTimeoutMs ?? TERMINAL_BRIDGE_DEFAULT_READ_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? TERMINAL_OUTPUT_POLL_INTERVAL_MS;
  const coalesceMs = options.coalesceMs ?? TERMINAL_OUTPUT_COALESCE_MS;
  const onAudit = options.onAudit;
  const input = options.input;
  const conversation = options.conversation;
  const fileStore = options.fileStore;
  const shareRevocation = options.shareRevocation;

  const channels = new Map<number, ChannelState>();
  let disposed = false;

  const unsubscribeUnavailable = catalogue.onUnavailable((ev: CatalogueUnavailableEvent) => {
    if (disposed) return;
    // The first poll after reconnect can see an exit before a channel reopens.
    if (ev.reason === "exit" && ev.generation && ev.incarnation) {
      input?.onSuspendedExit?.(ev.sid, ev.generation, ev.incarnation);
    }
    if (ev.reason === "exit" || ev.reason === "excluded") {
      fileStore?.withdraw(ev.sid, undefined, ev.generation, ev.incarnation);
    }
    for (const chState of [...channels.values()]) {
      if (chState.closed || chState.sid !== ev.sid) continue;
      if (ev.reason === "excluded" || ev.reason === "catalogue-stale") {
        abortChannelWithErr(chState, ev.reason, false, chState.openedSent);
        continue;
      }
      if (ev.reason === "exit") {
        if (
          chState.generation !== undefined &&
          ev.generation !== undefined &&
          chState.incarnation !== undefined &&
          ev.incarnation !== undefined &&
          (ev.generation !== chState.generation || ev.incarnation !== chState.incarnation)
        ) {
          continue;
        }
        if (chState.openedSent) {
          // The catalogue removes the identity as soon as this callback returns.
          pumpSend(chState, true);
          emitExitOnceAndClose(chState, ev.exit ?? null);
        } else {
          abortChannelWithErr(chState, "not-operable", false, false);
        }
      }
    }
  });

  function audit(kind: string, chState: ChannelState, code?: string): void {
    onAudit?.({
      kind,
      ch: chState.ch,
      sid: chState.sid,
      ...(code !== undefined ? { code } : {}),
      at: clock.now()
    });
  }

  function clearChannelTimers(chState: ChannelState): void {
    if (chState.pollTimer !== null) {
      clock.clearTimeout(chState.pollTimer);
      chState.pollTimer = null;
    }
    if (chState.coalesceTimer !== null) {
      clock.clearTimeout(chState.coalesceTimer);
      chState.coalesceTimer = null;
    }
  }

  function teardownChannelLocal(chState: ChannelState, reason: TerminalChannelCloseReason): void {
    if (chState.closed) return;
    chState.closed = true;
    if (chState.files) fileStore?.drop(chState.files.key);
    chState.cancelScreenRead?.();
    if (chState.attachedToInput) {
      input?.onChannelClose(chState.ch, reason);
    }
    conversation?.detach(chState.ch, reason === "link" || reason === "peer-close" || reason === "error");
    if (channels.get(chState.ch) === chState) {
      channels.delete(chState.ch);
    }
    clearChannelTimers(chState);
    if (chState.client) {
      try {
        chState.client.close();
      } catch {
        // ignore
      }
      chState.client = null;
    }
  }

  function attachChannelToInput(chState: ChannelState): void {
    if (chState.attachedToInput || chState.closed || !input) return;
    if (!chState.nativeId || !chState.socketPath || !chState.generation || !chState.incarnation) return;
    chState.attachedToInput = true;
    input.attachChannel({
      ch: chState.ch,
      outputBoundary: () => !chState.closed && chState.inputAfterSeq !== null &&
        chState.assembler!.lastSentSeq >= chState.inputAfterSeq ? chState.inputAfterSeq : null,
      sid: chState.sid,
      cliHost: chState.cliHost,
      nativeId: chState.nativeId,
      socketPath: chState.socketPath,
      generation: chState.generation,
      incarnation: chState.incarnation,
      pid: chState.pid,
      startedAt: chState.startedAt,
      ...(chState.open.shareRevision !== undefined
        ? { shareRevision: chState.open.shareRevision }
        : {}),
      ctx: chState.ctx
    });
  }

  function conversationFiles(channel: ChannelState, shareRevision: string, generation: string, incarnation: string): ConversationFiles {
    const { ch, sid, cliHost, ctx } = channel;
    const types = sessionAttachmentTypes(cliHost);
    const queue = channel.files ??= { key: Symbol(), queued: 0, cancelled: 0, chain: Promise.resolve() };
    const current = () => !disposed && !channel.closed && channels.get(ch) === channel;
    const offer = (): SessionFilesOption | undefined => {
      if (!current() || !input || !cliHost || !types || !fileStore?.ready(shareRevision) ||
          !catalogue.withLiveChatAllowed?.(sid, shareRevision, () => {}, cliHost).allowed) return;
      return { types, maxFiles: SESSION_FILE_MAX_COUNT, maxBytes: SESSION_FILE_MAX_BYTES };
    };
    const send = (reply: SessionFileReply) => ctx.sendMeasured({ t: "x-sx-file", ch, ...reply }, current);
    return {
      offer,
      receive(record, offered, controlAllowed) {
        const { upload } = record;
        const finish = () => {
          queue.finished = upload;
          queue.cancelled++;
        };
        if (record.kind === "drop") {
          if (queue.upload === upload) finish();
          fileStore?.drop(queue.key, upload);
          return;
        }
        if (record.n !== 0 && queue.finished === upload) return;
        if (!offered || !fileStore || !types || !cliHost || !input) {
          send({ kind: "refused", upload, reason: "file-type" });
          return;
        }
        if (!controlAllowed || ctx.fileControlAllowed?.() === false) {
          if (queue.upload === upload) finish();
          fileStore.drop(queue.key, upload);
          send({ kind: "refused", upload, reason: "not-controller" });
          return;
        }
        if (queue.queued >= 16 || (queue.queued > 0 && queue.upload !== upload)) {
          if (queue.upload === upload) finish();
          fileStore.drop(queue.key, upload);
          send({ kind: "refused", upload, reason: "file-cut" });
          return;
        }
        queue.queued++;
        queue.upload = upload;
        if (record.n === 0 && queue.finished === upload) queue.finished = undefined;
        const cancelled = queue.cancelled;
        const active = () => current() && queue.cancelled === cancelled;
        queue.chain = queue.chain.then(async () => {
          if (!active()) return;
          const first = record.n === 0 && "size" in record ? record : fileStore.grant(queue.key, upload);
          if (!first) {
            finish();
            send({ kind: "refused", upload, reason: "file-cut" });
            return;
          }
          const { epoch, grantExpiresAtMs } = first;
          let liveControl = true;
          const authorized = await input.withChatLease(ch, {
            sid, epoch, grantExpiresAtMs, operation: "sx.input", fileTool: cliHost,
          }, () => {
            if (!active()) return;
            liveControl = ctx.fileControlAllowed?.() !== false;
            if (!liveControl) return;
            for (const reply of fileStore.piece(queue.key, { sid, shareRevision, generation, incarnation, epoch }, record, types)) {
              if (reply.kind !== "got") finish();
              send(reply);
            }
          });
          if ((!authorized || !liveControl) && active()) {
            finish();
            fileStore.drop(queue.key, upload);
            const allowed = catalogue.withShareAllowed(sid, () => {}, { shareRevision }).allowed;
            send({ kind: "refused", upload, reason: allowed ? "not-controller" : "excluded" });
          }
        }).catch(() => {
          if (!active()) return;
          finish();
          fileStore.drop(queue.key, upload);
          send({ kind: "refused", upload, reason: "file-cut" });
        }).finally(() => { queue.queued--; });
      },
    };
  }

  function abortChannelWithErr(
    chState: ChannelState,
    code: string,
    retryable: boolean,
    sendTermClose: boolean
  ): void {
    if (chState.closed) return;
    const wasOpened = sendTermClose;
    teardownChannelLocal(chState, code === "excluded" ? "excluded" : "error");
    audit("channel-error", chState, code);
    chState.ctx.sendControl({ t: "err", ...errorAddress(chState), code, retryable: retryable || code === "catalogue-stale" });
    if (wasOpened) {
      chState.ctx.sendControl({ t: "term.close", sid: chState.sid });
    }
    chState.ctx.close();
  }

  function emitExitOnceAndClose(
    chState: ChannelState,
    exit: { readonly exitCode: number; readonly signal?: number } | null
  ): void {
    if (chState.closed || chState.exitSent) {
      teardownChannelLocal(chState, "exit");
      chState.ctx.close();
      return;
    }
    chState.exitSent = true;
    const incarnation = chState.incarnation ?? "";
    const sid = chState.sid;
    const exitRecord: Omit<TermExit, "v" | "ch" | "s"> = {
      t: "term.exit",
      sid,
      incarnation,
      ...(exit && typeof exit.exitCode === "number" ? { exitCode: exit.exitCode } : {}),
      ...(exit && typeof exit.signal === "number" ? { signal: exit.signal } : {})
    };
    const shareRes = catalogue.withShareAllowed(
      sid,
      () => {
        if (!chState.closed) {
          chState.ctx.sendControl(exitRecord);
        }
      },
      shareFrame(chState.open)
    );
    if (!shareRes.allowed) {
      abortChannelWithErr(chState, shareRes.reason, false, chState.openedSent);
      return;
    }
    if (chState.generation !== undefined && chState.incarnation !== undefined) {
      rangeIndex.deleteIncarnation(sid, chState.generation, chState.incarnation);
    }
    teardownChannelLocal(chState, "exit");
    chState.ctx.close();
    audit("channel-exit", chState);
  }

  function buildTermOpened(
    chState: ChannelState,
    state: ValidatedLh04State,
    gap: { readonly fromSeq: number; readonly toSeq: number } | null,
    modePrefix?: string
  ): Omit<TermOpened, "v" | "t" | "ch" | "s"> {
    return {
      sid: chState.sid,
      generation: state.generation,
      incarnation: state.incarnation,
      status: state.status,
      latestSeq: state.latestSeq,
      gap,
      ...(modePrefix !== undefined && modePrefix.length > 0 ? { modePrefix } : {}),
      ...(state.controllerEpoch !== undefined ? { controllerEpoch: state.controllerEpoch } : {}),
      holderKind: state.holderKind,
      size: { cols: state.cols, rows: state.rows }
    };
  }

  function scheduleCoalesceFlush(chState: ChannelState): void {
    if (chState.closed || !chState.assembler) return;
    const delayMs = chState.assembler.pendingDelayMs(clock.now());
    if (delayMs === null) {
      if (chState.coalesceTimer !== null) {
        clock.clearTimeout(chState.coalesceTimer);
        chState.coalesceTimer = null;
      }
      return;
    }
    if (chState.coalesceTimer !== null) return;
    chState.coalesceTimer = clock.setTimeout(() => {
      chState.coalesceTimer = null;
      if (chState.closed) return;
      pumpSend(chState, false);
      if (!chState.closed && hasUsableCredit(chState.ctx.availableOutput())) {
        schedulePoll(chState);
      }
    }, delayMs);
  }

  function schedulePoll(chState: ChannelState): void {
    if (chState.closed || chState.readInFlight || chState.pollTimer !== null) return;
    if (!hasUsableCredit(chState.ctx.availableOutput())) return;
    chState.pollTimer = clock.setTimeout(() => {
      chState.pollTimer = null;
      if (chState.closed) return;
      void performReadAndEmit(chState);
    }, chState.gapProbe ? GAP_PROBE_MS : pollIntervalMs);
  }

  // The first live eviction repaints immediately. On another, discard the
  // stale ring and sample only the head until it settles, even with eager
  // credit. Two quiet intervals cover even bursts arriving four times a second.
  function waitForQuiet(channel: ChannelState, seq: number, unchanged = false): "poll" {
    channel.gapProbe = { seq, unchanged };
    return "poll";
  }

  function pauseForCredit(chState: ChannelState): void {
    clearChannelTimers(chState);
    chState.assembler?.releaseBufferForCreditPause();
  }

  function announceSize(chState: ChannelState): boolean {
    const size = chState.pendingSize;
    if (!size) return true;
    let sent = false;
    const gate = catalogue.withShareAllowed(chState.sid, () => {
      if (!chState.closed) sent = chState.ctx.sendControl({
        t: "x-term-size", sid: chState.sid, incarnation: chState.incarnation,
        size: { cols: size.cols, rows: size.rows }
      });
    }, shareFrame(chState.open));
    if (!gate.allowed) abortChannelWithErr(chState, gate.reason, false, true);
    if (chState.closed) return false;
    if (!sent) {
      // Keep only the batch boundary. Reread its output after the notice
      // succeeds, even if the native terminal has changed size again.
      pauseForCredit(chState);
      return false;
    }
    chState.geometry = size;
    chState.pendingSize = undefined;
    return true;
  }

  function pumpSend(chState: ChannelState, flushTail: boolean): boolean {
    if (chState.closed || !chState.assembler) return false;
    const assembler = chState.assembler;

    for (;;) {
      if (chState.closed) return false;
      const avail = chState.ctx.availableOutput();
      if (!hasUsableCredit(avail)) {
        if (!flushTail) {
          pauseForCredit(chState);
        }
        return false;
      }
      const proposal = assembler.peekNextProposal({
        nowMs: clock.now(),
        flushTail
      });
      if (!proposal) {
        if (!flushTail && assembler.hasPendingData()) {
          scheduleCoalesceFlush(chState);
        }
        return true;
      }
      if (avail.records < 1 || avail.bytes < proposal.rawBytes) {
        // Record is indivisible; wait for credit increase before emitting.
        if (!flushTail) {
          pauseForCredit(chState);
        }
        return false;
      }

      let sendStatus: "sent" | "no-credit" | "closed" = "closed";
      const shareRes = catalogue.withShareAllowed(chState.sid, () => {
        if (chState.closed) {
          sendStatus = "closed";
          return;
        }
        sendStatus = chState.ctx.trySendOutput(
          proposal.record as unknown as Record<string, unknown>,
          proposal.rawBytes
        );
      }, shareFrame(chState.open));

      if (!shareRes.allowed) {
        abortChannelWithErr(chState, shareRes.reason, false, chState.openedSent);
        return false;
      }
      if (sendStatus === "closed") {
        teardownChannelLocal(chState, "link");
        return false;
      }
      if (sendStatus === "no-credit") {
        if (!flushTail) {
          pauseForCredit(chState);
        }
        return false;
      }
      assembler.consumeNextProposal(proposal);
    }
  }

  async function handleReadFailure(chState: ChannelState): Promise<void> {
    if (chState.closed || !chState.client || !chState.nativeId) return;
    let st: NativeObserverSessionState;
    try {
      st = await chState.client.state(chState.nativeId);
    } catch {
      if (!chState.closed) {
        abortChannelWithErr(chState, "host-unavailable", true, chState.openedSent);
      }
      return;
    }
    if (chState.closed) return;

    if (st.generation !== chState.generation || st.incarnation !== chState.incarnation) {
      if (chState.openedSent) {
        emitExitOnceAndClose(chState, null);
      } else {
        abortChannelWithErr(chState, "not-operable", false, false);
      }
      return;
    }
    if (st.status === "exited") {
      if (chState.openedSent) {
        pumpSend(chState, true);
        emitExitOnceAndClose(chState, st.exit);
      } else {
        abortChannelWithErr(chState, "not-operable", false, false);
      }
      return;
    }
    if (chState.assembler && chState.assembler.nextReadAfterSeq > st.latestSeq) {
      abortChannelWithErr(chState, "resume-unavailable", false, chState.openedSent);
      return;
    }
    abortChannelWithErr(chState, "host-unavailable", true, chState.openedSent);
  }

  /** Enforce the budget even if the host ignores its timeout. A late reply has no side effects. */
  async function readUntil<T>(channel: ChannelState, deadline: number, read: (ms: number) => Promise<T>) {
    const ms = Math.ceil(deadline - clock.now());
    if (channel.closed || ms <= 0 || ms > TERMINAL_BRIDGE_SCREEN_TIMEOUT_MS) return undefined;
    let timer: unknown;
    const cancelled = new Promise<undefined>(resolve => {
      channel.cancelScreenRead = () => resolve(undefined);
      timer = clock.setTimeout(channel.cancelScreenRead, ms);
    });
    try {
      const answer = await Promise.race([read(ms), cancelled]);
      return clock.now() < deadline ? answer : undefined;
    } catch {
      return undefined;
    } finally {
      clock.clearTimeout(timer);
      channel.cancelScreenRead = undefined;
    }
  }

  /** Live repairs need only the grid. Never chase a moving history page during a flood. */
  async function presentScreen(
    channel: ChannelState, initial: ValidatedLh04State, repairFloor?: number
  ): Promise<PresentScreen | undefined> {
    const { client, nativeId, open } = channel;
    if (!client?.snapshot || !nativeId) return undefined;
    const start = clock.now();
    const linesUntil = start + TERMINAL_BRIDGE_ABOVE_TIMEOUT_MS;
    const screenUntil = start + TERMINAL_BRIDGE_SCREEN_TIMEOUT_MS;
    let width = initial.cols;
    let best: PresentScreen | undefined;
    for (let tries = 0; tries < TERMINAL_BRIDGE_ABOVE_TRIES; tries++) {
      const above = repairFloor === undefined && client.readHistory && await readUntil(channel, linesUntil,
        ms => client.readHistory!(nativeId, { count: TERMINAL_BRIDGE_ABOVE_LINES }, ms));
      if (best && !above) return best;
      const shot: NativeObserverScreen | undefined = await readUntil(channel,
        best ? linesUntil : screenUntil, ms => client.snapshot!(nativeId, ms));
      if (!shot || channel.closed) return best;
      const state: NativeObserverSessionState | undefined = shot.state;
      if (shot.generation !== channel.generation || shot.incarnation !== channel.incarnation ||
          !state || state.id !== nativeId || state.generation !== shot.generation || state.incarnation !== shot.incarnation ||
          state.pid !== channel.pid || state.startedAt !== channel.startedAt || !validateLh04State(state)) return best;
      let paint;
      try { paint = boundedTerminalPaint(shot); } catch { return best; }
      // A retry can improve history alignment, but cannot invalidate or rewind a good screen.
      if (!paint || paint.seq < Math.max(initial.latestSeq, repairFloor ?? open.afterSeq ?? 0, best?.latestSeq ?? 0) ||
          paint.seq > state.latestSeq || Buffer.byteLength(SCREEN_RESET + paint.data) > MAX_SCREEN_BYTES) return best;

      // The host samples state after the frame. Only the frame fixes K and the grid at K.
      const { seq, cols, rows } = paint;
      const current = repairFloor === undefined && seq === open.afterSeq;
      if (current && open.receivedSegBytes > 0) return best;
      const aligned = above && above.seq === seq && (above.cols ?? width) === cols;
      const lines = aligned && above.incarnation === shot.incarnation &&
        (above.generation === undefined || above.generation === shot.generation) ? above : undefined;
      // Even a contiguous resume needs a reset marker. A cut after term.opened
      // must leave the peer at K-1 until it can apply the screen at K.
      const gap = repairFloor !== undefined ? { fromSeq: seq - 1, toSeq: seq - 1 }
        : open.afterSeq === null || current ? null
        : { fromSeq: Math.min(open.afterSeq + 1, seq - 1), toSeq: seq - 1 };
      const replacement = current ? undefined : withLinesAbove(lines, rows, paint.data);
      const filled = !!gap && !!replacement?.complete && !!lines && (lines.rows ?? rows) === rows &&
        initial.cols === cols && initial.rows === rows && state.cols === cols && state.rows === rows;
      best = {
        generation: shot.generation, incarnation: shot.incarnation, latestSeq: seq, gap, filled,
        chunks: replacement ? [{ seq, data: replacement.data }] : [],
        // An exit sampled after K+1 still has retained output to deliver.
        state: { ...state, latestSeq: seq, cols, rows,
          status: state.status === "exited" && state.latestSeq > seq
            ? (initial.status === "exited" ? "stopping" : initial.status) : state.status }
      };
      if (current || !above || aligned || clock.now() >= linesUntil) break;
      width = cols;
    }
    return best;
  }

  async function performReadAndEmit(chState: ChannelState, screen?: PresentScreen): Promise<void> {
    if (chState.closed || chState.readInFlight) return;
    chState.readInFlight = true;
    let next: "poll" | void;
    try {
      next = await dispatchNextBatch(chState, screen);
    } catch {
      // A malformed replay may throw after the host read, even midway through a reset.
      abortChannelWithErr(chState, "host-unavailable", true, chState.openedSent);
      return;
    } finally {
      chState.readInFlight = false;
    }
    if (next === "poll") schedulePoll(chState);
  }

  async function dispatchNextBatch(chState: ChannelState, screen?: PresentScreen): Promise<"poll" | void> {
    if (!chState.client || !chState.nativeId || !chState.assembler) return;
    const nowMs = clock.now();
    if (chState.openedSent && nowMs - chState.lastShareCheckAtMs >= TERMINAL_BRIDGE_SHARE_CHECK_INTERVAL_MS) {
      chState.lastShareCheckAtMs = nowMs;
      const shareRes = catalogue.withShareAllowed(chState.sid, () => {}, shareFrame(chState.open));
      if (!shareRes.allowed) {
        abortChannelWithErr(chState, shareRes.reason, false, chState.openedSent);
        return;
      }
    }
    // The initial replay validates resume and gap metadata for term.opened.
    // Only pumpSend may emit its output, and it still requires credit.
    if (chState.openedSent && !hasUsableCredit(chState.ctx.availableOutput())) {
      pauseForCredit(chState);
      return;
    }

    if (!announceSize(chState)) return "poll";
    let replay: NativeObserverReplay;
    try {
      const probe = chState.gapProbe;
      if (probe) {
        const state = await chState.client.state(chState.nativeId);
        if (chState.closed) return;
        if (state.generation !== chState.generation || state.incarnation !== chState.incarnation) {
          return emitExitOnceAndClose(chState, null);
        }
        const unchanged = state.latestSeq === probe.seq;
        if (state.status !== "exited" && !(unchanged && probe.unchanged)) {
          return waitForQuiet(chState, state.latestSeq, unchanged);
        }
        chState.gapProbe = undefined;
        chState.lastBurstOutputAt = undefined;
      }
      replay = screen ?? await chState.client.readOutput(
        chState.nativeId,
        chState.assembler.nextReadAfterSeq,
        readTimeoutMs
      );
    } catch {
      await handleReadFailure(chState);
      return;
    }
    if (chState.closed) return;

    if (chState.openedSent && replay.gap !== null) {
      chState.inputAfterSeq = null;
      clearChannelTimers(chState);
    }
    let rawState = replay.state;
    if (!rawState) {
      try {
        rawState = await chState.client.state(chState.nativeId);
      } catch {
        if (!chState.closed) {
          abortChannelWithErr(chState, "host-unavailable", true, chState.openedSent);
        }
        return;
      }
      if (chState.closed) return;
    }

    const initial = validateLh04State(rawState);
    if (!initial) {
      abortChannelWithErr(chState, "host-upgrade-required", false, chState.openedSent);
      return;
    }

    // Incarnation / generation change proves old incarnation ended.
    if (
      replay.generation !== chState.generation ||
      replay.incarnation !== chState.incarnation ||
      initial.generation !== chState.generation ||
      initial.incarnation !== chState.incarnation
    ) {
      if (chState.openedSent) {
        pumpSend(chState, true);
        emitExitOnceAndClose(chState, null);
      } else {
        abortChannelWithErr(chState, "not-operable", false, false);
      }
      return;
    }

    if (!chState.openedSent && chState.open.receivedSegBytes > 0 && !screen &&
        (replay.gap !== null || !chState.assembler.validateResumeFirstChunk(replay.chunks[0]))) {
      abortChannelWithErr(chState, "resume-unavailable", false, false);
      return;
    }
    if (!screen && replay.gap) {
      // The K-1 reset marker cannot prune another reader's coalesced ranges.
      rangeIndex.pruneBefore(chState.sid, initial.generation, initial.incarnation, replay.gap.toSeq + 1);
    }
    // A credit pause can span the whole quiet interval without an empty poll.
    if (chState.lastBurstOutputAt !== undefined && clock.now() - chState.lastBurstOutputAt >= 2 * GAP_PROBE_MS) {
      chState.lastBurstOutputAt = undefined;
    }
    if (chState.openedSent && replay.gap !== null) {
      // Only a gap in this incarnation supersedes its pending tail.
      const after = chState.assembler.lastSentSeq;
      chState.assembler.resetForGap(after);
      if (chState.lastBurstOutputAt !== undefined && initial.status !== "exited") {
        return waitForQuiet(chState, initial.latestSeq);
      }
      screen = await presentScreen(chState, initial, Math.max(
        MIN_SCREEN_SEQ, after + 1, replay.latestSeq, replay.gap.toSeq, replay.chunks.at(-1)?.seq ?? 0
      ));
      if (chState.closed) return;
      if (screen) replay = screen;
      chState.lastBurstOutputAt = clock.now();
    } else if (chState.lastBurstOutputAt !== undefined && initial.latestSeq > chState.assembler.lastSentSeq) {
      chState.lastBurstOutputAt = clock.now();
    }
    const validState = screen ? validateLh04State(screen.state)! : initial;
    if (!chState.openedSent || replay.gap !== null) {
      if (replay.gap || screen) chState.inputAfterSeq = validState.latestSeq;
      if (replay.gap !== null) chState.assembler.resetForGap(replay.gap.toSeq);

      let opened = false;
      const shareRes = catalogue.withShareAllowed(chState.sid, () => {
        if (chState.closed) return;
        if (replay.gap !== null) {
          const sent = chState.ctx.sendControl({
            t: "term.gap",
            sid: chState.sid,
            fromSeq: replay.gap.fromSeq,
            toSeq: replay.gap.toSeq,
            ...(screen?.filled ? { filled: true } : {})
          });
          if (!sent || chState.closed) return;
        }
        opened = chState.ctx.sendControl({
          t: "term.opened",
          ...buildTermOpened(chState, validState, replay.gap, replay.terminalModePrefix)
        });
      }, shareFrame(chState.open));
      if (!shareRes.allowed) {
        abortChannelWithErr(chState, shareRes.reason, false, chState.openedSent);
        return;
      }
      if (chState.closed) return;
      if (!opened) {
        teardownChannelLocal(chState, "link");
        chState.ctx.close();
        return;
      }
      chState.openedSent = true;
      chState.lastShareCheckAtMs = clock.now();
      attachChannelToInput(chState);
    }

    // A native replay gives one size for the batch. A gap already supplied it
    // in term.opened. Otherwise finish old output (including a partially sent
    // chunk read back after a credit pause) before changing the reader's grid.
    const previous = chState.geometry;
    const { cols, rows } = validState;
    const geometry = { cols, rows, through: Math.max(
      replay.gap ? 0 : previous?.through ?? 0, chState.assembler.lastSentSeq, replay.chunks.at(-1)?.seq ?? 0
    ) };
    if (previous && !replay.gap && (previous.cols !== cols || previous.rows !== rows)) {
      if (previous.through > chState.assembler.lastSentSeq) {
        chState.assembler.pushChunks(replay.chunks.filter(chunk => chunk.seq <= previous.through), clock.now());
        if (!pumpSend(chState, true)) {
          if (!chState.closed) pauseForCredit(chState);
          return;
        }
        if (previous.through > chState.assembler.lastSentSeq) {
          return "poll";
        }
      }
      chState.pendingSize = geometry;
      if (!announceSize(chState)) return "poll";
    } else chState.geometry = geometry;
    if (screen?.chunks[0]) chState.assembler.pushScreen(screen.chunks[0]);
    else chState.assembler.pushChunks(replay.chunks, clock.now());

    const isExited = validState.status === "exited";
    if (isExited) clearChannelTimers(chState);
    const drained = pumpSend(chState, isExited);
    if (chState.closed) return;

    if (isExited) {
      if (!chState.assembler.hasPendingData()) emitExitOnceAndClose(chState, validState.exit);
      else if (screen) chState.exitAfterScreen = validState.exit;
      else pauseForCredit(chState); // Reread only the unsent native suffix on credit.
      return;
    }

    if (drained && hasUsableCredit(chState.ctx.availableOutput())) {
      if (chState.assembler.hasPendingData()) {
        scheduleCoalesceFlush(chState);
      }
      return "poll";
    }
  }

  async function openAsync(chState: ChannelState): Promise<void> {
    const resolved = await catalogue.resolveOpen(chState.sid);
    if (chState.closed) return;

    if (!resolved.ok) {
      abortChannelWithErr(chState, resolved.reason, false, false);
      return;
    }
    if (resolved.nativeId.endsWith(".h2a")) {
      abortChannelWithErr(chState, "unknown-session", false, false);
      return;
    }

    chState.nativeId = resolved.nativeId;
    chState.socketPath = resolved.socketPath;
    chState.generation = resolved.generation;
    chState.incarnation = resolved.incarnation;

    let client: NativeTerminalObserverClient;
    try {
      client = await connectNativeClient(resolved.socketPath);
    } catch {
      if (!chState.closed) {
        abortChannelWithErr(chState, "host-unavailable", true, false);
      }
      return;
    }
    if (chState.closed) {
      try { client.close(); } catch { /* ignore */ }
      return;
    }
    chState.client = client;

    let att: NativeObserverAttachment;
    try {
      att = await client.attachObserver(resolved.nativeId);
    } catch {
      if (!chState.closed) {
        abortChannelWithErr(chState, "host-unavailable", true, false);
      }
      return;
    }
    if (chState.closed) return;

    if (
      att.role !== "observer" ||
      att.id !== resolved.nativeId ||
      att.generation !== resolved.generation ||
      att.incarnation !== resolved.incarnation
    ) {
      abortChannelWithErr(chState, "not-operable", false, false);
      return;
    }

    let rawState: NativeObserverSessionState;
    try {
      rawState = await client.state(resolved.nativeId);
    } catch {
      if (!chState.closed) {
        abortChannelWithErr(chState, "host-unavailable", true, false);
      }
      return;
    }
    if (chState.closed) return;

    if (
      rawState.id !== resolved.nativeId ||
      rawState.generation !== resolved.generation ||
      rawState.incarnation !== resolved.incarnation
    ) {
      abortChannelWithErr(chState, "not-operable", false, false);
      return;
    }

    const validState = validateLh04State(rawState);
    if (!validState) {
      abortChannelWithErr(chState, "host-upgrade-required", false, false);
      return;
    }
    if (validState.status === "exited") {
      abortChannelWithErr(chState, "not-operable", false, false);
      return;
    }

    chState.pid = rawState.pid;
    chState.startedAt = rawState.startedAt;
    chState.cliHost = resolved.cliHost;
    if (conversation && resolved.cliHost && chState.open.shareRevision &&
        isSafePosInt(rawState.pid) && resolved.pid === rawState.pid && resolved.startedAt === rawState.startedAt) {
      const identity = captureShareIdentity(resolved, chState.open.shareRevision);
      chState.conversationRoot = await readRoot(chState.sid, identity, rawState.pid);
      if (chState.closed) return;
    }
    const { afterSeq, receivedSegBytes } = chState.open;
    // A gap for screen K gives the peer K-1 before any segment arrives. Even
    // with zero prefix bytes that cursor is indistinguishable from applied
    // output. Neither a new share nor another reader's credit proves delivery.
    const possibleGap = afterSeq !== null && afterSeq >= MIN_SCREEN_SEQ - 1;
    const tryScreen = possibleGap || (validState.latestSeq >= MIN_SCREEN_SEQ && (afterSeq === null || receivedSegBytes > 0));
    const screen = tryScreen ? await presentScreen(chState, validState) : undefined;
    if (chState.closed) return;
    // The earlier state may lag the cursor. Only a validated frame can supersede it.
    const beyondHead = afterSeq !== null && (afterSeq > validState.latestSeq ||
      (afterSeq === validState.latestSeq && receivedSegBytes > 0));
    // Never splice a raw suffix onto a possibly missing screen, even when
    // the earlier state reply placed the cursor at the head.
    if (!screen && (possibleGap || beyondHead || (afterSeq === null && receivedSegBytes > 0))) {
      abortChannelWithErr(chState, "resume-unavailable", false, false);
      return;
    }
    const effectiveAfterSeq = afterSeq ?? 0;
    chState.assembler = new TerminalOutputAssembler({
      sid: chState.sid,
      generation: validState.generation,
      incarnation: validState.incarnation,
      afterSeq: effectiveAfterSeq,
      receivedSegBytes: screen ? 0 : receivedSegBytes,
      rangeIndex,
      coalesceMs
    });

    if (!screen && effectiveAfterSeq === validState.latestSeq && receivedSegBytes === 0) {
      chState.geometry = { cols: validState.cols, rows: validState.rows, through: effectiveAfterSeq };
      const shareRes = catalogue.withShareAllowed(chState.sid, () => {
        if (chState.closed) return;
        chState.ctx.sendControl({
          t: "term.opened",
          ...buildTermOpened(chState, validState, null)
        });
      }, shareFrame(chState.open));
      if (!shareRes.allowed) {
        abortChannelWithErr(chState, shareRes.reason, false, false);
        return;
      }
      chState.openedSent = true;
      chState.lastShareCheckAtMs = clock.now();
      attachChannelToInput(chState);
      if (hasUsableCredit(chState.ctx.availableOutput())) {
        schedulePoll(chState);
      }
      return;
    }

    await performReadAndEmit(chState, screen);
  }

  return {
    rangeIndex,

    async captureCapabilities({ t, v, ch, sid }) {
      const channel = channels.get(ch);
      const revision = channel?.open.shareRevision;
      if (t !== "x-sx-watch" || v !== 1 || ch < 2 || !channel?.openedSent || channel.sid !== sid ||
          !revision || !options.readCaptureEvidence || !isSafePosInt(channel.pid) || !isSafePosInt(channel.startedAt)) return null;
      const target = await catalogue.resolveOpen(sid);
      if (!target.ok || channel.closed || channels.get(ch) !== channel ||
          target.nativeId !== channel.nativeId || target.socketPath !== channel.socketPath ||
          target.generation !== channel.generation || target.incarnation !== channel.incarnation ||
          target.pid !== channel.pid || target.startedAt !== channel.startedAt) return null;
      if (!target.cliHost || target.cliHost !== channel.cliHost ||
          await catalogue.conversationAllowed?.(sid, revision, target.generation, target.incarnation, target.cliHost) !== true) return null;
      const matches = await Promise.resolve().then(() => options.readCaptureEvidence!(target)).catch(() => []);
      if (matches.length !== 1 || channel.closed || channels.get(ch) !== channel) return null;
      let projection: CaptureProjection | null = null;
      const gate = catalogue.withLiveChatAllowed?.(sid, revision, () => {
        const evidence = matches[0]!;
        const { threadId, originAgentSessionId, hostKind } = evidence.launch;
        if (hostKind !== "claude" && (!evidence.binding ||
            !catalogue.captureBindingAllowed?.(sid, revision, evidence.binding))) return;
        if (channel.capture && (channel.capture.threadId !== threadId || channel.capture.originAgentSessionId !== originAgentSessionId ||
            channel.capture.hostKind !== hostKind)) return;
        projection = projectCapture(target, revision, evidence, clock.now());
        if (projection) channel.capture = { threadId, originAgentSessionId, hostKind };
      }, target.cliHost);
      return gate?.allowed ? projection : null;
    },

    activeChannelCount(): number {
      return channels.size;
    },

    /**
     * The agent's own closure (`h2a remote off` from another terminal): release
     * nothing native here -- the store is already revoked -- but stop the
     * channels so output ends where the acknowledgement says it does.
     */
    revokeLocal(sid, current): readonly number[] {
      fileStore?.withdraw(sid, current?.shareRevision);
      const closed: number[] = [];
      for (const chState of [...channels.values()]) {
        if (chState.closed || chState.sid !== sid) continue;
        // A delayed signal for an earlier opt-in must leave a new one alone.
        if (current && chState.open.shareRevision === current.shareRevision) continue;
        abortChannelWithErr(chState, "excluded", false, chState.openedSent);
        closed.push(chState.ch);
      }
      conversation?.withdraw(sid, current &&
        captureShareIdentity({ sid, generation: current.hostGeneration, incarnation: current.incarnation }, current.shareRevision));
      return closed;
    },

    closeWithdrawnChannels(): void {
      for (const chState of [...channels.values()]) {
        if (chState.closed || !chState.openedSent) continue;
        const shareRes = catalogue.withShareAllowed(chState.sid, () => {}, shareFrame(chState.open));
        if (!shareRes.allowed) abortChannelWithErr(chState, shareRes.reason, false, true);
      }
    },

    openChannels(sid: string): readonly number[] {
      const open: number[] = [];
      for (const chState of channels.values()) {
        if (chState.closed || chState.sid !== sid) continue;
        open.push(chState.ch);
      }
      return open;
    },

    servedSids(): readonly string[] {
      const served = new Set(conversation?.parkedSids());
      for (const chState of channels.values()) {
        if (!chState.closed) served.add(chState.sid);
      }
      return [...served];
    },

    onClockDiscontinuity(listener): void {
      input?.setClockDiscontinuityListener(listener);
    },

    releaseAllLeases(budgetMs: number): Promise<TerminalLeaseReleaseReport> {
      // No terminal input means no lease this agent could hold: the drain has
      // nothing to wait for and says so rather than inventing a release.
      if (input === undefined) return Promise.resolve({ released: 0, timedOut: false });
      return input.releaseAllAsync(budgetMs);
    },

    onOpen(open: TermOpen, ctx: TrunkChannelContext) {
      if (disposed) {
        return { ok: false, code: "host-unavailable", retryable: false };
      }
      if (open.mode !== "observe" && open.mode !== "control") {
        return { ok: false, code: "invalid-open", retryable: false };
      }
      // A share this agent already closed refuses every later channel, even one
      // the peer opens after the `off`: the store removal alone would let a
      // frame in flight reopen what the operator just stopped sharing.
      const gate = shareRevocation?.gateTerm(open.sid, "term.open");
      if (gate !== undefined && !gate.allowed) {
        return { ok: false, code: gate.reason, retryable: false };
      }
      if (open.afterSeq !== null && !isSafeNonNegInt(open.afterSeq)) {
        return { ok: false, code: "invalid-open", retryable: false };
      }
      if (!isSafeNonNegInt(open.receivedSegBytes)) {
        return { ok: false, code: "invalid-open", retryable: false };
      }
      if (open.cols !== undefined && !isSafePosInt(open.cols)) {
        return { ok: false, code: "invalid-open", retryable: false };
      }
      if (open.rows !== undefined && !isSafePosInt(open.rows)) {
        return { ok: false, code: "invalid-open", retryable: false };
      }

      const chState: ChannelState = {
        ch: open.ch,
        sid: open.sid,
        open,
        ctx,
        closed: false,
        openedSent: false,
        attachedToInput: false,
        inputAfterSeq: 0,
        exitSent: false,
        readInFlight: false,
        client: null,
        assembler: null,
        pollTimer: null,
        coalesceTimer: null,
        lastShareCheckAtMs: clock.now()
      };
      channels.set(open.ch, chState);
      void openAsync(chState);
    },

    onCredit(ch: number, available: CreditAvailability): void {
      if (disposed) return;
      const chState = channels.get(ch);
      if (!chState || chState.closed || !hasUsableCredit(available)) return;

      if (chState.openedSent && chState.assembler) {
        if (chState.gapProbe) return schedulePoll(chState);
        if (chState.exitAfterScreen !== undefined) {
          pumpSend(chState, true);
          if (!chState.closed && !chState.assembler.hasPendingData()) emitExitOnceAndClose(chState, chState.exitAfterScreen);
          return;
        }
        if (chState.assembler.hasPendingData() && !pumpSend(chState, false)) return;
        if (!chState.closed && !chState.readInFlight && hasUsableCredit(chState.ctx.availableOutput())) {
          void performReadAndEmit(chState);
        }
      }
    },

    onRecord(ch: number, record: TrunkTerminalRecord): void {
      if (disposed) return;
      const chState = channels.get(ch);
      if (!chState || chState.closed) return;

      if (!chState.openedSent) {
        switch (record.t) {
          case "term.in":
            chState.ctx.sendControl({
              t: "term.in.ack",
              inSeq: record.inSeq,
              result: "refused",
              reason: "not-controller"
            });
            audit("refused-observe-input", chState, "not-controller");
            break;
          case "term.in.sync":
          case "term.ctl":
          case "term.resize":
          case "term.stop":
            chState.ctx.sendControl({
              t: "err",
              ...errorAddress(chState),
              code: "channel-not-ready",
              retryable: true
            });
            audit("refused-channel-not-ready", chState, "channel-not-ready");
            break;
          default:
            break;
        }
        return;
      }

      if (input && chState.attachedToInput) {
        switch (record.t) {
          case "term.in":
          case "term.in.sync":
          case "term.ctl":
          case "term.resize":
          case "term.stop":
            input.onRecord(ch, record);
            return;
          default:
            return;
        }
      }

      switch (record.t) {
        case "term.in":
          chState.ctx.sendControl({
            t: "term.in.ack",
            inSeq: record.inSeq,
            result: "refused",
            reason: "not-controller"
          });
          audit("refused-observe-input", chState, "not-controller");
          break;
        case "term.in.sync":
        case "term.ctl":
        case "term.resize":
        case "term.stop":
          chState.ctx.sendControl({
            t: "err",
            ...errorAddress(chState),
            code: "control-unavailable",
            retryable: false
          });
          audit("refused-observe-command", chState, "control-unavailable");
          break;
        default:
          break;
      }
    },

    onConversationWatch(ch: number, record: TrunkConversationRecord, changeAllowed?: boolean): void {
      const chState = channels.get(ch);
      const shareRevision = chState?.open.shareRevision;
      if (disposed || !conversation || !catalogue.conversationHandoff || !chState?.openedSent || chState.closed || !shareRevision ||
          !chState.generation || !chState.incarnation || (chState.cliHost === "claude" && !isSafePosInt(chState.pid))) return;
      const { generation, incarnation } = chState;
      const channel: ConversationChannel = {
        ch,
        sid: chState.sid,
        pid: chState.pid ?? 0,
        cliHost: chState.cliHost,
        root: chState.conversationRoot,
        identity: captureShareIdentity({ sid: chState.sid, generation, incarnation }, shareRevision),
        bindingAllowed: catalogue.captureBindingAllowed &&
          (binding => catalogue.captureBindingAllowed!(chState.sid, shareRevision, binding)),
        captureInstalled: catalogue.captureInstalled &&
          (binding => catalogue.captureInstalled!(chState.sid, shareRevision, binding)),
        claudeChange: chState.cliHost === "claude" && input ? {
          now: () => input.changeNow(),
          busy: () => input.changeBusy(chState.sid),
          begin: (order, binding, current, run) => input.beginChange(ch, order, binding, current, run),
          observe: async () => {
            const { client, nativeId } = chState;
            if (!client?.snapshot || !client.writeIfSeq) return "no-guard";
            if (!nativeId || chState.closed) return null;
            const shot = await client.snapshot(nativeId, 750).catch(() => null);
            if (!shot) return null;
            const state = shot.state;
            if (chState.closed || client !== chState.client || shot.generation !== generation ||
                shot.incarnation !== incarnation || state?.id !== nativeId || state.generation !== generation ||
                state.incarnation !== incarnation || state.pid !== chState.pid || state.startedAt !== chState.startedAt ||
                !validateLh04State(state)) return null;
            if (state.writeIfSeq !== 1) return "no-guard";
            if (state.latestSeq !== shot.latestSeq || state.lastHumanActivityAt === undefined) return null;
            return { latestSeq: shot.latestSeq, frame: shot.frame,
              lastHumanActivityAt: state.lastHumanActivityAt, wallNow: clock.now() };
          },
        } : undefined,
        withLease: chState.cliHost !== "claude" || !catalogue.answersAllowed?.(shareRevision) ? undefined : async (answer, publish) => {
          const { epoch, grantExpiresAtMs, decision } = answer;
          if (!input || !epoch || !grantExpiresAtMs || disposed || chState.closed || channels.get(ch) !== chState) return false;
          return input.withChatLease(ch, {
            sid: chState.sid, epoch, grantExpiresAtMs, operation: "sx.permission",
            decision: decision === "allow" ? "allow-once" : "deny"
          }, (_lease, remainingMs) => publish(remainingMs));
        },
        allowed: async source => !chState.closed && await chState.ctx.authorized() && !chState.closed &&
          await catalogue.conversationAllowed?.(chState.sid, shareRevision, generation, incarnation, chState.cliHost, source) === true &&
          !chState.closed,
        handoff: catalogue.conversationHandoff(chState.sid, shareRevision, generation, incarnation,
          async () => !chState.closed && await chState.ctx.authorized() && !chState.closed, chState.cliHost),
        send: (event, current) => (chState.closed ? 0 : chState.ctx.sendMeasured(event, current))
      };
      if (record.t === "x-sx-options" || record.t === "x-sx-file") {
        conversation.watch(channel, record, changeAllowed, conversationFiles(chState, shareRevision, generation, incarnation));
      } else conversation.watch(channel, record, changeAllowed);
    },

    onClose(ch: number, reason: "peer-close" | "link"): void {
      const chState = channels.get(ch);
      if (chState) {
        teardownChannelLocal(chState, reason);
      }
    },

    onLinkLost(info: { readonly linkGeneration: number; readonly reason: string; readonly at: number }): void {
      input?.onLinkLost(info);
      for (const chState of [...channels.values()]) {
        teardownChannelLocal(chState, "link");
      }
    },

    onLinkTerminated(info: { readonly cause: TrunkLinkTerminationCause; readonly at: number }): void {
      input?.onLinkTerminated(info);
      void conversation?.dispose();
    },

    async stopConversations() {
      for (const channel of channels.values()) if (channel.files) fileStore?.drop(channel.files.key);
      fileStore?.clean();
      await conversation?.dispose();
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      unsubscribeUnavailable();
      for (const chState of [...channels.values()]) {
        teardownChannelLocal(chState, "dispose");
      }
      input?.dispose();
      fileStore?.close();
      void conversation?.dispose();
      rangeIndex.clear();
    }
  };
}
