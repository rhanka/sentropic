import type { PhoneReply, PhoneRequest } from '#cluster-mesh/trunk';
import type { SxEvent, SxInput, SxPermission, SxWatch } from '#cluster-mesh/trunk';
import type { SessionFileRequest, SessionFileResponse, SessionOptionsQuery, SessionOptionsState } from '#cluster-mesh/trunk';
import type { CatalogueRecord } from '../catalogue/read-model.ts';
import type { StepUpRefusalReason } from '../ports/remote.ts';

// The upgrade adapters authenticate and decode their own wire records before dispatch.
// write accepts one whole frame, in order, into a bounded transport or returns false.
export interface BrokerSocket<Frame> {
  write(frame: Frame): boolean;
  flush(): Promise<void>;
  close(reason: 'disconnected' | 'protocol-error' | 'session-ended' | 'draining'): void;
}

export interface BrokerClock {
  now(): number;
  /** Elapsed time excluding Linux suspend, for request budgets and comparison with CLOCK_BOOTTIME. */
  monotonicMs?(): number;
  schedule(delayMs: number, callback: () => void): () => void;
}

export const systemClock: BrokerClock = {
  now: Date.now,
  monotonicMs: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, Math.min(delayMs, 2_147_483_647));
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface BrowserSession {
  readonly siteSessionId: string;
  readonly expiresAt: number;
  readonly meshId: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly loginJti?: string;
  /**
   * Server-derived provenance of this session: `true` only when the session
   * adapter (see `auth/site-login-live.ts`) verified a passkey sign-in for
   * it. Never copied from a wire record — a browser claim naming this field
   * proves nothing. Absent or `false` means the broker must not issue a
   * routine control grant from this session in a gated composition.
   */
  readonly passkeyVerified?: boolean;
}

interface ChannelAddress {
  ch: number;
  sid: string;
}
/**
 * The terminal instance generation, canonically an opaque non-empty string: the
 * workstation mints it (`randomUUID()` in `h2a-runtime`) and the broker only
 * carries it. `term.opened`, `term.ctl.state`, `term.out` and every forwarded
 * session operation name the same value, so a renumbered per-link ordinal would
 * lose the identity the opt-in is bound to.
 */
export type Generation = string;
/** Browser-originated records may still carry a legacy decimal; the ingress normalizes it. */
type BrowserGeneration = Generation | number;
interface TerminalAddress extends ChannelAddress {
  generation: Generation;
  incarnation: string;
  /**
   * r4 §4.3.4: the fresh opaque share revision of the current opt-in, captured
   * by the broker from the live catalogue row at authorization time and carried
   * on every forwarded session operation. On browser-originated records this
   * field is never trusted — the broker always forwards its captured value.
   */
  shareRevision?: string;
}
/**
 * A browser-originated record addresses a terminal by generation, but the page
 * may still hold a value minted before the opaque-string cutover, so the ingress
 * accepts a legacy decimal and normalizes it to `String(value)` before the
 * broker touches it.
 */
interface BrowserTerminalAddress extends Omit<TerminalAddress, 'generation'> {
  generation: BrowserGeneration;
}

export interface Credit {
  t: 'credit';
  ch: number;
  receivedThroughSeq: number;
  receivedThroughBytes: number;
  sendLimitSeq: number;
  sendLimitBytes: number;
}
export interface Open extends ChannelAddress {
  t: 'term.open';
  mode: 'observe' | 'control';
  afterSeq: number | null;
  receivedSegBytes: number;
  cols: number;
  rows: number;
}
export interface Resume extends BrowserTerminalAddress {
  t: 'resume';
  nodeId: string;
  afterSeq: number | null;
  receivedSegBytes: number;
  epoch: number | null;
  lastAckedInSeq: number;
}
export interface Opened extends TerminalAddress {
  t: 'term.opened';
  status: string;
  latestSeq: number;
  gap: boolean;
  modePrefix: string;
  controllerEpoch: number;
  holderKind: 'remote' | 'local' | 'automation' | 'none';
  size: { cols: number; rows: number };
}
export interface Output extends ChannelAddress {
  t: 'term.out';
  incarnation: string;
  firstSeq: number;
  lastSeq: number;
  seg: number;
  segLast: boolean;
  dataB64: string;
}
export interface Input extends BrowserTerminalAddress {
  t: 'term.in';
  epoch: number;
  inSeq: number;
  ackThrough: number;
  origin: 'user' | 'terminal-reply';
  dataB64: string;
  /** A message of the chat, or its Return: the workstation checks that no question is open. */
  chat?: true;
  /** Ordered workstation receipts, carried on the chat text only. */
  files?: readonly string[];
}
export interface InputAck {
  t: 'term.in.ack';
  ch: number;
  inSeq: number;
  result: 'applied' | 'refused' | 'uncertain';
  reason?: string;
}
export interface InputSync extends BrowserTerminalAddress {
  t: 'term.in.sync';
  epoch: number;
  lastAckedInSeq: number;
}
interface InputSynced extends ChannelAddress {
  t: 'term.in.synced';
  epoch: number;
  syncedThroughInSeq: number;
  evicted: boolean;
}
export type Control = BrowserTerminalAddress & { t: 'term.ctl' } & (
  | {
      action: 'acquire';
      /**
       * Legacy routine step-up field. The broker no longer issues acquire
       * challenges and ignores any value sent here: a routine acquire is
       * authorized from the server-verified site session alone. Retained on
       * the type only so a page that still sends it decodes; new pages must
       * not send it.
       */
      acquireChallengeId?: string;
      /** Forwarded per-lease deadline in server time (MONDAY.md §4.3.2). */
      leaseExpiresAtMs?: number;
    }
  | { action: 'release'; epoch: number }
);
export interface Resize extends ChannelAddress {
  t: 'term.resize';
  cols: number;
  rows: number;
  /** r4 §4.3.4: forwarded resizes carry the captured native identity and share revision. */
  generation?: BrowserGeneration;
  incarnation?: string;
  shareRevision?: string;
}
export interface Stop extends BrowserTerminalAddress {
  t: 'term.stop';
  /** §4.3.7: `term.stop` also needs the explicit confirmation. */
  confirm?: 'terminate-cli';
}
export type Loss = 'taken-back' | 'lost-link' | 'idle-released' | 'released';
/**
 * §4.3.2 wire-only loss: the per-lease deadline fired. Deliberately NOT part of
 * `Loss`: `src/ui` (owned by the UI lane, M-STP-2) keys its copy map by `Loss`,
 * so the broker emits this value through `leaseExpiredLoss` below and the UI
 * lane adds its own copy. The wire string is exactly `lease-expired`.
 */
export const leaseExpiredLoss = 'lease-expired' as unknown as Loss;
/**
 * cond5 row 16 wire-only loss, exactly like `leaseExpiredLoss`: the workstation's
 * own lease clock jumped, so it released a lease that was still live on the
 * broker. The relayed state is `clockJumpLoss`, and `src/ui` carries the copy.
 */
export const clockJumpLoss = 'clock-jump' as unknown as Loss;
export type LossOrLeaseExpired = Loss | 'lease-expired' | 'clock-jump';
export type ControlRefusalReason =
  | StepUpRefusalReason
  | 'v1-timebox-expired'
  | 'timebox-expired'
  | 'audit-unavailable'
  | 'killed'
  | 'node-quarantined'
  | 'recovery-required'
  | 'refused-state-changed'
  | 'recovery-unavailable'
  | 'refused-held'
  | 'lease-too-short'
  | 'stale-incarnation'
  | 'excluded'
  | 'broker-generation-unconfirmed';

export interface LastStop {
  readonly reason: 'owner-kill' | 'recovery';
  readonly at: number;
}

export function readLastStop(value: unknown): LastStop | undefined {
  if (!value || typeof value !== 'object' || !('reason' in value) || !('at' in value)) return;
  const { reason, at } = value;
  if ((reason === 'owner-kill' || reason === 'recovery') && typeof at === 'number' && Number.isSafeInteger(at) && at >= 0) {
    return Object.freeze({ reason, at });
  }
}

/**
 * MONDAY.md r4 §2.4 step 0 — connection state hint. Zero trust: the UI only uses
 * it to decide whether to open the popup; the server decides.
 *
 * `latches` is the complete effective independent latch set, in the order shown;
 * `control` is a compatibility summary using priority `killed`, `quarantined`,
 * `recovery-required`, `active`. `stateGeneration` is a canonical decimal string
 * or `null` — never a JSON number or a native `bigint`. `mode` is `restricted`
 * whenever the broker cannot safely serve the data plane, including during
 * predecessor fencing even when no durable latch is set (`brokerFencePending`).
 * `recoveryAvailable` is a UI hint only; every request is independently
 * authorized.
 *
 * `controlFromSiteSession` projects the routine-control policy: `true` when
 * this connection's server-verified passkey site session is live, so an
 * explicit acquire (send, stop the turn, answer a card) is granted by the
 * broker without any routine step-up popup. It is a hint only — the broker
 * re-checks the session, expiry, share and lease on every request.
 * `controlGrant` keeps its narrower meaning: a connection grant has already
 * been issued on this connection (at its first successful acquire).
 */
export type ConnLatch = 'killed' | 'quarantined' | 'recovery-required';
export interface ConnState {
  phone?: string;
  t: 'conn.state';
  /** Connection level, like `hello` and `kill`: the envelope always carries `ch`. */
  ch: 0;
  mode: 'full' | 'restricted';
  reason?: 'killed' | 'node-quarantined' | 'recovery-required' | 'broker-generation-unconfirmed' |
    'broker-superseded' | 'broker-fence-pending' | 'audit-unavailable';
  lastStop?: LastStop;
  controlGrant: boolean;
  /**
   * Routine-control policy projected by the broker: `true` when the
   * server-verified passkey site session of this connection is live and a
   * routine acquire needs no step-up popup. Absent on frames from an older
   * broker; pages must treat anything but `true` as no such policy.
   */
  controlFromSiteSession?: boolean;
  grantExpiresAtMs?: number;
  control: 'active' | 'killed' | 'quarantined' | 'recovery-required';
  latches: readonly ConnLatch[];
  persisted: boolean;
  /** Current pending or saved site stop. Omitted after release or for an unnumbered legacy stop. */
  orderId?: string;
  stateGeneration: string | null;
  brokerFencePending: boolean;
  recoveryAvailable: boolean;
}

/**
 * §2.4 phase 1: the recovery challenge travels over the live socket only.
 *
 * The wire envelope always carries `ch` (`LinkSequence` rejects a record
 * without it), and a recovery request names no terminal — it is bound to the
 * connection, not to a channel — so it travels on the connection-level `ch: 0`
 * that already carries `hello` and `kill`.
 */
export type RecoveryOpWire = 'reactivate' | 'unquarantine';
export interface RecoverRequest {
  t: 'ctl.recover';
  ch: 0;
  // Untrusted request from a potentially older page. The broker narrows it
  // to RecoveryOpWire before issuing a challenge or creating a ticket.
  op: string;
}
export interface RecoverState {
  t: 'ctl.recover.state';
  ch: 0;
  op: RecoveryOpWire;
  state: 'step-up-required' | 'refused';
  recoveryChallengeId?: string;
  startTicket?: string;
  /** r4: decimal string, never a JSON number. */
  stateGeneration?: string;
  ticketExpiresAtMs?: number;
  expiresAtMs?: number;
  reason?: ControlRefusalReason;
}
export type ControlState = TerminalAddress & { t: 'term.ctl.state' } & (
  { state: 'granted'; epoch: number } |
  { state: Loss; epoch: number } |
  { state: 'refused-recent-human' | 'refused-held'; reason?: ControlRefusalReason; epoch?: never } |
  {
    /**
     * Generic acquire-refusal carrier. The broker no longer issues routine
     * acquire challenges: `acquireChallengeId`/`startTicket` below are never
     * sent for routine control (send, stop the turn, answer a card) and are
     * retained on the type only so an older page still parses the frame.
     * Recovery challenges travel on `ctl.recover.state`, unchanged.
     */
    state: 'refused-step-up-required';
    reason?: ControlRefusalReason;
    acquireChallengeId?: string;
    /** r3 §2.4: the single-use ticket that starts the ceremony; never a targetId. */
    startTicket?: string;
    ticketExpiresAtMs?: number;
    expiresAtMs?: number;
    epoch?: never;
  }
);

/**
 * r4 M2 wire-only pending state, exactly like `leaseExpiredLoss`: the pending
 * response is `{ t: 'term.ctl.state', state: 'step-up-pending', ... }` on the
 * wire; `src/ui` (owned by the UI lane, M-STP-2) keys its copy map by
 * `ControlState['state']`, so the broker emits this value through the
 * `stepUpPending` helper below and the UI lane adds its own string.
 *
 * Routine acquire no longer enters this state — there is no proof left to
 * poll for. The export stays for the recovery-adjacent page code that
 * recognizes the wire value; the broker does not emit it for `term.ctl`.
 */
export const stepUpPendingState = 'step-up-pending' as unknown as ControlState['state'];
export interface StepUpPendingFrame {
  t: 'term.ctl.state';
  ch: number;
  sid: string;
  generation: Generation;
  incarnation: string;
  state: ControlState['state'];
  acquireChallengeId: string;
  expiresAtMs: number;
}
interface Close extends ChannelAddress {
  t: 'term.close';
}
interface Exit<Reason extends string = 'opt-out'> extends ChannelAddress {
  t: 'term.exit';
  code?: number;
  signal?: string;
  /**
   * r4 (M7): broker-confirmed closure cause. The broker relays the trunk
   * `term.closed` opt-out as a browser `term.exit` carrying this reason, so the
   * UI renders it distinctly from a disconnected or unavailable workstation —
   * never as a failed local revocation.
   */
  reason?: Reason;
}
/**
 * §4.3.4: the workstation emits `term.closed { reason: 'opt-out' }` when
 * `h2a remote off <sid>` removes the opt-in — the broker closes the browser
 * subscriptions and revokes the lease at once, never after the next poll.
 */
export interface Closed extends ChannelAddress {
  t: 'term.closed';
  sid: string;
  reason?: 'opt-out';
}
interface Gap {
  t: 'term.gap';
  ch: number;
  fromSeq: number;
  toSeq: number;
  /** The workstation supplies the screen and recent history with this reset. */
  filled?: boolean;
}
/**
 * Rows 12–13: the workstation's own failure on one channel. `ch: 1` names the
 * catalogue producer, `ch >= 2` names a terminal — before `term.opened` it is a
 * locally refused open, after it a runtime failure. Never a trunk-level error:
 * the workstation mapping is freed and the browser is told, the link stays up.
 */
export interface Err {
  t: 'err';
  ch: number;
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
}

export type BrowserErrorCode =
  | 'not-available'
  | 'protocol-error'
  | 'capacity'
  | 'audit-unavailable'
  | 'timebox-expired'
  | 'step-up-required'
  | 'not-controller'
  | 'killed'
  | 'node-quarantined'
  | 'recovery-required'
  | 'excluded'
  | 'stale-incarnation'
  | 'broker-generation-unconfirmed';

export type BrowserRecord =
  | (Open & { nodeId: string })
  | Resume
  | Input
  | Control
  | Resize
  | Stop
  | Close
  | Credit
  | RecoverRequest;
export type BrowserMessage =
  | CatalogueRecord
  | ConnState
  | RecoverState
  | (Opened & { chatViewRef: string })
  | Output
  | InputAck
  | InputSynced
  // Only the broker knows when a loss is the final answer to this page's sync.
  | (ControlState & { syncEnded?: true })
  | Gap
  // The broker also translates definitive workstation errors to these exit reasons.
  | Exit<'opt-out' | 'not-opted-in' | 'stale-incarnation' | 'killed' | 'node-quarantined' |
    'public-key-revoked' | 'restrictive-pending' | 'timebox-expired' | 'session-expired'>
  // The old broker has fenced itself. The page resumes on a new connection.
  | { t: 'err'; ch: number; code: 'broker-superseded'; retryable: true; resuming: true }
  // The broker still owns this subscription and will reopen it on the same browser channel.
  | { t: 'err'; ch: number; code: BrowserErrorCode; retryable: boolean; resuming?: true };
export type BrowserFrame = BrowserMessage & { v: 1; s: number };
/** Untrusted channel-zero extension. Only readSummary selects fields for a page. */
export type SummaryNotice = { t: 'x-sx-summary'; ch: 0 } & Record<string, unknown>;
export type PhoneResult = { t: 'x-phone-result'; ch: 0; q: string; body: PhoneReply };
export type TrunkRecord =
  | PhoneResult
  | SxEvent
  | SessionOptionsState
  | SessionFileResponse
  | SummaryNotice
  | CatalogueRecord
  | Opened
  | Output
  | InputAck
  | InputSynced
  | ControlState
  | Gap
  | Exit
  | Closed
  | Close
  | Err;
// Hop sequence and version are owned by the static adapter.
export type ChatCommand = Omit<SxInput, 's' | 'v'> | Omit<SxPermission, 's' | 'v'>;
type Unsequenced<T> = T extends unknown ? Omit<T, 'v' | 's'> : never;
export type TrunkFrame =
  | { t: 'x-phone'; ch: 0; q: string; body: PhoneRequest }
  | ChatCommand
  | Unsequenced<SessionOptionsQuery | SessionFileRequest>
  | Omit<SxWatch, 's' | 'v'>
  | Open
  | Input
  | InputSync
  | Control
  | Resize
  | Stop
  | Close
  | Credit
  | { t: 'watch.start' | 'watch.stop'; ch: 1 };
