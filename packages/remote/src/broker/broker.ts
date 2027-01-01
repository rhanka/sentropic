import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isPhoneReply, PHONE_MAX_BYTES, type PhoneCode, type PhoneReply, type PhoneRequest, type PhoneValue, isSxRecord, sessionFileId, SESSION_FILE_TEXT_BYTES } from '#cluster-mesh/trunk';
import { isRemoteDecision } from '../chat/decisions.ts';
import type { ChatCommand } from './protocol.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import {
  challengeTtlMs,
  createStartTicketRegistry,
  isWellFormedTicket,
  recoveryIntent,
} from '../auth/step-up-start.ts';
import type { RedeemResult as RedeemedTicket } from '../auth/step-up-start.ts';
import { CatalogueReadModel } from '../catalogue/read-model.ts';
import type {
  CatalogueAttachment, CatalogueLink, CatalogueRecord, CatalogueRow, CatalogueSlice, CatalogueTrunkServer,
} from '../catalogue/read-model.ts';
import type {
  ConnectionControlGrant,
  RecoveryOp,
  StepUpGatePort,
} from '../ports/remote.ts';
import type { ControlStateStore } from '../server/control-state-store.ts';
import { CATALOGUE_RECORD_MAX_BYTES, recordLength } from '../server/jcs-wire.ts';
import { ChatWatch } from './chat-watch.ts';
import { transferFile, uploadRefusal, type FileUpload, type UploadResult } from './chat-upload.ts';
import type { ChatSink, ChatCheckpoint } from './chat-watch.ts';
import { BrowserCatalogue } from './catalogue.ts';
import type { PaneSummary } from './pane-summary.ts';
import { SummaryWatch } from './summary-watch.ts';
import { base64Bytes, CreditLedger, inputBytes, inputRecords, ordinal, recordBytes, windowBytes, windowRecords } from './flow.ts';
import { BrokerOperationAuthorizer, WriteAheadAuditGate } from './operation-authorizer.ts';
import {
  computeLeaseExpiresAtMs,
  evaluateAcquireExecute,
  evaluateAcquireInit,
  evaluateBase,
  evaluateMutate,
  evaluateObserve,
  evaluateOptIn,
  evaluateRecoverInit,
  evaluateRelease,
  type OperationClass,
  type OptInLookup,
  type PredicateDecision,
  type TerminalTarget,
} from './predicates.ts';
import type {
  BrowserErrorCode, BrowserFrame, BrowserMessage, BrowserRecord, BrowserSession, BrokerClock, BrokerSocket,
  ConnLatch, ConnState, Control, ControlRefusalReason, ControlState, Err, Generation, Input, InputAck, InputSync,
  Loss, LossOrLeaseExpired, Open, Opened, Output,
  RecoverRequest, RecoveryOpWire, Resize, Resume, Stop, TrunkFrame, TrunkRecord,
} from './protocol.ts';
import { leaseExpiredLoss } from './protocol.ts';

/** Why the broker is not serving the full catalogue (MONDAY.md §4.3.9 restricted mode). */
export type RestrictedReason = 'killed' | 'node-quarantined' | 'broker-generation-unconfirmed';

export interface VerifiedWorkspace {
  readonly workspaceId: string;
  readonly name: string;
}

/** null is a refusal, undefined is no answer from the authority. */
export type WorkspaceVerifier = (input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}) => Promise<VerifiedWorkspace | null | undefined>;

/**
 * The personal workspace of the user a connection is enrolled for, or null. The
 * answer comes from the stored enrolment of that connection only: nothing the
 * workstation sends in a row can choose it.
 */
export type PersonalWorkspaceResolver = (attachment: CatalogueAttachment) => Promise<string | null | undefined>;

/** The whole of one workspace check, however many queries it takes. */
const workspaceDeadlineMs = 2_000;
const workspaceGraceMs = 10_000;

export interface RemoteBrokerOptions {
  /** Authoritative Cluster Mesh identity check for row workspaceId membership and access (Q3). */
  readonly verifyWorkspace?: WorkspaceVerifier;
  /** Workspace of the rows that name none. Absent, those rows are refused. */
  readonly personalWorkspace?: PersonalWorkspaceResolver;
  /**
   * Retained for composition compatibility: its presence marks the gated
   * (durable-audit) composition in which routine control requires the
   * connection grant. The broker never consumes a step-up proof through it
   * for routine acquire any more — recovery and enrolment consume proofs
   * through their own routes, outside the broker.
   */
  readonly stepUpGate?: StepUpGatePort;
  readonly canMutate?: () => boolean | Promise<boolean>;
  readonly durableAudit?: boolean;
  readonly auditTimeoutMs?: number;
  readonly termInBatchMs?: number;
  readonly chatDiscoveryMs?: number;
  readonly v1ExpiresAtMs?: number;
  readonly controlState?: ControlStateStore;
  readonly onAuditUnavailable?: () => void;
  /** MONDAY.md §4.3.9: `false` while the broker generation is unconfirmed. */
  readonly isGenerationConfirmed?: () => boolean;
  readonly isSuperseded?: () => boolean;
  /** r4 §4.3.9: `false` until the predecessor barrier completed and the watermark committed. */
  readonly barrierComplete?: () => boolean;
  /** r4 §4.3.9: `false` while the request-anchored generation-authority window is expired. */
  readonly authorityValid?: () => boolean;
  /** r4 §4.3.9: absolute end of the current request-anchored authority window, if any. */
  readonly authorityExpiresAtMs?: () => number | null;
  /** r4 §4.3.2: `false` while no qualified suspend-aware clock sample is available. */
  readonly clockQualified?: () => boolean;
  /** r4: the current (brokerGeneration, bootId) pair, captured into grants and challenges. */
  readonly brokerIdentity?: () => { readonly brokerGeneration: number; readonly bootId: string } | undefined;
  /**
   * MINOR-2: the pinned workstation key fingerprint. The predicates encode
   * the §4.3.7 terms as written only when revocation is evaluated here too
   * (the trunk handshake, link closures and the permissive CAS keep
   * enforcing it regardless).
   */
  readonly pinnedKeyFingerprint?: string;
  /** Emitted when a recovery challenge is minted, so the HTTP route can mount it. */
  readonly onRecoveryChallenge?: (challenge: RecoveryChallenge) => void;
  /** Open ceremonies, so `POST /auth/step-up/start` can redeem a ticket. */
  readonly stepUpTickets?: ReturnType<typeof createStartTicketRegistry>;
  /**
   * M8 — `revokeStepUpAuthorizations(siteSessionId)` of the auth-hono 0.19.0
   * adapter. Every restrictive transition (kill, key revocation,
   * `h2a remote off`) invalidates grants and pending ceremonies; recovery
   * never restores the previous authorization.
   */
  readonly revokeStepUpAuthorizations?: (siteSessionId: string) => void;
}

/**
 * The recovery challenge minted over the live socket (§2.4 phase 1).
 * `targetId` is server-derived and carries `stateGeneration`, so a recovery
 * whose challenge predates a later kill can never match.
 *
 * r4 M2: the challenge is RESERVED (`checking`) during one consumption attempt
 * and only spent (`consumed`) on a definitive matching JTI consumption. It is
 * never removed by a pending attempt.
 */
export type CeremonyState = 'issued' | 'started' | 'checking' | 'consumed' | 'cancelled';
export interface RecoveryChallenge {
  readonly op: RecoveryOp;
  readonly connectionId: string;
  readonly siteSessionId: string;
  readonly userId: string;
  readonly recoveryChallengeId: string;
  readonly stateGeneration: number;
  readonly targetId: string;
  readonly startTicket: string;
  readonly ticketExpiresAtMs: number;
  readonly challengeExpiresAtMs: number;
  /** r4: captured fences at issuance. */
  readonly brokerGeneration: number;
  readonly bootId: string;
  readonly authorizationFence: number;
  /** M2 reservation state; mutated only by the synchronous transitions. */
  state: Exclude<CeremonyState, 'issued'> | 'issued';
}

/** The wire name of a recovery op inside `targetId` (§2.4). */
const recoveryWireOp: Readonly<Record<RecoveryOp, RecoveryOpWire>> = Object.freeze({
  reactivate: 'reactivate',
  unquarantine: 'unquarantine',
});

const graceMs = 30_000;
const idleMs = 15 * 60_000;
const drainMs = 5_000;
/** How long the site leaves the workstation to close a channel itself: see `#closeLater`. */
const closeAfterMs = 5_000;
/** How many channels a link remembers once no page uses them: see `#bind`. */
const maxRetired = 256;
/** Bound withdrawal history. A live channel mark takes priority over obsolete entries. */
const maxWithdrawn = 4096;
const maxBrowsers = 256;
const maxNodes = 128;
const maxBrowserChannels = 32;
// A viewer can hold two mappings during browser reconnect, each with one
// max-size record's worth of raw credit. RM-L2 can stage another 256 KiB.
const maxTrunkChannels = 24;
const maxSegmentBytes = 4 * 1024 * 1024;
const offlineCatalogue = { rows: [], truncatedRows: 0, offline: true };
const emptyCatalogue: CatalogueSlice = { rows: [], truncatedRows: 0 };
/** The ends of a lease the workstation can report, and the answers to an acquire that are not a grant. */
const losses: ReadonlySet<string> = new Set(['taken-back', 'idle-released', 'lost-link', 'released', 'lease-expired', 'clock-jump']);
const refusals: ReadonlySet<string> = new Set(['refused-recent-human', 'refused-held', 'refused-step-up-required']);
/** The workstation says that a session is not shared any more. */
function withdrawalReason(record: TrunkRecord) {
  if (record.t === 'term.closed' && record.reason === 'opt-out') return 'opt-out';
  if (record.t === 'err') {
    if (record.code === 'not-opted-in') return record.code;
    if (record.code === 'excluded' || record.code === 'opt-out') return 'opt-out';
  }
}

interface Identity {
  generation: Generation;
  incarnation: string;
  /** r4 §4.3.4: the share revision captured from the live catalogue row at open time. */
  shareRevision?: string;
}

interface Cursor {
  seq: number | null;
  bytes: number;
}

type PhoneSiteCode = PhoneCode | 'signed-out' | 'login' | 'away' | 'update-workstation';
type PhoneAnswer = { code: PhoneSiteCode } | { value: PhoneValue<PhoneRequest['op']> };
type PhoneSlot = { cancel: () => void; session: string; expires: number; nonce: string; list?: Pick<PhoneValue<'list'>, 'id'> & { rows: readonly (readonly [string, boolean])[] } };

interface Browser {
  phoneId?: string;
  session: BrowserSession;
  id: string;
  socket?: BrokerSocket<BrowserFrame>;
  sent: number;
  lastConnState?: string;
  channels: Map<number, Channel>;
  catalogue: BrowserCatalogue;
  /** S1: strictly connection-bound routine grant, never shared across sockets. */
  controlGrant?: ConnectionControlGrant;
  /**
   * The sessions that a list left since this connection's grant was issued:
   * the grant covers them no more until an explicit acquire on one of them
   * re-issues it from the verified site session (the table of BRANCH.md, R).
   * While a session stays withdrawn, the live-share check refuses it anyway.
   */
  left?: Set<string>;
}

interface Node {
  key: string;
  attachment: CatalogueAttachment;
  revision: number;
  channels: Set<Channel>;
  link?: Link;
  /** Sids in the last published catalogue slice, to diff removals (§4.3.4). */
  lastSids?: Set<string>;
  /** Authoritatively verified slice when `verifyWorkspace` is configured. */
  verifiedSlice?: CatalogueSlice;
  /** First unanswered check starts a fixed deadline. Infinity means suspended until a real answer. */
  workspaceGrace?: Map<string, number>;
  /** Monotonic sequence guarding async workspace verification against stale overwrites. */
  verifySeq?: number;
  /** The slice that the pages are given while sessions are withdrawn, for the slice it was made from. */
  shown?: { from: CatalogueSlice; withdrawn: ReadonlyMap<string, Mark>; slice: CatalogueSlice };
  /**
   * Sessions withdrawn once, each with what withdrew it: not shared until a list names them again.
   * On the node, with the list it masks, so that a new link keeps it (M3).
   */
  withdrawn?: ReadonlyMap<string, Mark>;
  /** A crossing list cannot revive a refused summary under the same revision. */
  refusedSummaries?: Map<string, string>;
}

/**
 * What withdrew a session: the workstation, on one of its channels, or the list shown, which left
 * it out. A session that only the list left out is shared again as soon as a list shows it, as
 * after a check of its workspace that failed and then passes; one that the workstation withdrew
 * waits until the workstation names it again.
 */
type Mark = 'channel' | 'list';

interface Link {
  phoneChecked?: boolean;
  phoneCall?: { browser: Browser; reply?: (record: Extract<TrunkRecord, { t: 'x-phone-result' }>) => void; cancel?: () => void };
  node: Node;
  socket: BrokerSocket<TrunkFrame>;
  mayOperate: () => boolean;
  catalogue: CatalogueLink;
  credit: CreditLedger;
  channels: Map<number, Channel>;
  /**
   * Channels that no page uses any more, with the session each carried. `at` is when the site
   * closes one that the workstation may still have open: see `#closeLater`.
   */
  retired: Map<number, { sid: string; at?: number; opened: boolean }>;
  /** Revision at open, kept exactly as long as the active or retired channel. */
  revisions: Map<number, string>;
  nextCh: number;
  watching: boolean;
  summaries?: SummaryWatch;
  /** A snapshot is one projection, older than any withdrawal received between its parts and end. */
  snapshotWithdrawals?: Set<string>;
  /** Undefined until the first list of this link, false once the workstation withdrew its list. */
  catalogueReady?: boolean;
  /** A complete list on this link has passed through workspace verification. */
  catalogueChecked?: boolean;
  /** The workstation has not answered the last question of the site: its pages are told so. */
  quiet?: boolean;
}

/** Server-internal snapshot. Re-resolve the reference before each delivery or effect. */
export interface ChatView extends CatalogueAttachment, Identity {
  readonly chatViewRef: string;
  readonly connectionId: string;
  readonly channelId: string;
  readonly ch: number;
  readonly sid: string;
}

export type ChatOutcome = (outcome: 'applied' | 'refused' | 'uncertain', reason?: string) => void;
export type ChatAdmission = 202 | 403 | 409 | 413 | 503;

export interface ChatMutation {
  readonly epoch: number;
  /** The broker sets the controller epoch and the end of the grant of an answer itself. */
  readonly payload: Omit<Extract<ChatCommand, { t: 'sx.input' }>, 'ch' | 'sid'>
    | Omit<Extract<ChatCommand, { t: 'sx.permission' }>, 'ch' | 'sid' | 'epoch' | 'grantExpiresAtMs'>;
  readonly byteCount: number;
  /** The opaque handle of the card an answer is for. The audit keeps only its SHA-256. */
  readonly approvalId?: string;
  /** Re-read live source, consent, capability and request binding synchronously. */
  current(): boolean;
  dispatch(ch: number, finish: ChatOutcome): () => void;
}

interface Mapping {
  chat?: { view: ChatView; socket: Browser['socket']; watch?: ChatWatch };
  link: Link;
  ch: number;
  credit: CreditLedger;
  opened: boolean;
  /** A reset marker can precede the next open without losing any output. */
  missingOutput?: boolean;
  wire: Cursor;
  segment: number;
  /** The acquire sent on this channel and not answered yet. There is one at most: an answer names no request. */
  asking?: Attempt;
}

interface Lease {
  epoch: number;
  idleAt: number;
  graceAt?: number;
  ackThrough: number;
  outcomeThrough: number;
  sentThrough: number;
  pending: Map<number, number>;
  pendingBytes: number;
  opIds: Map<number, string>;
  /** MONDAY.md §4.3.2: `min(session, grant, epoch+cap, v1) − 2 s`, in server time. */
  leaseExpiresAtMs: number;
  /** One dedicated timer per lease, independent of the 1 s sweep. */
  cancelExpiry?: () => void;
}

/**
 * One request for control, from its receipt to the answer of the workstation. Every check, refusal
 * and answer goes through this object. Once it is not the attempt of its channel any more, the
 * request does nothing, whatever a later request does on the same channel.
 */
interface Attempt {
  /** The authorization fence at receipt: a revocation moves the fence. */
  readonly fence: number;
  /** The exact grant it uses. A passkey step sets its own. */
  grant?: ConnectionControlGrant;
  opId?: string;
  /** Set when the workstation is asked: how long it may take, and the deadline its lease will have. */
  asked?: { readonly until: number; readonly leaseExpiresAtMs?: number };
}

interface Sync {
  epoch: number;
  lastAckedInSeq: number;
  replayedThrough: number;
  /** The page comes back on another connection than the lease: it is told of its loss with the answer. */
  lost?: true;
}

interface Channel {
  readonly channelId: string;
  browser: Browser;
  node: Node;
  ch: number;
  sid: string;
  identity?: Identity;
  size: { cols: number; rows: number };
  delivered: Cursor;
  /** The workstation may be ahead. Reopen from delivered before relaying any more output. */
  waitingForObserve?: 'heartbeat' | 'catalogue';
  /** Retained before first admission. It cannot keep an expired workspace row visible. */
  pendingOpen?: boolean;
  credit: CreditLedger;
  browserReady: boolean;
  epochFloor: number;
  mapping?: Mapping;
  parked?: Mapping;
  lease?: Lease;
  attempt?: Attempt;
  acquireOnOpen?: boolean;
  resume?: Pick<Resume, 'epoch' | 'lastAckedInSeq'>;
  sync?: Sync;
  inputChain?: Promise<void>;
}

function sameScope(left: BrowserSession | CatalogueAttachment, right: BrowserSession | CatalogueAttachment): boolean {
  return left.meshId === right.meshId && left.tenantId === right.tenantId && left.userId === right.userId;
}

function sameTerminal(channel: Channel, record: { sid: string; generation?: Generation | number; incarnation: string }): boolean {
  return channel.sid === record.sid && channel.identity?.generation === recordGeneration(record) &&
    channel.identity.incarnation === record.incarnation;
}

/**
 * The workstation binds a channel to one instance, and names that instance only
 * when it grants control: a refusal or a loss carries the channel and the session
 * (shared `term.ctl.state` schema). An instance that is named must be the right one.
 */
function statesControlOf(channel: Channel, record: ControlState): boolean {
  if (record.state !== 'granted' && record.generation === undefined && record.incarnation === undefined) {
    return channel.sid === record.sid;
  }
  return sameTerminal(channel, record);
}

/**
 * Amendment 4 (cond5 B1): the terminal generation is canonically the opaque
 * non-empty string the workstation mints (`randomUUID()`). The broker never
 * renumbers it and never forwards a number h2a would reject; a page still
 * holding a pre-cutover decimal is normalized here, and anything else is a
 * protocol error refused at ingress.
 */
function normalizeGeneration(value: unknown): Generation | undefined {
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return String(value);
  return undefined;
}

/**
 * Amendment 4: the browser records whose address is the terminal identity. They
 * must name the generation at ingress — the broker never guesses it from a
 * channel, because a channel number is not an identity.
 */
function requiresGeneration(t: BrowserRecord['t']): boolean {
  switch (t) {
    case 'resume': case 'term.in': case 'term.ctl': case 'term.stop':
      return true;
    // `term.open` captures the identity from the catalogue; `term.close`,
    // `term.resize` and the connection-level records name no identity of their own.
    case 'term.open': case 'term.close': case 'term.resize': case 'credit': case 'ctl.recover':
      return false;
  }
}

/**
 * The generation of a record the ingress has already normalized. Total by
 * construction — `#fromBrowser` refuses anything `normalizeGeneration` rejects
 * — so the empty fallback is unreachable and never names a terminal.
 */
function recordGeneration(record: { generation?: Generation | number }): Generation {
  return normalizeGeneration(record.generation) ?? '';
}

/**
 * Rows 12–13: the workstation's own error codes are not the browser's. Only a code
 * that is already part of the browser vocabulary is relayed as-is; every other
 * producer-side failure reaches the page as `not-available`.
 */
function browserErrorCode(code: string): BrowserErrorCode {
  switch (code) {
    case 'not-available': case 'not-controller': case 'capacity': case 'audit-unavailable':
    case 'timebox-expired': case 'step-up-required': case 'killed': case 'node-quarantined':
    case 'excluded': case 'stale-incarnation':
    case 'broker-generation-unconfirmed': case 'protocol-error':
      return code;
    default: return 'not-available';
  }
}

function copyCursor(seq: number | null, bytes: number): Cursor {
  return { seq, bytes };
}

function temporaryRefusal(reason: string): boolean {
  return reason === 'broker-generation-unconfirmed' || reason === 'authority-expired' ||
    reason === 'lease-expired' || reason === 'barrier-pending' || reason === 'clock-unqualified' ||
    reason === 'audit-unavailable';
}

function terminalRestriction(reason: string) {
  switch (reason) {
    case 'killed': case 'node-quarantined': case 'public-key-revoked':
    case 'timebox-expired': case 'session-expired': case 'restrictive-pending':
    case 'not-opted-in': case 'stale-incarnation':
      return reason;
  }
}

function retryableTerminalError(record: Err): boolean {
  if (terminalRestriction(record.code)) return false;
  switch (record.code) {
    case 'protocol-error': case 'broker-superseded':
    case 'not-operable': case 'excluded':
      return false;
    default:
      return record.retryable;
  }
}

function mintConnectionId(): string {
  return 'conn_' + randomBytes(16).toString('base64url');
}

export class RemoteBroker {
  readonly #phoneSlots = new Map<string, PhoneSlot>();
  readonly #readModel = new CatalogueReadModel();
  readonly #catalogue: CatalogueTrunkServer;
  readonly #nodes = new Map<string, Node>();
  readonly #browsers = new Map<string, Browser>();
  readonly #losses = new Map<string, LossOrLeaseExpired>();
  readonly #clock: BrokerClock;
  readonly #chatDiscoveryMs: number;
  readonly #audit: BrokerAudit;
  readonly #stepUpGate?: StepUpGatePort;
  readonly #canMutate?: () => boolean | Promise<boolean>;
  readonly #durableAudit: boolean;
  readonly #auditGate?: WriteAheadAuditGate;
  readonly #authorizer: BrokerOperationAuthorizer;
  readonly #v1ExpiresAtMs?: number;
  readonly #controlStateStore?: ControlStateStore;
  readonly #isGenerationConfirmed: () => boolean;
  readonly #isSuperseded?: () => boolean;
  readonly #barrierComplete?: () => boolean;
  readonly #authorityValid?: () => boolean;
  readonly #authorityExpiresAtMs?: () => number | null;
  readonly #clockQualified?: () => boolean;
  readonly #brokerIdentity?: () => { readonly brokerGeneration: number; readonly bootId: string } | undefined;
  readonly #pinnedKeyFingerprint?: string;
  readonly #onRecoveryChallenge?: (challenge: RecoveryChallenge) => void;
  readonly #revokeStepUp?: (siteSessionId: string) => void;
  readonly #verifyWorkspace?: WorkspaceVerifier;
  /** A recheck can succeed while another workspace still holds up publication of the list. */
  readonly #verifiedThrough = new WeakMap<CatalogueRow, number>();
  readonly #personalWorkspace?: PersonalWorkspaceResolver;
  readonly #tickets: ReturnType<typeof createStartTicketRegistry>;
  /** Recovery challenges minted over `/ws/v1`, redeemed by the HTTP routes (§2.4). */
  readonly #recoveryChallenges = new Map<string, RecoveryChallenge>();
  readonly #loggedOutSessions = new Map<string, number>();
  /**
   * r4 §4.3.8 M8 — monotonic process-local authorization fence. Every
   * restrictive transition, authority loss, trunk loss, clock uncertainty or
   * audit-unavailable transition advances it and invalidates every grant,
   * ceremony, ticket and queued forward captured under the old fence.
   */
  #authorizationFence = 0;
  #accepting = true;
  #catalogueRevision = 0;
  #cancelTimer?: () => void;
  #drained?: Promise<void>;

  constructor(clock: BrokerClock, audit: BrokerAudit, options?: RemoteBrokerOptions) {
    this.#clock = clock;
    this.#chatDiscoveryMs = options?.chatDiscoveryMs ?? 2_000;
    this.#audit = audit;
    // MAJOR-7 (server item 12): a step-up gate without durable write-ahead
    // audit would forward acquires without consuming the proof and inputs
    // without an intent. That composition cannot be constructed.
    if (options?.stepUpGate !== undefined && options?.durableAudit !== true) {
      throw new Error('Remote broker requires durableAudit with a step-up gate');
    }
    this.#stepUpGate = options?.stepUpGate;
    this.#canMutate = options?.canMutate;
    this.#durableAudit = options?.durableAudit ?? false;
    this.#v1ExpiresAtMs = options?.v1ExpiresAtMs;
    this.#controlStateStore = options?.controlState;
    this.#isSuperseded = options?.isSuperseded;
    // Supersession wins even if a generation probe still reports the old lease.
    const confirmed = options?.isGenerationConfirmed;
    this.#isGenerationConfirmed = () => !this.#isSuperseded?.() && (!confirmed || confirmed());
    this.#barrierComplete = options?.barrierComplete;
    this.#authorityValid = options?.authorityValid;
    this.#authorityExpiresAtMs = options?.authorityExpiresAtMs;
    this.#clockQualified = options?.clockQualified;
    this.#brokerIdentity = options?.brokerIdentity;
    this.#pinnedKeyFingerprint = options?.pinnedKeyFingerprint;
    this.#onRecoveryChallenge = options?.onRecoveryChallenge;
    this.#revokeStepUp = options?.revokeStepUpAuthorizations;
    this.#verifyWorkspace = options?.verifyWorkspace;
    this.#personalWorkspace = options?.personalWorkspace;
    this.#tickets = options?.stepUpTickets ?? createStartTicketRegistry({ clock });
    this.#auditGate = this.#durableAudit
      ? new WriteAheadAuditGate({
          audit,
          timeoutMs: options?.auditTimeoutMs,
          termInBatchMs: options?.termInBatchMs,
          // BLOCKER-2: every broker intent/outcome carries the claimed
          // (generation, boot) identity for crash reconciliation (SAT-18).
          brokerIdentity: options?.brokerIdentity,
          onAuditUnavailable: () => {
            // r4 §4.3.5 / §4.3.8 M8: the transition into audit-unavailable
            // invalidates every grant, ticket and queued
            // forward (and releases leases). Recovery of the audit sink never
            // restores them.
            this.invalidateAuthorizations('audit-unavailable');
            options?.onAuditUnavailable?.();
          },
        })
      : undefined;
    this.#authorizer = new BrokerOperationAuthorizer({ clock, auditGate: this.#auditGate });
    let catalogue!: CatalogueTrunkServer;
    this.#readModel.installTrunk({ install: (adapter) => { catalogue = adapter; } });
    this.#catalogue = catalogue;
  }

  isAccepting(): boolean {
    return this.#accepting;
  }

  /**
   * §4.3.2 second line: the 1 s sweep. Releases leases and closes `/ws/v1`
   * within ≤ 1 s when `v1ExpiresAtMs` or a `session.expiresAt` is reached;
   * the per-lease timers fire first and independently. `/trunk/v1` links are
   * closed by the trunk adapter alone, notice first, at the same deadline.
   */
  sweep(): void {
    this.#expire();
    this.#enforceRestrictions();
    for (const browser of this.#browsers.values()) this.#publishConnState(browser, true);
    this.#schedule();
  }

  isAuditHealthy(): boolean {
    return this.#auditGate?.isHealthy() ?? true;
  }

  async probeAudit(): Promise<boolean> {
    if (!this.#auditGate || this.#auditGate.isHealthy()) return true;
    const reopened = await this.#auditGate.probe();
    // Startup, a control request or the background sweep can win this race.
    if (reopened) this.#publishAllConnStates();
    return reopened;
  }

  connectBrowser(session: BrowserSession, socket: BrokerSocket<BrowserFrame>, previousId?: string) {
    this.#expire();
    const now = this.#clock.now();
    if (!this.#accepting || !Number.isFinite(session.expiresAt) || session.expiresAt <= now) return undefined;
    if (this.#loggedOutSessions.has(session.siteSessionId)) return undefined;
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) return undefined;
    // §4.3.9 restricted mode: a set latch does NOT refuse the owner's socket —
    // it serves `conn.state` and `ctl.recover` only (§fromBrowser). The
    // operation predicates, not the upgrade, enforce the latch.
    const previous = previousId ? this.#browsers.get(previousId) : undefined;
    if (previous?.session.siteSessionId === session.siteSessionId && previous.session.userId === session.userId &&
        !sameScope(previous.session, session)) this.#endBrowser(previous);
    let browser: Browser;
    if (previous && !previous.socket && previous.session.siteSessionId === session.siteSessionId &&
        sameScope(previous.session, session)) {
      browser = previous;
      browser.session = { ...session };
      browser.catalogue = new BrowserCatalogue();
      browser.sent = 0;
      // S1: a reconnected WebSocket fails closed to observe mode. A later
      // explicit acquire re-issues the grant from the verified site session.
      browser.controlGrant = undefined;
    } else {
      if (this.#browsers.size >= maxBrowsers) return undefined;
      browser = {
        id: mintConnectionId(),
        session: { ...session },
        sent: 0,
        channels: new Map(),
        catalogue: new BrowserCatalogue(),
      };
      this.#browsers.set(browser.id, browser);
    }
    browser.socket = socket;
    browser.phoneId = mintConnectionId();
    this.#audit.record('browser-connected', 1, { connectionId: browser.id });
    // §2.4 step 0: the state hint travels before anything else. In restricted
    // mode the owner is still accepted; only `conn.state` and `ctl.recover` follow.
    this.#publishConnState(browser);
    if (this.restrictedReason() === undefined) {
      for (const node of this.#nodes.values()) this.#watch(node);
    }
    this.#schedule();
    return {
      connectionId: browser.id,
      receive: (record: BrowserRecord) => {
        this.#expire();
        if (this.#accepting && browser.socket === socket) this.#fromBrowser(browser, record);
        this.#schedule();
      },
      disconnect: () => {
        // A late close of a socket already replaced under the same id leaves the tickets of the new one.
        if (browser.socket === socket) {
          this.#tickets.revokeConnection(browser.id);
          if (this.#accepting) this.#dropBrowser(browser, 'disconnected');
        }
        this.#schedule();
      },
    };
  }

  connectTrunk(attachment: CatalogueAttachment, socket: BrokerSocket<TrunkFrame>, mayOperate: () => boolean) {
    this.#expire();
    const { meshId, tenantId, userId, enrolmentRef, nodeId } = attachment;
    const key = JSON.stringify([meshId, tenantId, userId, enrolmentRef, nodeId]);
    if (!this.#accepting) {
      socket.close('draining');
      return undefined;
    }
    // Match connectBrowser: no new trunk link at/after the hard expiry. The
    // trunk adapter refuses its own dials there too; this guard keeps a
    // standalone broker from accepting one the adapter never sees.
    if (this.#v1ExpiresAtMs !== undefined && this.#clock.now() >= this.#v1ExpiresAtMs) {
      socket.close('draining');
      return undefined;
    }
    // r5: a workstation known under another identity (its node id with another key or owner, in
    // the same mesh and tenant) takes every grant, lease and passkey step, once.
    const replaced = [...this.#nodes.values()].some(({ attachment: known, key: was }) =>
      known.nodeId === nodeId && known.meshId === meshId && known.tenantId === tenantId && was !== key);
    for (const stale of this.#nodes.values()) {
      if (stale.link || stale.key === key || stale.attachment.nodeId !== nodeId ||
          !sameScope(stale.attachment, attachment)) continue;
      for (const channel of stale.channels) {
        this.#endObservation(channel, 'not-opted-in');
      }
      this.#readModel.removeAttachment(stale.attachment);
      this.#nodes.delete(stale.key);
    }
    if (replaced) this.invalidateAuthorizations('workstation-replaced');
    let node = this.#nodes.get(key);
    if (!node && this.#nodes.size >= maxNodes) {
      socket.close('protocol-error');
      return undefined;
    }
    node ??= { key, attachment: { meshId, tenantId, userId, enrolmentRef, nodeId }, revision: 0, channels: new Set() };
    if (node.link) this.#dropLink(node.link, 'disconnected');
    this.#nodes.set(key, node);
    const link: Link = {
      node, socket, mayOperate, catalogue: this.#catalogue.onAdmitted(node.attachment),
      credit: new CreditLedger(), channels: new Map(), retired: new Map(), revisions: new Map(), nextCh: 2, watching: false,
    };
    node.link = link;
    this.#audit.record('trunk-connected', 1, { nodeId });
    this.#watch(node);
    for (const channel of node.channels) {
      if (channel.browser.socket) this.#openMapping(channel);
    }
    this.#schedule();
    return {
      receive: (record: TrunkRecord, bytes?: number) => {
        this.#expire();
        if (this.#accepting && link.node.link === link) this.#fromTrunk(link, record, bytes);
        this.#schedule();
      },
      disconnect: () => {
        if (this.#accepting && link.node.link === link) this.#dropLink(link, 'disconnected');
        this.#schedule();
      },
      quiet: (quiet: boolean) => {
        this.#expire();
        if (this.#accepting && link.node.link === link) this.#quiet(link, quiet);
        this.#schedule();
      },
    };
  }

  /**
   * RESULTS #15: the workstation left a question of the site without an answer. Its pages are
   * told at once that it is away, as when its link ends, instead of 45 s later; what it sends
   * meanwhile is not shown, so that nothing is lost on the screen. If it answers again, this
   * link ends: the workstation dials again at once, and each page takes up its terminal, and
   * its control, from what it last received, as after any cut of the link.
   */
  #quiet(link: Link, quiet: boolean): void {
    if (!quiet) {
      if (link.quiet) this.#dropLink(link, 'disconnected');
      return;
    }
    if (link.quiet) return;
    link.quiet = true;
    link.phoneCall?.cancel?.();
    this.#audit.record('link-quiet', 1, { nodeId: link.node.attachment.nodeId });
    if (link.node.revision) {
      link.node.revision = ++this.#catalogueRevision;
      for (const browser of this.#browsers.values()) {
        if (sameScope(browser.session, link.node.attachment)) this.#publish(browser);
      }
    }
    // A page told away reads no grant: a request asked on this link ends now. Its `asking` stays,
    // so that a grant that comes meanwhile goes back (`#granted`). Leases are kept.
    for (const channel of link.channels.values()) {
      const attempt = channel.attempt;
      if (attempt?.asked && channel.mapping?.link === link) this.#answered(channel, attempt, 'refused-held', 'link-quiet');
    }
  }

  /** Releases every active remote controller lease without terminating local CLI processes (SAT-12). */
  releaseAllLeases(state: Loss = 'released'): void {
    for (const browser of this.#browsers.values()) {
      for (const channel of browser.channels.values()) {
        if (channel.lease) this.#release(channel, state);
      }
    }
    this.#schedule();
  }

  /**
   * r4 §4.3.8 M8 — advance the authorization fence and invalidate every grant,
   * start ticket, queued forward and lease captured under the
   * previous fence. Called on every global restrictive transition (kill,
   * quarantine, key revocation, broker-known opt-out), authority loss, trunk
   * loss, clock uncertainty and transition into audit-unavailable.
   */
  invalidateAuthorizations(reason: string): void {
    this.#authorizationFence += 1;
    for (const key of this.#phoneSlots.keys()) this.#dropPhoneSlot(key);
    for (const { link } of this.#nodes.values()) link?.phoneCall?.cancel?.();
    for (const browser of this.#browsers.values()) {
      browser.controlGrant = undefined;
      this.#tickets.revokeConnection(browser.id);
      for (const channel of browser.channels.values()) {
        // Idle channels have no output frame on which to notice the cut.
        if (reason === 'authority-expired' || reason === 'generation-unconfirmed' || reason === 'clock-uncertain') {
          channel.waitingForObserve = 'heartbeat';
          channel.acquireOnOpen = false;
        }
        // MAJOR-2: a request that the workstation was asked stays for its answer: a
        // delayed `granted` must release the workstation epoch and answer the browser
        // with a loss state, not drop the link. The bumped fence above makes it stale.
        if (!channel.attempt?.asked) channel.attempt = undefined;
      }
    }
    this.releaseAllLeases('released');
    this.#audit.record('authorizations-invalidated', 1, { reason });
    this.#publishAllConnStates();
    this.#enforceRestrictions();
    this.#schedule();
  }

  /** Unconditional emergency kill: releases leases, clears grants, and ends browser connections (S3). */
  killAll(): void {
    // M8: a kill invalidates every grant and ticket first.
    this.invalidateAuthorizations('killed');
    for (const browser of [...this.#browsers.values()]) {
      try { this.#revokeStepUp?.(browser.session.siteSessionId); } catch { /* best-effort */ }
      this.#endBrowser(browser, 'killed');
    }
    this.#tickets.sweep(() => false);
    this.#schedule();
  }

  /**
   * MONDAY.md §4.3.4 / SAT-19 — `h2a remote off <sid>` (and `cat.delta` removal,
   * `term.closed { reason: 'opt-out' }`): close the browser subscriptions and
   * revoke the lease at once, not after the next catalogue poll.
   */
  revokeShare(sid: string): void {
    for (const node of this.#nodes.values()) {
      if (this.#refuseSummary(node, sid) && node.link) this.#publishSummaries(node.link);
    }
    let touched = false;
    for (const browser of this.#browsers.values()) {
      for (const channel of [...browser.channels.values()]) {
        if (channel.sid !== sid) continue;
        touched = true;
        if (channel.lease) this.#release(channel, 'released');
        this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid, reason: 'opt-out' });
        this.#remove(channel);
      }
    }
    if (touched) this.#shareRevoked([sid]);
    else this.#audit.record('share-revoked', 1, { sid });
    this.#schedule();
  }

  #shareRevoked(sids: readonly string[]): void {
    // r4 M7/M8: a broker-known opt-out invalidates ALL browser control grants
    // and pending ceremonies on this broker (the v1 conservative global rule),
    // plus the session's library step-up authorizations.
    this.invalidateAuthorizations('share-revoked');
    for (const browser of this.#browsers.values()) {
      try { this.#revokeStepUp?.(browser.session.siteSessionId); } catch { /* best-effort */ }
    }
    for (const sid of sids) this.#audit.record('share-revoked', 1, { sid });
  }

  /**
   * The one way a session stops being shared (the table of BRANCH.md): the workstation withdraws
   * it on one of its channels, open, opening, left behind or retired (`opt-out`), or its list
   * names it no more (`null`: loss of opt-in without a confirmed opt-out). Every page of these sessions leaves
   * first, and their channels with no frame back: the workstation retires them itself, and a
   * frame for one it has retired cuts its link (M4, FL8). Both events take only the session's
   * own rights (FL13), even after the last page leaves. A session is withdrawn once
   * until a list names it again (M1); the mark is on the node, which a new link keeps (M3).
   */
  #withdraw(node: Node, sids: readonly string[], reason: 'opt-out' | 'not-opted-in' | null): void {
    const link = node.link;
    for (const sid of sids) {
      node.workspaceGrace?.delete(sid);
      if (reason) this.#refuseSummary(node, sid);
      else link?.summaries?.forget(sid);
    }
    // A failed page write drops the whole browser synchronously. Detach the entire batch
    // before that can close any of these channels back to the workstation.
    const detached = new Map<Channel, Lease | undefined>();
    for (const channel of [...node.channels]) {
      if (!sids.includes(channel.sid)) continue;
      detached.set(channel, this.#forgetLease(channel, 'released', false));
      this.#closeParked(channel, true);
      this.#unmap(channel, true, true);
      this.#remove(channel);
    }
    for (const [channel, lease] of detached) {
      if (lease) this.#notifyLoss(channel, lease.epoch, 'released');
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid, reason: reason ?? 'not-opted-in' });
    }
    // An asynchronous workspace refusal can be the last event on this link.
    if (detached.size) this.#schedule();
    if (reason) for (const sid of sids) link?.snapshotWithdrawals?.add(sid);
    const marks = new Map(node.withdrawn);
    const fresh = sids.filter((sid) => !marks.has(sid));
    // A withdrawal on a channel holds over a mark that the list left.
    const marked = reason ? sids.filter((sid) => marks.get(sid) !== 'channel') : fresh;
    for (const sid of marked) marks.set(sid, reason ? 'channel' : 'list');
    if (marks.size > maxWithdrawn) {
      // A cached row could become operable if its mark were evicted. Each projection
      // holds at most 512 rows, so there is always obsolete history to discard first.
      const pinned = new Set(link?.snapshotWithdrawals);
      for (const row of this.#readModel.read(node.attachment)?.rows ?? []) pinned.add(row.sid);
      for (const row of node.verifiedSlice?.rows ?? []) pinned.add(row.sid);
      for (const [sid, mark] of marks) {
        if (marks.size <= maxWithdrawn) break;
        if (mark !== 'channel' || !pinned.has(sid)) marks.delete(sid);
      }
    }
    if (marked.length) node.withdrawn = marks;
    if (!fresh.length) return;
    this.#left(fresh);
    for (const sid of fresh) this.#audit.record('share-revoked', 1, { sid });
    if (!node.revision || node.link !== link) return;
    node.revision = ++this.#catalogueRevision;
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  /**
   * A withdrawal or workspace timeout takes only the affected sessions' rights.
   * No grant covers them any more until an explicit acquire on each re-issues
   * one from the verified site session; the grants and leases of every other
   * session stay as they are.
   */
  #left(sids: readonly string[]): void {
    for (const browser of this.#browsers.values()) {
      const left = new Set(browser.left);
      for (const sid of sids) {
        left.delete(sid);
        left.add(sid);
      }
      // As many as the node remembers; past them, the grant goes whole rather than cover one again.
      if (left.size > maxWithdrawn) browser.controlGrant = undefined;
      browser.left = new Set([...left].slice(-maxWithdrawn));
    }
    this.#tickets.sweep((intent) => intent.kind !== 'operate-acquire' || !sids.includes(intent.sid));
  }

  /**
   * Drops every `/trunk/v1` link, which in turn releases the leases it carried.
   * Used when the broker generation is no longer confirmed (§4.3.9): a stale
   * broker partitioned from the database must stop streaming so a kill pressed
   * on the other broker is not defeated by it.
   */
  closeTrunk(): void {
    for (const node of [...this.#nodes.values()]) {
      if (node.link) this.#dropLink(node.link, 'disconnected');
    }
    this.releaseAllLeases('lost-link');
    this.#publishAllConnStates();
    this.#schedule();
  }

  /** Re-reads durable control state and re-publishes `conn.state` on change. */
  refreshConnState(): void {
    this.#publishAllConnStates();
    this.#enforceRestrictions();
    if (this.restrictedReason() !== undefined) this.closeTrunk();
    this.#schedule();
  }

  logout(siteSessionId: string, expiresAt: number): void {
    for (const [key, slot] of this.#phoneSlots) if (slot.session === siteSessionId) this.#dropPhoneSlot(key);
    // An HTTP upgrade may already hold verified claims before auth revokes them.
    if (Number.isFinite(expiresAt) && expiresAt > this.#clock.now()) {
      const previous = this.#loggedOutSessions.get(siteSessionId) ?? 0;
      this.#loggedOutSessions.set(siteSessionId, Math.max(previous, expiresAt));
    }
    for (const browser of [...this.#browsers.values()]) {
      if (browser.session.siteSessionId === siteSessionId) this.#endBrowser(browser);
    }
    this.#schedule();
  }

  /**
   * MONDAY.md §7 item 2 drain order: stop accepting connections → release
   * leases → close `/ws/v1` and `/trunk/v1` → persist every pending
   * restrictive transition → close the HTTP listener → write the clean-stop
   * marker → exit. The bracket here does the first three and the fourth; the
   * caller (`main.stop`) closes the listener and writes the marker, so a
   * marker failure is diagnostic. The successor still waits behind its barrier.
   */
  drain(): Promise<void> {
    if (this.#drained) return this.#drained;
    // 1. Stop accepting new operations.
    this.#accepting = false;
    this.#cancelTimer?.();
    this.#authorizer.clear();
    const sockets = [
      ...[...this.#browsers.values()].flatMap(({ socket }) => socket ? [socket] : []),
      ...[...this.#nodes.values()].flatMap(({ link }) => link ? [link.socket] : []),
    ];
    // 2. Release every lease, without terminating any local CLI process.
    this.#audit.record('draining');
    // m3: a request still waiting ends now, and says so before what was written is flushed.
    // Its channel closes below: no answer of the workstation can give it control any more.
    for (const browser of this.#browsers.values()) {
      for (const channel of browser.channels.values()) {
        const attempt = channel.attempt;
        channel.attempt = undefined;
        if (attempt?.asked) this.#ctlOutcome(channel, attempt, 'refused', 'draining');
      }
    }
    for (const node of this.#nodes.values()) {
      for (const channel of node.channels) this.#remove(channel);
      node.link?.catalogue.disconnect();
      this.#readModel.removeAttachment(node.attachment);
    }
    this.#nodes.clear();
    this.#browsers.clear();
    this.#losses.clear();
    this.#auditGate?.close();
    // 3. Flush what was written, then close the sockets.
    this.#drained = this.#flushAndClose(sockets);
    return this.#drained;
  }

  async #flushAndClose(sockets: BrokerSocket<BrowserFrame | TrunkFrame>[]): Promise<void> {
    let cancelDeadline = () => {};
    const deadline = new Promise<void>((resolve) => { cancelDeadline = this.#clock.schedule(drainMs, resolve); });
    try {
      await Promise.race([
        deadline,
        Promise.allSettled([...sockets.map(async (socket) => socket.flush()), this.#audit.flush()]),
      ]);
    } finally {
      cancelDeadline();
      for (const socket of sockets) socket.close('draining');
    }
  }

  #hasValidControlGrant(browser: Browser, sid?: string): boolean {
    const grant = browser.controlGrant;
    if (!grant) return false;
    const now = this.#clock.now();
    if (grant.connectionId !== browser.id ||
        grant.siteSessionId !== browser.session.siteSessionId ||
        grant.userId !== browser.session.userId ||
        grant.expiresAtMs <= now ||
        browser.session.expiresAt <= now) {
      browser.controlGrant = undefined;
      return false;
    }
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) {
      browser.controlGrant = undefined;
      return false;
    }
    // The grant still holds for the other sessions: a session that a list left
    // is covered again only by an explicit acquire that re-issues the grant.
    return sid === undefined || !browser.left?.has(sid);
  }

  /**
   * MONDAY.md §4.3.9 restricted mode: while a latch is set the authenticated
   * owner is still accepted but receives only `conn.state` and the
   * `ctl.recover` exchange — no catalogue, no `term.*`.
   */
  restrictedReason(): RestrictedReason | undefined {
    if (!this.#isGenerationConfirmed()) return 'broker-generation-unconfirmed';
    const snap = this.#controlStateStore?.snapshot();
    if (!snap) return undefined;
    if (!snap.persisted) return 'broker-generation-unconfirmed';
    if (snap.killed) return 'killed';
    if (snap.quarantined) return 'node-quarantined';
    return undefined;
  }

  /**
   * r4 §4.3.9: `true` while the predecessor barrier has not completed (or the
   * generation is unconfirmed). The data plane is restricted then even when no
   * durable latch is set; `brokerFencePending` is published on `conn.state`.
   */
  brokerFencePending(): boolean {
    if (!this.#isGenerationConfirmed()) return true;
    if (this.#barrierComplete !== undefined && !this.#barrierComplete()) return true;
    return false;
  }

  #connState(browser: Browser, waiting = false): ConnState {
    // The final hint before disconnect distinguishes an actual takeover
    // from temporary loss of confirmation without changing terminal errors.
    const restricted = this.#isSuperseded?.() ? 'broker-superseded' : this.restrictedReason();
    const fencePending = this.brokerFencePending() || (waiting && this.isAuditHealthy());
    const reason = restricted ?? (fencePending ? 'broker-fence-pending' : !this.isAuditHealthy() ? 'audit-unavailable' : undefined);
    const grant = !reason && this.#hasValidControlGrant(browser) ? browser.controlGrant : undefined;
    // Routine-control policy projection: the broker will issue (or renew) the
    // connection grant from this live, server-verified passkey session at the
    // next explicit acquire. Hint only — every request re-checks server-side.
    const now = this.#clock.now();
    const controlFromSiteSession = reason === undefined && browser.session.passkeyVerified === true &&
      browser.session.expiresAt > now && (this.#v1ExpiresAtMs === undefined || now < this.#v1ExpiresAtMs);
    const snap = this.#controlStateStore?.snapshot();
    // Local fences take effect immediately. Only a committed stop may be
    // presented as an owner decision, including the final hint before close.
    const latches: ConnLatch[] = [];
    if (snap?.persisted && snap.killed) latches.push('killed');
    if (snap?.persisted && snap.quarantined) latches.push('quarantined');
    const control: ConnState['control'] = latches[0] ?? 'active';
    // UI hint only: recovery is plausibly available when a latch is durably set,
    // nothing is unpersisted, and the broker holds authority past the barrier.
    const recoveryAvailable = latches.length > 0 && (snap?.persisted ?? false) &&
      !fencePending && this.isAuditHealthy() && (this.#authorityValid === undefined || this.#authorityValid());
    return {
      t: 'conn.state',
      ch: 0,
      ...(!reason && { phone: browser.phoneId }),
      mode: reason === undefined ? 'full' : 'restricted',
      ...(reason && { reason }),
      ...(snap?.persisted && snap.lastStop && { lastStop: snap.lastStop }),
      controlGrant: grant !== undefined,
      controlFromSiteSession,
      ...(grant ? { grantExpiresAtMs: grant.expiresAtMs } : {}),
      control,
      latches,
      persisted: snap?.persisted ?? true,
      ...(snap?.orderId && { orderId: snap.orderId }),
      // Decimal string, never a JSON number or bigint (§2.4 wire constants).
      stateGeneration: snap ? String(snap.stateGeneration) : null,
      brokerFencePending: fencePending,
      recoveryAvailable,
    };
  }

  /** Pushes `conn.state` at open and on every change (§2.4 step 0). */
  #publishConnState(browser: Browser, onlyChanged = false): void {
    if (!browser.socket) return;
    const waiting = [...browser.channels.values()].some(c => c.browserReady && c.waitingForObserve === 'heartbeat');
    const state = this.#connState(browser, waiting);
    const key = JSON.stringify(state);
    if (onlyChanged && key === browser.lastConnState) return;
    if (this.#sendBrowser(browser, state)) browser.lastConnState = key;
  }

  #publishAllConnStates(): void {
    for (const browser of this.#browsers.values()) this.#publishConnState(browser);
  }

  /** `BASE` of §4.3.7 (r4: OWNER + AUTHORITY + timebox + latches + key), in-memory. */
  #base(browser: Browser, nowMs = this.#clock.now()): PredicateDecision {
    const snap = this.#controlStateStore?.snapshot();
    // MINOR-2: the predicate states the pinned-key term as written. Without
    // a pinned fingerprint the term is vacuous (as before); the trunk
    // handshake, link closures and the permissive CAS enforce it regardless.
    const pinned = this.#pinnedKeyFingerprint;
    const keyRevoked = pinned !== undefined && (this.#controlStateStore?.isKeyRevoked(pinned) ?? false);
    const latch = this.#controlStateStore === undefined
      ? undefined
      : snap?.killed
        ? 'killed' as const
        : snap?.quarantined
          ? 'quarantined' as const
          : undefined;
    const generationConfirmed = this.#isGenerationConfirmed();
    const authorityValid = this.#authorityValid === undefined || this.#authorityValid();
    const barrierComplete = this.#barrierComplete === undefined || this.#barrierComplete();
    const clockQualified = this.#clockQualified === undefined || this.#clockQualified();
    const authorityExpiresAtMs = this.#authorityExpiresAtMs?.() ?? undefined;
    return evaluateBase({
      nowMs,
      sessionExpiresAtMs: browser.session.expiresAt,
      ...(this.#v1ExpiresAtMs !== undefined ? { v1ExpiresAtMs: this.#v1ExpiresAtMs } : {}),
      controlActive: latch === undefined,
      latch,
      keyRevoked,
      brokerGenerationConfirmed: generationConfirmed && authorityValid,
      clockQualified,
      ...(authorityExpiresAtMs !== undefined && authorityExpiresAtMs !== null ? { authorityExpiresAtMs } : {}),
      barrierComplete,
      unpersistedRestrictive: snap !== undefined && !snap.persisted,
    });
  }

  /**
   * r4 §4.3.4: the `shareRevision` of the live catalogue row naming exactly
   * this `(sid, generation, incarnation)`, captured at authorization time so
   * every forwarded session operation carries the current share revision.
   */
  #visibleSlice(attachment: CatalogueAttachment): CatalogueSlice | undefined {
    const { meshId, tenantId, userId, enrolmentRef, nodeId } = attachment;
    const node = this.#nodes.get(JSON.stringify([meshId, tenantId, userId, enrolmentRef, nodeId]));
    const base = this.#verifyWorkspace ? node?.verifiedSlice : this.#readModel.read(attachment);
    // B1 (r2), M3: a withdrawn session is not shared, whatever an older row says, also offline.
    const withdrawn = node?.withdrawn;
    if (!base || !node || !withdrawn?.size) return base;
    if (node.shown?.from !== base || node.shown.withdrawn !== withdrawn) {
      const rows = base.rows.map((row) => withdrawn.has(row.sid) ? Object.freeze({ ...row, operable: false, excluded: true }) : row);
      node.shown = { from: base, withdrawn, slice: Object.freeze({ ...base, rows: Object.freeze(rows) }) };
    }
    return node.shown.slice;
  }

  #shareRevisionOf(
    attachment: CatalogueAttachment, sid: string, generation: Generation, incarnation: string,
  ): string | undefined {
    const row = this.#visibleSlice(attachment)?.rows.find((r) =>
      r.sid === sid && String(r.generation ?? '') === String(generation) && (r.incarnation ?? '') === incarnation);
    return row?.shareRevision;
  }

  /**
   * MAJOR-1 (r4 §4.3.4): the exact catalogue identity a fresh `term.open`
   * must carry. Every forwarded session operation carries the captured
   * `(generation, incarnation, shareRevision)` the workstation must match —
   * a fresh open with no capturable identity is refused, never forwarded
   * bare.
   */
  #freshObserveIdentity(attachment: CatalogueAttachment, sid: string): Identity | undefined {
    const rows = this.#visibleSlice(attachment)?.rows.filter(
      (row) => row.sid === sid && row.operable,
    ) ?? [];
    if (rows.length === 0) return undefined;
    const row = rows[0]!;
    const gen = normalizeGeneration(row.generation);
    if (gen === undefined) return undefined;
    if (typeof row.incarnation !== 'string' || row.incarnation.length === 0) return undefined;
    const identity: Identity = { generation: gen, incarnation: row.incarnation };
    if (row.shareRevision !== undefined) identity.shareRevision = row.shareRevision;
    return identity;
  }

  /**
   * Opt-in lookup bound to the exact `(sid, generation, incarnation)` of the
   * live catalogue row (§4.3.4). A `sid` present under another incarnation or
   * generation is `stale`, never a match.
   */
  #optInOf(attachment: CatalogueAttachment): (target: TerminalTarget) => OptInLookup {
    const rows = this.#visibleSlice(attachment)?.rows ?? [];
    return (target) => {
      const sameSid = rows.filter((row: CatalogueRow) => row.sid === target.sid);
      if (sameSid.length === 0) return { kind: 'absent' };
      const exact = sameSid.find((row) =>
        String(row.generation ?? '') === String(target.generation) &&
        (row.incarnation ?? '') === (target.incarnation ?? ''));
      if (!exact) return { kind: 'stale' };
      return { kind: 'present', row: exact };
    };
  }

  /**
   * `PredicateRefusal` → wire `ControlRefusalReason`. Exhaustive on purpose: a
   * new predicate reason fails to compile until it is given a wire spelling.
   */
  #refusalReason(decision: Extract<PredicateDecision, { ok: false }>): ControlRefusalReason {
    switch (decision.reason) {
      // Codes the workstation already understands keep their exact spelling.
      case 'killed': return 'killed';
      case 'node-quarantined': return 'node-quarantined';
      case 'broker-generation-unconfirmed': return 'broker-generation-unconfirmed';
      case 'authority-expired': return 'broker-generation-unconfirmed';
      case 'barrier-pending': return 'recovery-unavailable';
      case 'clock-unqualified': return 'recovery-unavailable';
      case 'restrictive-pending': return 'recovery-unavailable';
      case 'step-up-pending': return 'step-up-required';
      case 'refused-state-changed': return 'refused-state-changed';
      case 'lease-too-short': return 'lease-too-short';
      case 'stale-incarnation': return 'stale-incarnation';
      case 'refused-held': return 'refused-held';
      case 'audit-unavailable': return 'audit-unavailable';
      case 'recovery-unavailable': return 'recovery-unavailable';
      // §4.3.7: a `timebox` expiry and a `v1` expiry are distinct budgets.
      case 'timebox-expired': return 'timebox-expired';
      case 'session-expired': return 'v1-timebox-expired';
      // No equivalent code on the wire: the operator sees one unavailability code.
      case 'not-controller': return 'refused-state-changed';
      case 'lease-expired': return 'refused-state-changed';
      case 'not-opted-in': return 'excluded';
      case 'public-key-revoked': return 'refused-state-changed';
      case 'step-up-required': return 'step-up-required';
      case 'payload-too-large': return 'refused-state-changed';
      case 'invalid-origin': return 'refused-state-changed';
      case 'disallowed-terminal-reply': return 'refused-state-changed';
      case 'rate-limited': return 'refused-state-changed';
      case 'invalid-size': return 'refused-state-changed';
    }
  }

  #fromBrowser(browser: Browser, record: BrowserRecord): void {
    // §2.4 phase 1: a recovery request names no channel — it is connection level,
    // outside the `ch >= 1` channel space. It is the only record served while a
    // latch is set, so it is dispatched before every other gate.
    if (record.t === 'ctl.recover') {
      this.#recover(browser, record);
      return;
    }
    if (!ordinal(record.ch, 1)) return this.#dropBrowser(browser, 'protocol-error');
    // Amendment 4: every terminal-addressed record names the opaque generation.
    // Normalize (or refuse) it once, before any channel lookup, so nothing
    // downstream ever compares a number against the string identity. A record
    // that addresses a terminal without one is refused here, not answered
    // `stale-incarnation` against a channel the page never named; the normalized
    // value replaces the decoded record instead of rewriting it in place.
    const named = 'generation' in record ? record.generation : undefined;
    if (named === undefined) {
      if (requiresGeneration(record.t)) return this.#dropBrowser(browser, 'protocol-error');
    } else {
      const generation = normalizeGeneration(named);
      if (generation === undefined) return this.#dropBrowser(browser, 'protocol-error');
      record = { ...record, generation } as BrowserRecord;
    }
    // §4.3.9 restricted mode: only `conn.state` and the recovery challenge are
    // served — no catalogue, no `term.*`. Emergency `release` still works.
    const restriction = this.restrictedReason();
    // Keep the page's credit, including the window right behind an admitted
    // open. A restricted connection grants no new credit to the workstation.
    const channel = browser.channels.get(record.ch);
    if (record.ch > 1 && record.t === 'credit') {
      if (!channel) return;
      if (!channel.credit.accept(record)) this.#dropBrowser(browser, 'protocol-error');
      else if (!restriction) this.#grantTerminal(channel);
      return;
    }
    if (record.ch > 1 && record.t === 'term.close') {
      if (channel?.sid === record.sid) this.#remove(channel);
      return;
    }
    // A page retry can cross the site's open on the wire. Neither replace
    // its cursor nor reject the channel while the workstation is answering.
    if (record.t === 'term.open' && channel?.pendingOpen && channel.mapping && channel.sid === record.sid &&
        channel.node.attachment.nodeId === record.nodeId) return;
    // A managed retry owns the existing page's cursor. A duplicate resume
    // cannot replace it, and no command is queued behind the missing list.
    if (channel?.waitingForObserve && channel.browserReady && !(record.t === 'term.ctl' && record.action === 'release')) {
      const base = this.#base(browser);
      if (!base.ok && terminalRestriction(base.reason)) return this.#endObservation(channel, base.reason);
      this.#sendChannel(channel, { t: 'err', ch: channel.ch, retryable: true, resuming: true,
        code: base.ok ? 'not-available' : this.#observeErrorCode(base) });
      return;
    }
    if (restriction !== undefined) {
      if (restriction === 'broker-generation-unconfirmed' && !this.#isSuperseded?.() &&
          record.t === 'term.open' && record.ch > 1 && !channel) return this.#open(browser, record);
      if (record.t === 'term.ctl' && record.action === 'release') {
        if (channel?.lease?.epoch === record.epoch) this.#release(channel, 'released');
        return;
      }
      if (record.t === 'credit' || record.t === 'term.close') return;
      const retryable = restriction === 'broker-generation-unconfirmed';
      if (retryable && channel?.browserReady &&
          record.t !== 'term.open' && record.t !== 'resume') return this.#retryChannel(channel, restriction);
      this.#sendBrowser(browser, { t: 'err', ch: record.ch, code: restriction, retryable });
      return;
    }
    if (record.ch === 1) {
      if (record.t !== 'credit' || !browser.catalogue.credit.accept(record)) {
        this.#dropBrowser(browser, 'protocol-error');
      } else {
        this.#publish(browser);
      }
      return;
    }
    switch (record.t) {
      case 'term.open':
      case 'resume':
        this.#open(browser, record, channel);
        return;
      case 'term.ctl':
        if (channel && sameTerminal(channel, record)) this.#control(channel, record);
        else if (channel?.identity && !sameTerminal(channel, record)) {
          // §7 item 6: a term.* that does not match the current row's
          // (generation, incarnation) is answered stale-incarnation.
          this.#sendBrowser(browser, { t: 'err', ch: record.ch, code: 'stale-incarnation', retryable: false });
        }
        return;
      case 'term.in':
        this.#input(browser, channel, record);
        return;
      case 'term.resize':
        this.#resize(browser, channel, record);
        return;
      case 'term.stop':
        this.#stop(browser, channel, record);
    }
  }

  /**
   * §2.4 phase 1 — mint the single-use recovery challenge over the live socket,
   * capturing `stateGeneration` and reusing the acquire start-ticket path, so
   * there is exactly one way to start any ceremony.
   *
   * Phase 1 checks that a recovery is *plausibly available* and captures the
   * generation; it never compares that generation, because no proof exists yet.
   * The compare-and-swap is phase 3, against the generation stored in this
   * challenge, so a kill or quarantine that lands in between makes it `409`.
   */
  #recover(browser: Browser, record: RecoverRequest): void {
    const op = record.op;
    if (op !== 'reactivate' && op !== 'unquarantine') {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    const snap = this.#controlStateStore?.snapshot();
    const now = this.#clock.now();
    const generationConfirmed = this.#isGenerationConfirmed();
    const refuse = (reason: ControlRefusalReason | undefined): void => {
      this.#audit.record('control-refused', 1, {
        connectionId: browser.id,
        reason: reason ?? 'recovery-unavailable',
      });
      this.#sendBrowser(browser, {
        t: 'ctl.recover.state', ch: 0, op, state: 'refused',
        ...(reason !== undefined ? { reason } : {}),
      });
    };
    if (!snap) return refuse('recovery-unavailable');
    // r4 M1: phase 1 evaluates `recover-init` — never the proof it creates, and
    // never `BASE` (a latch is set by definition). Before the predecessor
    // barrier completes, no challenge is issued at all.
    const latchSet = op === 'unquarantine' ? snap.quarantined : snap.killed;
    const init = evaluateRecoverInit({
      nowMs: now,
      sessionExpiresAtMs: browser.session.expiresAt,
      ...(this.#v1ExpiresAtMs !== undefined ? { v1ExpiresAtMs: this.#v1ExpiresAtMs } : {}),
      ownerOk: true,
      brokerGenerationConfirmed: generationConfirmed,
      clockQualified: this.#clockQualified === undefined || this.#clockQualified(),
      authorityExpiresAtMs: this.#authorityExpiresAtMs?.() ?? undefined,
      barrierComplete: this.#barrierComplete === undefined || this.#barrierComplete(),
      targetedLatchSet: latchSet,
      databaseReachable: snap.persisted,
      auditHealthy: this.#auditGate?.isHealthy() ?? true,
      pendingRestrictive: !snap.persisted,
      // MINOR-2: phase 1 checks the pinned key's revocation, exactly as the
      // CAS does with the real fingerprint. Without a pinned fingerprint the
      // term stays vacuous (as before).
      keyEligible: this.#pinnedKeyFingerprint === undefined ||
        !snap.revokedNodeFingerprints.includes(this.#pinnedKeyFingerprint),
      supersededOrDraining: !this.#accepting || !this.#isGenerationConfirmed(),
    });
    if (!init.ok) return refuse(this.#refusalReason(init));

    const recoveryChallengeId = randomBytes(16).toString('base64url');
    const identity = this.#brokerIdentity?.();
    const intent = recoveryIntent({
      meshId: browser.session.meshId,
      op,
      connectionId: browser.id,
      siteSessionId: browser.session.siteSessionId,
      userId: browser.session.userId,
      recoveryChallengeId,
      stateGeneration: snap.stateGeneration,
    });
    const ticket = this.#tickets.issue(intent, { nowMs: now });
    const challenge: RecoveryChallenge = {
      op,
      connectionId: browser.id,
      siteSessionId: browser.session.siteSessionId,
      userId: browser.session.userId,
      recoveryChallengeId,
      stateGeneration: snap.stateGeneration,
      targetId: intent.targetId,
      startTicket: ticket.startTicket,
      ticketExpiresAtMs: ticket.ticketExpiresAtMs,
      challengeExpiresAtMs: now + challengeTtlMs,
      brokerGeneration: identity?.brokerGeneration ?? 0,
      bootId: identity?.bootId ?? '',
      authorizationFence: this.#authorizationFence,
      state: 'issued',
    };
    this.#recoveryChallenges.set(recoveryChallengeId, challenge);
    this.#pruneRecoveryChallenges(now);
    this.#audit.record('control-recover-challenged', 1, { connectionId: browser.id, reason: op });
    this.#onRecoveryChallenge?.(challenge);
    this.#sendBrowser(browser, {
      t: 'ctl.recover.state',
      ch: 0,
      op,
      state: 'step-up-required',
      recoveryChallengeId,
      startTicket: ticket.startTicket,
      // r4: decimal string on the wire.
      stateGeneration: String(snap.stateGeneration),
      ticketExpiresAtMs: ticket.ticketExpiresAtMs,
      expiresAtMs: challenge.challengeExpiresAtMs,
    });
  }

  #pruneRecoveryChallenges(nowMs: number): void {
    for (const [id, challenge] of this.#recoveryChallenges) {
      if (nowMs >= challenge.challengeExpiresAtMs || challenge.state === 'consumed' || challenge.state === 'cancelled') {
        this.#recoveryChallenges.delete(id);
      }
    }
    while (this.#recoveryChallenges.size > 64) {
      this.#recoveryChallenges.delete(this.#recoveryChallenges.keys().next().value!);
    }
  }

  /**
   * r4 M2 — reserves a recovery challenge for ONE consumption attempt without
   * removing it (`checking`). A pending attempt returns `undefined` here; only
   * a definitive outcome completes or cancels the challenge.
   */
  reserveRecoveryChallenge(id: string): RecoveryChallenge | undefined {
    const challenge = this.#recoveryChallenges.get(id);
    if (!challenge) return undefined;
    if (this.#clock.now() >= challenge.challengeExpiresAtMs) return undefined;
    if (challenge.state === 'checking' || challenge.state === 'consumed' || challenge.state === 'cancelled') {
      return undefined;
    }
    if (challenge.authorizationFence !== this.#authorizationFence) return undefined;
    challenge.state = 'checking';
    return challenge;
  }

  /** MAJOR-5: `true` while a concurrent execution holds this challenge (`checking`). */
  isRecoveryChallengeContended(id: string): boolean {
    const challenge = this.#recoveryChallenges.get(id);
    return challenge !== undefined && challenge.state === 'checking' &&
      this.#clock.now() < challenge.challengeExpiresAtMs;
  }

  /** r4 §4.3.8 M8: the current authorization fence, captured into grants and challenges. */
  authorizationFence(): number {
    return this.#authorizationFence;
  }

  /** Definitive outcome: the challenge is spent and leaves the registry. */
  completeRecoveryChallenge(id: string, outcome: 'consumed' | 'cancelled'): void {
    const challenge = this.#recoveryChallenges.get(id);
    if (!challenge) return;
    challenge.state = outcome;
    this.#recoveryChallenges.delete(id);
    this.#tickets.revokeConnection(challenge.connectionId);
  }

  /** The attempt is abandoned without consuming anything: back to `started`. */
  releaseRecoveryChallenge(id: string): void {
    const challenge = this.#recoveryChallenges.get(id);
    if (challenge && challenge.state === 'checking') challenge.state = 'started';
  }

  /** Backwards-compatible pop used by older route wiring; reserves instead. */
  takeRecoveryChallenge(id: string): RecoveryChallenge | undefined {
    return this.reserveRecoveryChallenge(id);
  }

  /** `true` while the connection that requested a challenge is still open and bound. */
  isConnectionLive(connectionId: string, siteSessionId: string): boolean {
    const browser = this.#browsers.get(connectionId);
    return browser !== undefined && browser.socket !== undefined &&
      browser.session.siteSessionId === siteSessionId;
  }

  #dropPhoneSlot(key: string): void {
    this.#phoneSlots.get(key)?.cancel();
    this.#phoneSlots.delete(key);
  }

  async phone(session: BrowserSession, connection: string, nodeId: string, body: PhoneRequest, signal: AbortSignal): Promise<PhoneAnswer> {
    const browser = [...this.#browsers.values()].find(candidate => candidate.phoneId === connection);
    const socket = browser?.socket, fence = this.#authorizationFence;
    const signedIn = () => socket && browser?.socket === socket && this.isConnectionLive(browser.id, session.siteSessionId) &&
      sameScope(session, browser.session) && !this.#loggedOutSessions.has(session.siteSessionId) &&
      Math.min(session.expiresAt, browser.session.expiresAt) > this.#clock.now() && !signal.aborted;
    if (!browser || !signedIn()) return { code: 'signed-out' };
    if (session.passkeyVerified !== true || browser.session.passkeyVerified !== true) return { code: 'login' };
    const links = [...this.#nodes.values()].flatMap(node => node.link && node.attachment.nodeId === nodeId && sameScope(session, node.attachment) ? [node.link] : []);
    const link = links.length === 1 ? links[0] : undefined;
    const status = (): PhoneSiteCode | undefined => {
      if (!signedIn()) return 'signed-out';
      const base = this.#base(browser);
      if (!base.ok && base.reason === 'timebox-expired') return 'site-ended';
      if (!this.isAuditHealthy()) return 'unavailable';
      if (!this.#accepting || !base.ok || fence !== this.#authorizationFence || this.#connState(browser).mode !== 'full') return 'blocked';
      if (!link || link.node.link !== link || link.quiet || !link.catalogueChecked) return 'away';
      if (!link.mayOperate()) return 'blocked';
    };
    const refusal = status();
    if (refusal || !link) return { code: refusal ?? 'away' };
    if (link.phoneCall) return { code: 'busy' };
    if (body.op !== 'check' && !link.phoneChecked) return { code: 'away' };
    const slotKey = JSON.stringify([session.siteSessionId, link.node.key]);
    const slot = this.#phoneSlots.get(slotKey);
    if (body.op === 'allow' || body.op === 'share') {
      if (!slot || slot.expires <= performance.now() || slot.nonce !== body.args.nonce || !!slot.list !== (body.op === 'share')) return { code: 'expired' };
    }
    const selected = body.op === 'share' ? slot?.list?.rows.filter(row => body.args.pick === 'all' ? row[1] : row[0] === body.args.pick) : undefined;
    if (body.op === 'share' && (!selected?.length || body.args.id !== slot?.list?.id)) return { code: 'bad' };
    const q = randomUUID(), audit = this.#auditGate;
    const frame = { t: 'x-phone', ch: 0, q, body } as const;
    if (recordLength({ ...frame, v: 1, s: Number.MAX_SAFE_INTEGER }) > PHONE_MAX_BYTES) return { code: 'large' };
    if (body.op === 'allow' || body.op === 'share') this.#dropPhoneSlot(slotKey);
    const call: NonNullable<Link['phoneCall']> = link.phoneCall = { browser };
    const write = body.op === 'allow' || body.op === 'share' || body.op === 'undo';
    let intent = false, dispatched = false, outcome: 'refused' | 'applied' | 'uncertain' = 'refused';
    try {
      if (write && this.#canMutate && !await this.#canMutate()) return { code: 'unavailable' };
      const beforeIntent = status();
      if (beforeIntent) return { code: beforeIntent };
      if (write && (!audit || !(intent = await audit.commitIntent('phone-intent', { opId: q })))) return { code: 'unavailable' };
      const beforeSend = status();
      if (beforeSend) return { code: beforeSend };
      const timeout = body.op === 'check' || body.op === 'begin' ? 10_000 : 30_000;
      const deadline = performance.now() + timeout;
      let threw = false;
      const reply = await new Promise<PhoneReply | undefined>(resolve => {
        const timer = setTimeout(() => finish(), timeout);
        const finish = (answer?: PhoneReply) => { clearTimeout(timer); signal.removeEventListener('abort', cancel); resolve(answer); };
        const cancel = call.cancel = () => finish();
        signal.addEventListener('abort', cancel, { once: true });
        call.reply = record => {
          const answer = record.body;
          if (record.q !== q || answer.op !== body.op || performance.now() >= deadline || status()) return;
          if ('value' in answer && ((answer.op === 'share' && !selected?.every((row, i) => row[0] === answer.value.grants[i]?.[0]) ||
              answer.op === 'share' && answer.value.grants.length !== selected?.length) ||
              (answer.op === 'undo' && body.op === 'undo' && answer.value.removed > body.args.grants.length))) return;
          finish(answer);
        };
        try {
          if (this.#sendTrunk(link, frame)) dispatched = true;
          else cancel();
        } catch { threw = true; cancel(); }
      });
      const afterSend = status();
      if (!dispatched) return { code: afterSend ?? (threw ? 'unavailable' : 'away') };
      if (!reply || afterSend) {
        outcome = write ? 'uncertain' : 'refused';
        return { code: write ? 'uncertain' : afterSend ?? (body.op === 'check' ? 'update-workstation' : 'unavailable') };
      }
      if ('code' in reply) { if (reply.code === 'uncertain') outcome = 'uncertain'; return { code: reply.code }; }
      if (reply.op === 'check') link.phoneChecked = true;
      if (reply.op === 'begin' || reply.op === 'list') {
        const saved = { session: session.siteSessionId, nonce: reply.value.nonce, expires: performance.now() + 120_000, ...(reply.op === 'list' && { list: { id: reply.value.id, rows: reply.value.rows.map(row => [row[0], row[5]] as const) } }) };
        this.#dropPhoneSlot(slotKey);
        const cancel = this.#clock.schedule(120_000, () => this.#dropPhoneSlot(slotKey));
        this.#phoneSlots.set(slotKey, { ...saved, cancel });
      }
      outcome = 'applied';
      return { value: reply.value };
    } catch {
      outcome = write && dispatched ? 'uncertain' : 'refused';
      return { code: outcome === 'uncertain' ? 'uncertain' : 'unavailable' };
    } finally {
      link.phoneCall = undefined;
      if (intent) audit?.recordOutcome('phone-outcome', { opId: q, outcome });
    }
  }

  /** The HTTP caller supplies the independently authenticated site session. */
  resolveChatView(session: BrowserSession, chatViewRef: string, sid?: string): ChatView | undefined {
    if (!this.#accepting || !Number.isFinite(session.expiresAt) || session.expiresAt <= this.#clock.now() ||
        typeof chatViewRef !== 'string' || chatViewRef.length !== 32) return;
    for (const browser of this.#browsers.values()) {
      if (!this.isConnectionLive(browser.id, session.siteSessionId) || !sameScope(session, browser.session)) continue;
      for (const channel of browser.channels.values()) {
        const view = channel.mapping?.chat?.view;
        if (view?.chatViewRef === chatViewRef && (sid === undefined || sid === view.sid) &&
            this.#chatLive(channel, view)) return view;
      }
    }
  }

  chatControllerEpoch(view: ChatView): number | undefined {
    const channel = this.#browsers.get(view.connectionId)?.channels.get(view.ch);
    if (!channel?.lease || channel.lease.graceAt !== undefined || !this.#chatLive(channel, view)) return;
    if (this.#mutateDecision(channel.browser, channel, 1).ok) return channel.lease.epoch;
  }

  /** Called once on bootstrap. Only the authenticated projection supplies a checkpoint. */
  watchChat(view: ChatView, sink: ChatSink, checkpoint?: ChatCheckpoint): boolean {
    const channel = this.#browsers.get(view.connectionId)?.channels.get(view.ch);
    const mapping = channel?.mapping;
    if (!channel || !mapping?.chat || !this.#chatLive(channel, view)) return false;
    // Keep a retired receiver for in-flight records until a fresh authorized bootstrap.
    if (mapping.chat.watch && !mapping.chat.watch.closed) return false;
    const watch = new ChatWatch(mapping.ch, channel.sid, sink,
      () => this.#chatLive(channel, view), frame => this.#sendTrunk(mapping.link, frame), checkpoint);
    mapping.chat.watch = watch;
    return watch.start(this.#clock, this.#chatDiscoveryMs) &&
      this.#sendTrunk(mapping.link, { t: 'x-sx-options', ch: mapping.ch, kind: 'query' });
  }

  #chatLive(channel: Channel, view: ChatView): boolean {
    const { browser, mapping, node, identity, sid } = channel;
    return this.#accepting && !channel.waitingForObserve && !node.workspaceGrace?.has(sid) &&
      channel.browserReady && !!browser.socket && !!identity &&
      !!mapping?.opened && mapping.chat?.view === view && mapping.chat.socket === browser.socket &&
      node.link === mapping.link && mapping.link.catalogueReady === true && mapping.link.channels.get(mapping.ch) === channel &&
      browser.channels.get(view.ch) === channel && browser.id === view.connectionId &&
      sameScope(browser.session, node.attachment) && sameTerminal(channel, view) &&
      identity.shareRevision === view.shareRevision &&
      this.#shareRevisionOf(node.attachment, sid, view.generation, view.incarnation) === view.shareRevision &&
      this.#observeOpen(browser, node.attachment, sid, identity).ok;
  }

  /** Redeems a start ticket (§2.4 phase 2). */
  redeemStartTicket(startTicket: unknown): RedeemedTicket {
    const redeemed: RedeemedTicket =
      isWellFormedTicket(startTicket) ? this.#tickets.redeem(startTicket) : { ok: false };
    // MINOR-1: redeeming the ticket moves the recovery challenge
    // `issued` → `started`, so the wire and diagnostics show the start
    // instead of jumping straight to the consumption reservation. Routine
    // acquire tickets are no longer issued, so no acquire branch remains.
    if (redeemed.ok && 'intent' in redeemed && redeemed.intent.kind !== 'operate-acquire') {
      const challenge = this.#recoveryChallenges.get(redeemed.intent.recoveryChallengeId);
      if (challenge && challenge.state === 'issued') challenge.state = 'started';
    }
    return redeemed;
  }

  #open(browser: Browser, record: (Open & { nodeId: string }) | Resume, previous?: Channel): void {
    const { sid, ch, nodeId, afterSeq, receivedSegBytes } = record;
    const resume = record.t === 'resume' ? record : undefined;
    if ((afterSeq !== null && !ordinal(afterSeq)) || !ordinal(receivedSegBytes) || receivedSegBytes > maxSegmentBytes ||
        (resume && (!ordinal(resume.lastAckedInSeq) ||
          (resume.epoch === null ? resume.lastAckedInSeq !== 0 : !ordinal(resume.epoch, 1))))) {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    if (previous && (!resume || !sameTerminal(previous, resume) || previous.node.attachment.nodeId !== nodeId ||
      (previous.mapping && previous.lease?.graceAt === undefined))) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'protocol-error', retryable: false });
      return;
    }
    const candidates = [...this.#nodes.values()].filter((node) =>
      node.attachment.nodeId === nodeId && sameScope(browser.session, node.attachment));
    const node = previous?.node ?? (candidates.length === 1 ? candidates[0] : undefined);
    // MAJOR-1 (§4.3.7 observe): default-deny — `BASE + SHARED`. A fresh open
    // needs the `sid` present and operable; a resume additionally re-checks
    // the exact identity (incarnation, generation, share revision). A fenced
    // broker refuses the open here instead of relying on trunk-admission
    // gates to have masked it at boot.
    // A retry on another channel cannot queue a second open behind the
    // same missing check. An established subscription already owns replay.
    const checking = node?.workspaceGrace?.has(sid);
    const duplicate = !previous && [...browser.channels.values()].some(c =>
      c.node === node && c.sid === sid && (c.pendingOpen || checking));
    if (!node || duplicate || (resume && checking && !previous?.lease)) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'not-available', retryable: true });
      return;
    }
    // MAJOR-1 (r4 §4.3.4): a fresh open carries the captured catalogue
    // identity — BASE + the exact SHARED row — so the forward, the relayed
    // output and the publication all evaluate the same authority.
    const freshIdentity = previous === undefined
      ? this.#freshObserveIdentity(node.attachment, sid)
      : undefined;
    if (previous === undefined && freshIdentity === undefined) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'not-available', retryable: true });
      return;
    }
    const observe = this.#observeOpen(browser, node.attachment, sid, previous?.identity ?? freshIdentity);
    if (!observe.ok && (resume || !temporaryRefusal(observe.reason))) {
      const code = this.#observeErrorCode(observe);
      this.#sendBrowser(browser, { t: 'err', ch, code, retryable: temporaryRefusal(observe.reason) || code === 'not-available' });
      return;
    }
    if (!previous && (browser.channels.size >= maxBrowserChannels || node.channels.size >= maxTrunkChannels)) {
      this.#sendBrowser(browser, { t: 'err', ch, code: 'capacity', retryable: true });
      return;
    }

    const channel: Channel = previous ?? {
      channelId: randomBytes(16).toString('base64url'), browser, node, ch, sid, credit: new CreditLedger(), delivered: copyCursor(afterSeq, receivedSegBytes),
      browserReady: true, epochFloor: 0,
      size: record.t === 'term.open' ? { cols: record.cols, rows: record.rows } : { cols: 80, rows: 24 },
      acquireOnOpen: record.t === 'term.open' && record.mode === 'control',
      identity: freshIdentity,
    };
    if (previous) {
      if (channel.lease && resume?.epoch !== channel.lease.epoch) this.#release(channel, 'released');
      if (channel.lease && channel.mapping && !channel.parked) {
        channel.parked = channel.mapping;
        channel.mapping = undefined;
        channel.sync = undefined;
      } else {
        this.#unmap(channel, true);
      }
      channel.credit = new CreditLedger();
      channel.delivered = copyCursor(afterSeq, receivedSegBytes);
      channel.browserReady = true;
    }
    if (resume) {
      channel.identity = {
        generation: recordGeneration(resume),
        incarnation: resume.incarnation,
        shareRevision: this.#shareRevisionOf(node.attachment, sid, recordGeneration(resume), resume.incarnation),
      };
      channel.resume = { epoch: resume.epoch, lastAckedInSeq: resume.lastAckedInSeq };
    }
    browser.channels.set(ch, channel);
    node.channels.add(channel);
    if (!resume && (!observe.ok || checking)) {
      channel.pendingOpen = true;
      if (!this.#waitForObserve(channel, observe, true)) this.#retryChannel(channel, 'not-available');
      return;
    }
    this.#openMapping(channel);
  }

  #retryChannel(channel: Channel, code: BrowserErrorCode): void {
    channel.waitingForObserve = 'heartbeat';
    channel.acquireOnOpen = false;
    this.#sendChannel(channel, { t: 'err', ch: channel.ch, code, retryable: true, resuming: true });
  }

  #endObservation(channel: Channel, refusal: string): void {
    const reason = terminalRestriction(refusal);
    this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid, ...(reason && { reason }) });
    this.#remove(channel);
  }

  #enforceRestrictions(): void {
    for (const browser of this.#browsers.values()) {
      if (!browser.channels.size) continue;
      const base = this.#base(browser);
      const superseded = this.#isSuperseded?.();
      for (const channel of browser.channels.values()) {
        if (superseded) {
          // Only the page can resume on the successor. Retire even an unmapped
          // subscription synchronously, before the host closes the socket.
          this.#sendChannel(channel, { t: 'err', ch: channel.ch, code: 'broker-superseded', retryable: true, resuming: true });
          this.#remove(channel);
        } else if (!base.ok && terminalRestriction(base.reason)) this.#endObservation(channel, base.reason);
      }
    }
  }

  #waitForObserve(channel: Channel, decision: PredicateDecision, opening = false): boolean {
    if (decision.ok || !temporaryRefusal(decision.reason)) return false;
    channel.waitingForObserve = 'heartbeat';
    channel.acquireOnOpen = false;
    if (channel.browserReady) this.#publishConnState(channel.browser);
    if (opening) this.#retryChannel(channel, this.#observeErrorCode(decision));
    return true;
  }

  needsReconfirmation(): boolean {
    for (const node of this.#nodes.values()) {
      for (const channel of node.channels) {
        if (channel.waitingForObserve === 'heartbeat') return true;
      }
    }
    return false;
  }

  /** Called synchronously from the locked renewal, after merging all restrictions. */
  reconfirmObservations(): void {
    if (!this.#accepting) return;
    for (const node of this.#nodes.values()) {
      for (const channel of node.channels) {
        if (!channel.waitingForObserve) continue;
        const base = this.#base(channel.browser);
        if (!base.ok) {
          if (terminalRestriction(base.reason)) this.#endObservation(channel, base.reason);
          continue;
        }
        if (channel.waitingForObserve === 'catalogue' || !this.isAuditHealthy()) continue;
        // A redial still owes its first verified list. Neither this transition
        // nor the list grants authority: every forward and relay checks it live.
        channel.waitingForObserve = 'catalogue';
        this.#openMapping(channel);
        this.#publishConnState(channel.browser);
      }
    }
  }

  #allowMapping(channel: Channel, observe: PredicateDecision): boolean {
    if (this.#waitForObserve(channel, observe, true)) return false;
    if (!observe.ok) {
      if (channel.waitingForObserve || terminalRestriction(observe.reason)) this.#endObservation(channel, observe.reason);
      else {
        const code = this.#observeErrorCode(observe);
        this.#sendChannel(channel, { t: 'err', ch: channel.ch, code, retryable: false });
        this.#remove(channel);
      }
      return false;
    }
    // A missed check blocks new mappings. A real refusal withdraws the share.
    if (channel.node.workspaceGrace?.has(channel.sid) && !channel.lease) {
      if (!channel.waitingForObserve) this.#retryChannel(channel, 'not-available');
      return false;
    }
    return true;
  }

  #openMapping(channel: Channel): void {
    const link = channel.node.link;
    if ((!link || channel.mapping) && !channel.waitingForObserve) return;
    if (!channel.browserReady || !channel.browser.socket) return;
    if (channel.waitingForObserve && (channel.waitingForObserve !== 'catalogue' || !link?.catalogueChecked)) return;
    // MAJOR-1: the observe predicate is re-evaluated at forward time — an
    // authority, barrier or clock loss between admission and this forward must
    // not leak a `term.open` onto an already-admitted link.
    const observe = this.#observeOpen(channel.browser, channel.node.attachment, channel.sid, channel.identity);
    if (!this.#allowMapping(channel, observe) || !link) return;
    if (channel.waitingForObserve) {
      // A heartbeat can succeed before the watchdog drops the link. Only
      // replace the workstation mapping, never the page's channel or credit.
      if (channel.mapping) {
        this.#release(channel, 'released');
        this.#unmap(channel, true);
        // A failed close drops the link synchronously. Keep the catalogue
        // hold until the replacement has supplied its own checked list.
        if (channel.node.link !== link) return;
      }
      channel.waitingForObserve = undefined;
    }
    const ch = link.nextCh++;
    channel.mapping = {
      link, ch, credit: new CreditLedger(), opened: false, segment: 0,
      wire: copyCursor(channel.delivered.seq, 0),
    };
    link.channels.set(ch, channel);
    if (channel.identity?.shareRevision) link.revisions.set(ch, channel.identity.shareRevision);
    this.#sendTrunk(link, {
      t: 'term.open', ch, sid: channel.sid, mode: 'observe',
      afterSeq: channel.delivered.seq, receivedSegBytes: channel.delivered.bytes, ...channel.size,
      // r4 §4.3.4: every forward carries the captured identity the
      // workstation must match — fresh opens captured it at admission,
      // resumes re-captured it from the resume record.
      ...(channel.identity === undefined ? {} : {
        generation: channel.identity.generation,
        incarnation: channel.identity.incarnation,
        ...(channel.identity.shareRevision === undefined ? {} : { shareRevision: channel.identity.shareRevision }),
      }),
    });
    // No delay: the workstation drops its link on credit for a channel it has already
    // refused, so the credit has to follow the open before a refusal can be ready.
    this.#grantTerminal(channel);
  }

  #fromTrunk(link: Link, record: TrunkRecord, encodedBytes?: number): void {
    if (record.t === 'x-phone-result') {
      if (record.ch === 0 && encodedBytes && encodedBytes <= PHONE_MAX_BYTES && isPhoneReply(record.body)) link.phoneCall?.reply?.(record);
      return;
    }
    if (record.t === 'x-sx-summary') {
      if (!link.watching || link.quiet || typeof record.sid !== 'string' ||
          (encodedBytes !== undefined && (!ordinal(encodedBytes, 1) || encodedBytes > CATALOGUE_RECORD_MAX_BYTES))) return;
      const mark = link.node.withdrawn?.get(record.sid);
      // A relisted share can be awaiting a workspace answer. Stage its
      // matching notice only, without accepting anything for an absent row.
      if (mark !== 'channel') link.summaries?.receive(record, mark === undefined);
      return;
    }
    if (record.ch === 1) {
      if (record.t === 'cat.snapshot.part' || record.t === 'cat.snapshot.end' || record.t === 'cat.delta') {
        this.#fromCatalogue(link, record, encodedBytes);
      } else if (record.t === 'err') {
        this.#invalidateCatalogue(link, record);
      } else {
        this.#dropLink(link, 'protocol-error');
      }
      return;
    }
    const channel = link.channels.get(record.ch);
    if (record.t === 'err' && record.code === 'stale-share-revision') {
      const sid = channel?.sid ?? link.retired.get(record.ch)?.sid;
      const revision = link.revisions.get(record.ch);
      if (sid && revision && this.#refuseSummary(link.node, sid, revision)) this.#publishSummaries(link);
    }
    if (!channel) {
      if (!ordinal(record.ch, 2) || record.ch >= link.nextCh) return this.#dropLink(link, 'protocol-error');
      // A channel that no page uses any more: the workstation closes it itself, or tells that its
      // session is not shared any more (B2). It carried one session, which what ends it must name.
      // A channel that the site no longer remembers names nothing (M5).
      const bound = link.retired.get(record.ch);
      if (!bound) return;
      if (record.t === 'term.close' || record.t === 'term.exit' || record.t === 'term.closed') {
        if (record.sid !== bound.sid) return this.#dropLink(link, 'protocol-error');
        bound.at = undefined;
      } else if (record.t === 'err' && !bound.opened) {
        // A channel still opening there ends with its error, and nothing closes it after.
        bound.at = undefined;
      }
      const reason = withdrawalReason(record);
      if (reason) this.#withdraw(link.node, [bound.sid], reason);
      return;
    }
    // A resume can leave two mappings for one terminal on the same link.
    // Only retire the mapping addressed by this link and channel number.
    const parked = channel.parked;
    if (parked?.link === link && parked.ch === record.ch) {
      if (record.t === 'term.ctl.state') {
        if (record.state !== 'granted' && statesControlOf(channel, record)) this.#controlState(channel, parked, record);
        return;
      }
      if (record.t !== 'err' && record.t !== 'term.close' && record.t !== 'term.exit' && record.t !== 'term.closed') return;
      if (record.t !== 'err' && record.sid !== channel.sid) return this.#dropLink(link, 'protocol-error');
      // The workstation retires this channel, or refuses what was sent on it: nothing goes back at once.
      link.channels.delete(record.ch);
      channel.parked = undefined;
      if (record.t === 'err' && parked.opened) this.#closeLater(link, record.ch, channel.sid);
      else this.#bind(link, record.ch, { sid: channel.sid, opened: parked.opened });
      const reason = withdrawalReason(record);
      if (reason) this.#withdraw(link.node, [channel.sid], reason);
      return;
    }
    const mapping = channel.mapping;
    if (mapping?.link !== link || mapping.ch !== record.ch) return;
    // The workstation refuses one operation, not the terminal: its channel stays open.
    if (record.t === 'err' && mapping.opened && (record.code === 'not-controller' || record.code === 'lease-expired')) {
      const sync = channel.sync;
      channel.sync = undefined;
      return this.#release(channel, record.code === 'lease-expired' ? leaseExpiredLoss : 'released', sync);
    }
    if (record.t === 'err' || record.t === 'term.close') {
      if (record.t === 'term.close' && record.sid !== channel.sid) return this.#dropLink(link, 'protocol-error');
      // The peer already retired this channel, or it is about to say so: an error of an
      // open channel can also be the refusal of one operation, and then the workstation keeps
      // the channel and its lease. Detach before cleanup so neither a release nor a close
      // goes back at once to a channel that may not exist there any more.
      this.#unmap(channel, false);
      if (record.t === 'err') {
        if (mapping.opened) this.#closeLater(link, record.ch, channel.sid);
        return this.#trunkError(link, channel, record);
      }
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
      this.#retire(channel);
      this.#remove(channel);
      return;
    }
    if (record.t === 'sx.event') {
      if (!mapping.chat?.watch?.receive(record, encodedBytes)) this.#dropLink(link, 'protocol-error');
      return;
    }
    if (record.t === 'x-sx-options') {
      mapping.chat?.watch?.receiveOptions(record);
      return;
    }
    if (record.t === 'x-sx-file') {
      mapping.chat?.watch?.onFile?.(record);
      return;
    }
    // Leave the original binding live for exits and withdrawals. Ignore all
    // further stream frames, including gaps, without advancing either cursor.
    if (channel.waitingForObserve && (record.t === 'term.out' || record.t === 'term.gap' || record.t === 'term.opened')) {
      const base = this.#base(channel.browser);
      if (!base.ok && terminalRestriction(base.reason)) this.#endObservation(channel, base.reason);
      return;
    }
    if (record.t === 'term.opened') return this.#opened(channel, mapping, record);
    if (record.t === 'term.gap') {
      if (!this.#mayRelay(channel)) return;
      const { fromSeq, toSeq, filled } = record;
      if (!ordinal(fromSeq) || !ordinal(toSeq, fromSeq)) return this.#dropLink(link, 'protocol-error');
      mapping.opened = false;
      // The workstation can mark the predecessor of its screen even when
      // that record was delivered. Never rewind or erase a split prefix.
      const { seq, bytes } = channel.delivered;
      if (seq !== null && (toSeq < seq || (toSeq === seq && (!filled || bytes)))) return;
      mapping.missingOutput = !filled;
      mapping.wire = copyCursor(toSeq, 0);
      mapping.segment = 0;
      if (this.#sendChannel(channel, { t: 'term.gap', ch: channel.ch, fromSeq, toSeq,
        ...(filled === undefined ? {} : { filled }) })) {
        channel.delivered = copyCursor(toSeq, 0);
      }
      return;
    }
    // A record that ends the channel names its session: one that names another, or none, is not
    // the workstation's (M5).
    const named = record as { t: string; sid?: unknown };
    if (('sid' in named || named.t === 'term.exit' || named.t === 'term.closed') && named.sid !== channel.sid) {
      return this.#dropLink(link, 'protocol-error');
    }
    if (record.t === 'term.closed' && record.reason === 'opt-out') {
      this.#unmap(channel, false);
      return this.#withdraw(link.node, [channel.sid], 'opt-out');
    }
    if (record.t === 'term.exit' || (record.t === 'term.closed' && !mapping.opened)) {
      // Also before `term.opened`: the session can end, or its share be withdrawn, during its
      // open. The workstation has retired the channel: a close sent back would cut its link.
      this.#unmap(channel, false);
      this.#sendChannel(channel, record.t === 'term.exit' ? { ...record, ch: channel.ch } : {
        t: 'term.exit', ch: channel.ch, sid: channel.sid,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      });
      this.#retire(channel);
      this.#remove(channel);
      return;
    }
    if (!mapping.opened) return this.#dropLink(link, 'protocol-error');
    switch (record.t) {
      case 'term.out':
        this.#output(channel, mapping, record);
        return;
      case 'term.ctl.state':
        if (statesControlOf(channel, record)) this.#controlState(channel, mapping, record);
        return;
      case 'term.in.ack':
        this.#ack(channel, record);
        return;
      case 'term.in.synced':
        this.#synced(channel, record);
        return;
      case 'term.closed':
        this.#unmap(channel, false);
        this.#sendChannel(channel, {
          t: 'term.exit', ch: channel.ch, sid: channel.sid,
          ...(record.reason !== undefined ? { reason: record.reason } : {}),
        });
        this.#retire(channel);
        this.#remove(channel);
        return;
    }
  }

  #opened(channel: Channel, mapping: Mapping, record: Opened): void {
    if (mapping.opened || record.sid !== channel.sid) return this.#dropLink(mapping.link, 'protocol-error');
    // Amendment 4: the channel's identity is the canonical string, whatever the
    // producer stamped. A value that cannot be a generation at all (empty,
    // negative, fractional, not a string or a positive safe integer) names no
    // terminal the page could ever reach: answer `stale-incarnation`, free the
    // channel, keep the trunk, and never publish a second identity for it.
    const generation = normalizeGeneration(record.generation);
    if (generation === undefined) {
      this.#sendBrowser(channel.browser, { t: 'err', ch: channel.ch, code: 'stale-incarnation', retryable: false });
      this.#remove(channel);
      return;
    }
    // An old peer can omit the echoed revision. The original open must still match the live row.
    const revision = this.#shareRevisionOf(channel.node.attachment, channel.sid, generation, record.incarnation);
    if (!record.size || !ordinal(record.size.cols, 1) || !ordinal(record.size.rows, 1)) {
      return this.#dropLink(mapping.link, 'protocol-error');
    }
    const same = sameTerminal(channel, record);
    if (channel.identity && (!same || channel.identity.shareRevision !== revision ||
        (record.shareRevision !== undefined && record.shareRevision !== revision))) {
      this.#forgetLease(channel, 'released', false);
      this.#endObservation(channel, same ? 'not-opted-in' : 'stale-incarnation');
      return;
    }
    // MAJOR-1: the workstation-reported identity authorizes the subscription
    // now. SHARED is the exact (sid, generation, incarnation, shareRevision):
    // a rebooted incarnation under a known generation is a different terminal
    // and is refused `stale-incarnation` until it is opted in again.
    {
      const observe = this.#observeOpen(channel.browser, channel.node.attachment, channel.sid, {
        generation,
        incarnation: record.incarnation,
        // An old peer can omit the echoed revision: the live row speaks for it.
        shareRevision: record.shareRevision ?? revision,
      });
      if (!this.#allowMapping(channel, observe)) return;
    }
    channel.identity = {
      generation,
      incarnation: record.incarnation,
      shareRevision: revision,
    };
    channel.epochFloor = Math.max(channel.epochFloor, record.controllerEpoch);
    channel.pendingOpen = false;
    const { status, latestSeq, modePrefix, controllerEpoch, holderKind, size } = record;
    // On replay only a gap that moved the cursor can skip bytes. Output
    // otherwise has to start at the next sequence in #output.
    const gap = mapping.missingOutput ?? (channel.delivered.seq === null && latestSeq > 0 && record.gap);
    mapping.missingOutput = undefined;
    channel.size = { cols: size.cols, rows: size.rows };
    mapping.opened = true;
    // A PTY gap can re-open the same allocation. A new mapping always gets a fresh reference.
    mapping.chat ??= {
      socket: channel.browser.socket,
      view: Object.freeze({
        ...channel.node.attachment, ...channel.identity, sid: channel.sid, ch: channel.ch,
        connectionId: channel.browser.id, channelId: channel.channelId,
        chatViewRef: randomBytes(24).toString('base64url'),
      }),
    };
    if (!this.#sendChannel(channel, {
      t: 'term.opened', ch: channel.ch, sid: channel.sid, generation, incarnation: record.incarnation,
      // The revision that this site has checked: the page tells a renewed share of the same run from the one that its list still shows.
      ...(channel.identity.shareRevision !== undefined && { shareRevision: channel.identity.shareRevision }),
      status, latestSeq, gap, modePrefix, controllerEpoch, holderKind, size: { ...channel.size },
      chatViewRef: mapping.chat.view.chatViewRef,
    })) return;
    const lease = channel.lease;
    const resume = channel.resume;
    channel.resume = undefined;
    if (lease?.graceAt !== undefined && (record.holderKind !== 'remote' || record.controllerEpoch !== lease.epoch)) {
      this.#forgetLease(channel, 'lost-link', true);
      this.#closeParked(channel);
    }
    const epoch = resume?.epoch ?? (lease?.graceAt !== undefined ? lease.epoch : undefined);
    if (epoch !== undefined) {
      const kept = channel.lease?.epoch === epoch ? channel.lease : undefined;
      const through = kept
        ? Math.max(kept.ackThrough, Math.min(resume?.lastAckedInSeq ?? 0, kept.outcomeThrough))
        : resume?.lastAckedInSeq ?? lease?.ackThrough ?? 0;
      if (kept) this.#ackThrough(kept, through);
      const holder = this.#controller(channel);
      // Server need 1: when another connection keeps the lease, the page is told that it lost it
      // when the workstation answers this sync. A lease that is over is told at once.
      const observer = holder !== channel && resume !== undefined && channel.lease === lease;
      if (observer && !holder) this.#notifyLoss(channel, epoch);
      this.#sync(channel, epoch, holder !== channel && holder?.lease?.epoch === epoch ? 0 : through, observer && !!holder);
    }
    this.#grantTerminal(channel);
    if (channel.acquireOnOpen) {
      channel.acquireOnOpen = false;
      this.#control(channel, { t: 'term.ctl', ch: channel.ch, sid: channel.sid, ...channel.identity, action: 'acquire' });
    }
  }

  #mayRelay(channel: Channel): boolean {
    const observe = this.#observeOpen(channel.browser, channel.node.attachment, channel.sid, channel.identity);
    if (observe.ok) return true;
    if (!this.#waitForObserve(channel, observe)) this.#endObservation(channel, observe.reason);
    return false;
  }

  #output(channel: Channel, mapping: Mapping, record: Output): void {
    const bytes = base64Bytes(record.dataB64, recordBytes);
    const { firstSeq, lastSeq, seg, segLast } = record;
    const wire = mapping.wire;
    if (record.incarnation !== channel.identity?.incarnation || bytes <= 0 || !ordinal(firstSeq, 1) ||
        !ordinal(lastSeq, firstSeq) || seg !== mapping.segment ||
        (wire.seq !== null && firstSeq !== wire.seq + 1) ||
        ((seg !== 0 || !segLast) && firstSeq !== lastSeq) || wire.bytes + bytes > maxSegmentBytes ||
        !mapping.credit.canSend(bytes)) return this.#dropLink(mapping.link, 'protocol-error');
    if (!this.#mayRelay(channel)) return;
    mapping.credit.sent(bytes);
    // The workstation replays a split chunk from segment zero. Its prefix
    // already reached this page, possibly ending inside a UTF-8 character.
    const repeated = Math.min(bytes, Math.max(0, channel.delivered.bytes - wire.bytes));
    const fresh = bytes - repeated;
    // A page told that its workstation is away does not show what it says meanwhile: the
    // output is sent again after the return, from what the page last received.
    const browserOpen = channel.browserReady && channel.browser.socket !== undefined && !mapping.link.quiet;
    let written = false;
    if (browserOpen && fresh > 0) {
      if (!channel.credit.canSend(fresh)) return this.#dropLink(mapping.link, 'protocol-error');
      const dataB64 = repeated ? Buffer.from(record.dataB64, 'base64').subarray(repeated).toString('base64') : record.dataB64;
      written = this.#sendBrowser(channel.browser, { ...record, ch: channel.ch, dataB64 });
      if (written) channel.credit.sent(fresh);
    }
    if (segLast) {
      mapping.wire = copyCursor(lastSeq, 0);
      mapping.segment = 0;
      if (written) channel.delivered = copyCursor(lastSeq, 0);
    } else {
      if (wire.seq === null) wire.seq = firstSeq - 1;
      wire.bytes += bytes;
      mapping.segment++;
      if (written) channel.delivered = copyCursor(wire.seq, wire.bytes);
    }
    if (written || (browserOpen && !fresh)) this.#grantTerminal(channel);
  }

  #grantTerminal(channel: Channel): void {
    const mapping = channel.mapping;
    // Also before `term.opened`: a workstation with output to replay answers an open only
    // once it holds credit. Nothing reaches the page before the checks of `#opened`.
    if (!mapping || channel.waitingForObserve || !channel.browserReady || !channel.browser.socket) return;
    // An already delivered segment needs workstation credit only. Drain it
    // one record at a time even with a nearly exhausted browser window.
    const prefix = Math.max(0, channel.delivered.bytes - mapping.wire.bytes);
    const credit = mapping.credit.grant(mapping.ch,
      prefix ? 1 : channel.credit.limitSeq - channel.credit.seq,
      Math.min(recordBytes, prefix + channel.credit.limitBytes - channel.credit.bytes));
    if (credit) this.#sendTrunk(mapping.link, credit);
  }

  #controller(channel: Channel): Channel | undefined {
    if (!channel.identity) return undefined;
    for (const peer of channel.node.channels) {
      if (sameTerminal(peer, { sid: channel.sid, ...channel.identity }) && peer.lease) return peer;
    }
    return undefined;
  }

  /**
   * Routine control grant, issued at an explicit acquire from the
   * server-verified passkey site session held by this connection — never
   * from a browser claim, and never by consuming a step-up proof. The
   * `jti` is a locally minted grant identifier only: it is not a proof JTI,
   * is never presented to the auth library or its JTI store, and carries no
   * authority beyond this connection until the session and v1 deadlines.
   * Returns `undefined` (issuing nothing) when the session was not verified
   * as a passkey sign-in or is no longer live.
   */
  #issueSessionControlGrant(browser: Browser): ConnectionControlGrant | undefined {
    const session = browser.session;
    const now = this.#clock.now();
    if (session.passkeyVerified !== true) return undefined;
    if (this.#loggedOutSessions.has(session.siteSessionId)) return undefined;
    if (!Number.isFinite(session.expiresAt) || session.expiresAt <= now) return undefined;
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) return undefined;
    const grantExpiresAtMs = Math.min(session.expiresAt, this.#v1ExpiresAtMs ?? Infinity);
    if (grantExpiresAtMs <= now) return undefined;
    const identity = this.#brokerIdentity?.();
    const grant: ConnectionControlGrant = {
      jti: randomBytes(16).toString('base64url'),
      connectionId: browser.id,
      siteSessionId: session.siteSessionId,
      userId: session.userId,
      meshId: session.meshId,
      tenantId: session.tenantId,
      grantedAtMs: now,
      expiresAtMs: grantExpiresAtMs,
      brokerGeneration: identity?.brokerGeneration ?? 0,
      bootId: identity?.bootId ?? '',
      authorizationFence: this.#authorizationFence,
    };
    browser.controlGrant = grant;
    return grant;
  }

  #control(channel: Channel, record: Control): void {
    // Review #12: strictly validate action at runtime.
    if (record.action === 'release') {
      // §4.3.7 release: ALWAYS unconditional (never blocked by step-up, audit, or DB outage).
      if (channel.lease?.epoch === record.epoch) this.#release(channel, 'released');
      return;
    }
    if (record.action !== 'acquire') {
      this.#dropBrowser(channel.browser, 'protocol-error');
      return;
    }
    const mapping = channel.mapping;
    const browser = channel.browser;
    if (!mapping?.opened || !channel.browserReady || !browser.socket) return;
    // Nothing can be asked before the workstation answers the sync of this channel: the page is
    // answered, and can press again.
    // Nor while the workstation is away for its pages (RESULTS #15).
    if (channel.sync || mapping.link.quiet || channel.node.workspaceGrace?.has(channel.sid)) {
      return this.#refuseControl(channel, 'refused-held');
    }
    const holder = this.#controller(channel);
    // One request at a time for a terminal, until the workstation has answered it (M5).
    if ((holder && !this.#leftBehind(holder, channel)) || [...channel.node.channels].some((peer) =>
      sameTerminal(peer, record) && (peer.attempt !== undefined || peer.mapping?.asking !== undefined))) {
      this.#refuseControl(channel, 'refused-held');
      return;
    }
    // §4.3.7 acquire: BASE + opted in and operable for the exact
    // (sid, generation, incarnation) + no lease held by another connection,
    // except the one that this person left behind: `#authorizeAcquire` ends it.
    const base = this.#base(browser);
    if (!base.ok) {
      this.#refuseControl(channel, 'refused-step-up-required', this.#refusalReason(base));
      return;
    }
    const terminal: TerminalTarget = {
      sid: channel.sid, generation: recordGeneration(record), incarnation: record.incarnation,
      shareRevision: channel.identity?.shareRevision,
    };
    const optIn = evaluateOptIn(this.#optInOf(channel.node.attachment), terminal);
    if (!optIn.ok) {
      // §7 item 6: a term.* that does not match the current row's
      // (generation, incarnation) is `stale-incarnation`; an absent sid is
      // `excluded`.
      this.#sendBrowser(browser, {
        t: 'err', ch: channel.ch, code: optIn.reason === 'stale-incarnation' ? 'stale-incarnation' : 'excluded',
        retryable: false,
      });
      return;
    }
    let allowed = false;
    try { allowed = mapping.link.mayOperate(); } catch { allowed = false; }
    if (!allowed) {
      this.#refuseControl(channel, 'refused-step-up-required', 'v1-timebox-expired');
      return;
    }

    const grant = this.#hasValidControlGrant(browser, channel.sid) ? browser.controlGrant : undefined;
    const leaseExpiresAtMs = this.#leaseDeadlineFor(browser, grant);
    // r4 M1: initiation eligibility is separate from execution authorization.
    // `acquire-init` needs no grant, no lease and no proof; the lease bound it
    // computes uses the session when no grant exists yet.
    const possibleLease = computeLeaseExpiresAtMs({
      sessionExpiresAtMs: browser.session.expiresAt,
      grantExpiresAtMs: grant?.expiresAtMs ?? browser.session.expiresAt,
      epochGrantedAtMs: this.#clock.now(),
      ...(this.#v1ExpiresAtMs !== undefined ? { v1ExpiresAtMs: this.#v1ExpiresAtMs } : {}),
    });
    const auditHealthy = this.#auditGate?.isHealthy() ?? true;
    const healthyControlDeps = (this.#controlStateStore?.isOperational() ?? true) &&
      auditHealthy && !this.brokerFencePending();
    const init = evaluateAcquireInit(base, {
      optedIn: optIn,
      healthyControlDeps,
      heldByOther: false,
      ...(possibleLease !== undefined ? { possibleLeaseExpiresAtMs: possibleLease } : {}),
    });
    if (!init.ok) {
      // An unhealthy audit dependency reports `audit-unavailable`; the other
      // initiation refusals keep their own wire spelling.
      const reason = init.reason === 'recovery-unavailable' && !auditHealthy
        ? 'audit-unavailable'
        : this.#refusalReason(init);
      this.#refuseControl(channel, 'refused-step-up-required', reason);
      return;
    }
    // Routine control: no challenge, no proof. A legacy `acquireChallengeId`
    // on the record is ignored (see protocol.ts) — it proves nothing either
    // way. In a gated composition `#authorizeAcquire` issues the connection
    // grant from the server-verified site session once the live share and
    // health checks pass again; no step-up JTI is consumed there either.
    // `acquire-execute`: init + a valid grant on this exact connection + a
    // computed valid per-lease deadline. Still no existing lease required.
    // In a gate-less composition there is no grant and the deadline is
    // bounded by the session alone, as before.
    const exec = evaluateAcquireExecute(init, {
      hasGrant: true,
      ...(leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs } : {}),
    });
    if (!exec.ok) {
      this.#refuseControl(channel, 'refused-step-up-required', this.#refusalReason(exec));
      return;
    }

    // The grant valid at receipt must still be the live one when the workstation is asked
    // and when it answers: the checks compare the object itself.
    const attempt: Attempt = { fence: this.#authorizationFence, grant };
    channel.attempt = attempt;
    if (this.#canMutate === undefined && !this.#durableAudit) {
      if (holder) this.#endLeftBehind(holder, browser);
      if (this.#closedWithLink(channel, mapping, attempt)) return this.#refuseControl(channel, 'refused-held');
      this.#ask(channel, mapping, attempt, leaseExpiresAtMs);
      return;
    }
    this.#schedule();
    void this.#authorizeAcquire(channel, mapping, attempt);
  }

  /** The authorized request goes to the workstation, and waits for its answer. */
  #ask(channel: Channel, mapping: Mapping, attempt: Attempt, leaseExpiresAtMs?: number): void {
    const { generation, incarnation, shareRevision } = channel.identity!;
    attempt.asked = { until: this.#clock.now() + graceMs, leaseExpiresAtMs };
    mapping.asking = attempt;
    // Review #12: a clean outbound object. r4 §4.3.4: it carries the captured identity
    // and share revision. §4.3.2: and the per-lease deadline in server time, so the
    // end of the browser session ends each workstation lease.
    this.#sendTrunk(mapping.link, {
      t: 'term.ctl', ch: mapping.ch, sid: channel.sid, generation, incarnation,
      ...(shareRevision !== undefined ? { shareRevision } : {}), action: 'acquire',
      ...(leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs } : {}),
    });
    this.#schedule();
  }

  /** §4.3.2 per-lease deadline for a grant, in server time; `undefined` when too short. */
  #leaseDeadlineFor(browser: Browser, grant?: ConnectionControlGrant): number | undefined {
    const now = this.#clock.now();
    return computeLeaseExpiresAtMs({
      sessionExpiresAtMs: browser.session.expiresAt,
      // Without a gate there is no connection grant; the session bounds the lease.
      grantExpiresAtMs: grant?.expiresAtMs ?? browser.session.expiresAt,
      epochGrantedAtMs: now,
      ...(this.#v1ExpiresAtMs !== undefined ? { v1ExpiresAtMs: this.#v1ExpiresAtMs } : {}),
    });
  }

  /** Recomputes the deadline synchronously at forward time. */
  #lateLeaseDeadline(browser: Browser): number | undefined {
    return this.#leaseDeadlineFor(browser, this.#hasValidControlGrant(browser) ? browser.controlGrant : undefined);
  }

  /**
   * §4.3.7 acquire predicate, evaluated with **no await** before the workstation is
   * asked, and again when it answers: a request can end, and a row can change, meanwhile.
   */
  #mayAcquire(channel: Channel, attempt: Attempt): PredicateDecision {
    const browser = channel.browser;
    const base = this.#base(browser);
    if (!base.ok) return base;
    const mapping = channel.mapping;
    if (!mapping || channel.waitingForObserve) return { ok: false, reason: 'not-controller' };
    let allowed = false;
    try { allowed = mapping.link.mayOperate(); } catch { allowed = false; }
    if (!allowed) return { ok: false, reason: 'timebox-expired' };
    const optIn = evaluateOptIn(this.#optInOf(channel.node.attachment), {
      sid: channel.sid, generation: channel.identity?.generation ?? '', incarnation: channel.identity?.incarnation ?? '',
      shareRevision: channel.identity?.shareRevision,
    });
    if (!optIn.ok) return optIn;
    if (channel.node.workspaceGrace?.has(channel.sid) || attempt.fence !== this.#authorizationFence || (this.#stepUpGate !== undefined &&
        (attempt.grant === undefined || !this.#hasValidControlGrant(browser, channel.sid) || browser.controlGrant !== attempt.grant))) {
      return { ok: false, reason: 'step-up-required' };
    }
    return base;
  }

  async #authorizeAcquire(
    channel: Channel,
    mapping: Mapping,
    attempt: Attempt,
  ): Promise<void> {
    const browser = channel.browser;
    const socket = browser.socket;
    // Stale-completion protection: the attempt's fence, grant, mapping and
    // socket captured at receipt must still be current after every await,
    // or nothing applies. The live share is re-consulted by `#mayAcquire`
    // below, in the same synchronous turn as the forward.
    const isStillLive = () =>
      this.#accepting && channel.attempt === attempt && attempt.fence === this.#authorizationFence &&
      channel.mapping === mapping && mapping.opened && channel.browserReady && !channel.waitingForObserve &&
      browser.socket === socket && !channel.sync &&
      browser.channels.get(channel.ch) === channel;
    // Every way out goes through here: the request is over, a later one is left alone.
    const end = () => {
      if (channel.attempt === attempt) channel.attempt = undefined;
    };
    // The site cannot write what it does. That failure also moves the fence, which ends the
    // request, so the page is told as long as no later request speaks for this channel.
    const unavailable = () => {
      const waits = this.#accepting && browser.socket === socket && channel.browserReady &&
        browser.channels.get(channel.ch) === channel && (channel.attempt ?? attempt) === attempt;
      end();
      if (!waits) return;
      this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
      this.#schedule();
    };

    const fail = (reason: ControlRefusalReason) => {
      // Capture liveness BEFORE the attempt ends: `isStillLive` reads it.
      const live = isStillLive();
      end();
      if (live) {
        this.#refuseControl(channel, 'refused-step-up-required', reason);
        this.#schedule();
      }
    };

    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) return unavailable();
    }

    // Issue (or renew) the routine grant from the verified site session,
    // only now that the request is still live and the share it captured is
    // the share still published. A session that is not a live passkey
    // sign-in issues nothing and ends here, with no challenge to redeem.
    // `#mayAcquire` below re-checks the same share, grant and fence in the
    // synchronous turn that forwards the acquire.
    if (this.#stepUpGate !== undefined &&
        !(attempt.grant && browser.controlGrant === attempt.grant && this.#hasValidControlGrant(browser, channel.sid))) {
      if (!isStillLive()) return end();
      const shared = channel.node.workspaceGrace?.has(channel.sid)
        ? { ok: false as const, reason: 'not-opted-in' as const }
        : evaluateOptIn(this.#optInOf(channel.node.attachment),
            { sid: channel.sid, generation: channel.identity?.generation ?? '', incarnation: channel.identity?.incarnation ?? '',
              shareRevision: channel.identity?.shareRevision });
      if (!shared.ok) return fail(this.#refusalReason(shared));
      const current = this.#hasValidControlGrant(browser, channel.sid) ? browser.controlGrant : undefined;
      const grant = current ?? this.#issueSessionControlGrant(browser);
      if (!grant) return fail('step-up-required');
      attempt.grant = grant;
      browser.left?.delete(channel.sid);
      // §2.4 step 0: push `conn.state` (`controlGrant: true`) so the live UI lifts its write-fence hint.
      if (!current) this.#publishConnState(browser);
    }

    if (!isStillLive()) return end();
    const lateBase = this.#base(browser);
    if (!lateBase.ok) return fail(this.#refusalReason(lateBase));

    // S5 / Review #4: write-ahead durable audit before forwarding term.ctl acquire.
    if (this.#auditGate) {
      attempt.opId = this.#auditGate.newOpId();
      const committed = await this.#auditGate.commitIntent('term-ctl-intent', {
        opId: attempt.opId,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        connectionId: browser.id,
        // The verified login token's identifier correlates the control with its site session.
        ...(browser.session.loginJti === undefined ? {} : { jti: browser.session.loginJti }),
      });
      if (!committed) return unavailable();
    }
    // M1: the health read before the waits can be over: it is read again before the last checks.
    let healthy = true;
    if (this.#canMutate) {
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
    }

    // MAJOR-4 / SAT-16: an acquire that is not forwarded closes its intent, so
    // that reconciliation never appends `uncertain` for it.
    const closeIntent = (reason: string) => {
      if (!attempt.opId || !this.#auditGate) return;
      this.#auditGate.recordOutcome('term-ctl-outcome', {
        opId: attempt.opId,
        outcome: 'refused',
        reason,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        connectionId: browser.id,
      });
    };
    // §4.3.2 / SAT-16: the full acquire predicate is evaluated a second time
    // here, and everything below follows in the SAME synchronous turn: there is
    // deliberately no `await` between these checks and `#sendTrunk`.
    if (!isStillLive()) {
      closeIntent('revoked-during-audit-wait');
      return end();
    }
    if (!healthy) {
      closeIntent('audit-unavailable');
      return unavailable();
    }
    const decision = this.#mayAcquire(channel, attempt);
    if (!decision.ok) {
      // A kill, lease deadline, opt-out or logout during the audit wait
      // forwards zero bytes, and the refused outcome records exactly that.
      closeIntent(
        decision.reason === 'killed' || decision.reason === 'node-quarantined' ||
        decision.reason === 'not-controller' ||
        decision.reason === 'stale-incarnation' || decision.reason === 'not-opted-in' ||
        decision.reason === 'step-up-required'
          ? 'revoked-during-audit-wait'
          : this.#refusalReason(decision),
      );
      return fail(this.#refusalReason(decision));
    }
    const leaseExpiresAtMs = this.#lateLeaseDeadline(browser);
    if (leaseExpiresAtMs === undefined) {
      closeIntent('lease-too-short');
      return fail('lease-too-short');
    }
    const holder = this.#controller(channel);
    if (holder || mapping.link.quiet) {
      // The page that left this lease behind can be back since the request, and nothing is asked
      // of a workstation that is away for its pages.
      if (mapping.link.quiet || !this.#leftBehind(holder!, channel)) {
        closeIntent('refused-held');
        end();
        this.#refuseControl(channel, 'refused-held');
        return this.#schedule();
      }
      // Authorized: now, and not before, the lease left behind ends.
      this.#endLeftBehind(holder!, browser, attempt.opId);
      if (this.#closedWithLink(channel, mapping, attempt)) {
        closeIntent('link-lost');
        if (browser.socket === socket) this.#refuseControl(channel, 'refused-held');
        return this.#schedule();
      }
    }
    this.#ask(channel, mapping, attempt, leaseExpiresAtMs);
  }

  /** A close that cannot be written ends its link, and the request that was to follow it. */
  #closedWithLink(channel: Channel, mapping: Mapping, attempt: Attempt): boolean {
    if (channel.attempt === attempt && channel.mapping === mapping && mapping.link.node.link === mapping.link) return false;
    if (channel.attempt === attempt) channel.attempt = undefined;
    return true;
  }

  /**
   * The page of `holder` is gone, the page of `channel` belongs to the same person, and the
   * channel of the old page is still open on the same link. When only the workstation
   * is cut, the page still has its socket: its lease is not left behind.
   */
  #leftBehind(holder: Channel, channel: Channel): boolean {
    const old = holder.parked ?? holder.mapping;
    return holder.browser.socket === undefined && holder.lease?.graceAt !== undefined &&
      sameScope(holder.browser.session, channel.browser.session) &&
      old?.opened === true && old.link === channel.mapping?.link;
  }

  /**
   * Ends a lease left behind, for the authorized request of `browser`, which follows on the same
   * ordered link. The workstation ends the old lease as it reads the close, before it reads the
   * request, and grants only when its terminal has no controller: there are never two.
   */
  #endLeftBehind(holder: Channel, browser: Browser, opId?: string): void {
    this.#audit.record('control-taken-over', 1, {
      ...(opId ? { opId } : {}),
      nodeId: holder.node.attachment.nodeId, sid: holder.sid, epoch: holder.lease!.epoch,
      connectionId: browser.id, reason: 'page-gone',
    });
    // If the old page comes back, it opens another channel and reads `released`, as after the grace.
    this.#forgetLease(holder, 'released', false);
    this.#closeParked(holder);
    this.#remove(holder);
  }

  /**
   * M5: the trunk does not check this record. A state the site does not know, or an epoch that
   * is not one, changes nothing. A grant answers the acquire of this channel; a refusal does too,
   * and never ends a lease; a loss ends the epoch it names, and only that one.
   */
  #controlState(channel: Channel, mapping: Mapping, record: ControlState): void {
    // The type says what the workstation should send, not what reaches here.
    const named: unknown = record.epoch;
    if (named !== undefined && (typeof named !== 'number' || !ordinal(named, 1))) return;
    const epoch = named as number | undefined;
    if (record.state === 'granted') return this.#granted(channel, mapping, record);
    if (losses.has(record.state)) {
      // Without the epoch it ends, a loss cannot be told from a late one.
      if (epoch === undefined) return;
      if (channel.lease?.epoch === epoch) {
        this.#forgetLease(channel, record.state as LossOrLeaseExpired, false);
        this.#closeParked(channel, true);
        // The page is gone: nothing keeps its own channel either.
        if (!channel.browserReady) this.#unmap(channel, true, true);
      } else if (channel.sync?.epoch === epoch) {
        if (this.#losses.get(this.#lossKey(channel, epoch)) === record.state) return;
        this.#rememberLoss(channel, epoch, record.state as LossOrLeaseExpired);
      } else {
        return;
      }
      return this.#relayControl(channel, record);
    }
    if (!refusals.has(record.state)) return;
    // Only the acquire this channel asked can be refused. A refusal that names an epoch
    // must name the current one: a late answer never ends a later request.
    const asking = mapping.asking;
    if (asking === undefined || (epoch !== undefined && epoch !== channel.epochFloor)) return;
    mapping.asking = undefined;
    // Its request can be over already, and its page answered.
    if (channel.attempt === asking) this.#answered(channel, asking, record.state);
  }

  #granted(channel: Channel, mapping: Mapping, record: Extract<ControlState, { state: 'granted' }>): void {
    // M2: the workstation repeats the grant of a lease that is still bound to this channel.
    if (channel.lease?.epoch === record.epoch) return;
    const asking = mapping.asking;
    mapping.asking = undefined;
    // B1: only the request that asked, and that is not over, can be answered.
    const attempt = asking !== undefined && channel.attempt === asking ? asking : undefined;
    if (this.#losses.has(this.#lossKey(channel, record.epoch))) {
      // A lease that is over here, repeated by a workstation that has not finished ending
      // it: the request finds the terminal held. The release is already on its way.
      if (attempt) this.#answered(channel, attempt, 'refused-held');
      return;
    }
    if (!ordinal(record.epoch, channel.epochFloor + 1) || this.#controller(channel)) {
      this.#dropLink(mapping.link, 'protocol-error');
      return;
    }
    for (const peer of channel.node.channels) {
      if (sameTerminal(peer, record)) peer.epochFloor = Math.max(peer.epochFloor, record.epoch);
    }
    if (attempt) channel.attempt = undefined;
    const ctlOpId = attempt?.opId;
    // MAJOR-2: the workstation acknowledgement alone never installs a lease. The
    // whole predicate of the request is evaluated again, synchronously: its fence, its
    // exact grant, the base, the link, the row and the deadlines. A `granted` that nobody
    // waits for, or that comes too late, releases the workstation epoch and answers the
    // browser with a loss state — never a fake "in control" indicator, never a link drop.
    const grantedAtMs = this.#clock.now();
    const forwardedDeadline = attempt?.asked?.leaseExpiresAtMs;
    const gated = this.#stepUpGate !== undefined;
    // Only a check that a lease is still possible now: recomputing it here
    // would move the 2 h cap by the time the workstation took to answer.
    const late = attempt !== undefined && attempt.asked!.until <= grantedAtMs;
    const decision = attempt && !late ? this.#mayAcquire(channel, attempt) : undefined;
    if (!attempt || late || !decision!.ok ||
        (gated && (forwardedDeadline === undefined || this.#lateLeaseDeadline(channel.browser) === undefined))) {
      this.#sendTrunk(mapping.link, {
        t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch: record.epoch,
      });
      this.#rememberLoss(channel, record.epoch, 'released');
      // A request already answered, by its deadline or its end, is not answered twice. The page
      // has no epoch yet: it is answered by one refusal that names none, with its real cause.
      if (late) this.#answered(channel, attempt!, 'refused-held', 'no-answer');
      else if (attempt) {
        const reason = decision!.ok ? 'lease-too-short' : this.#refusalReason(decision!);
        this.#ctlOutcome(channel, attempt, 'refused', reason, record.epoch);
        this.#refuseControl(channel, 'refused-step-up-required', reason);
      }
      this.#schedule();
      return;
    }
    channel.lease = {
      epoch: record.epoch, idleAt: grantedAtMs + idleMs, ackThrough: 0,
      outcomeThrough: 0, sentThrough: 0, pending: new Map(), pendingBytes: 0, opIds: new Map(),
      // §4.3.2: the lease carries the deadline the workstation was given, so the
      // broker and the workstation expire it at the same instant. In a gated
      // composition the fallback is unreachable (an undefined deadline takes
      // the stale path above); gate-less compositions keep the old behavior.
      leaseExpiresAtMs: forwardedDeadline ?? grantedAtMs + idleMs,
    };
    this.#armLeaseExpiry(channel);
    this.#audit.record('control-granted', 1, {
      ...(ctlOpId ? { opId: ctlOpId } : {}),
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      epoch: record.epoch,
      connectionId: channel.browser.id,
    });
    this.#ctlOutcome(channel, attempt, 'applied', undefined, record.epoch);
    this.#relayControl(channel, record);
  }

  /** The request of `attempt` ends without control: the workstation refused it, or the site did for it. */
  #answered(channel: Channel, attempt: Attempt, state: string, reason = state, tell = true): void {
    channel.attempt = undefined;
    this.#audit.record('control-refused', 1, {
      ...(attempt.opId ? { opId: attempt.opId } : {}),
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      reason,
      connectionId: channel.browser.id,
    });
    this.#ctlOutcome(channel, attempt, 'refused', reason);
    if (!tell) return;
    const { generation, incarnation } = channel.identity!;
    this.#sendChannel(channel, { t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, generation, incarnation, state } as ControlState);
  }

  #ctlOutcome(channel: Channel, attempt: Attempt, outcome: 'applied' | 'refused', reason?: string, epoch?: number): void {
    if (!attempt.opId || !this.#auditGate) return;
    this.#auditGate.recordOutcome('term-ctl-outcome', {
      opId: attempt.opId,
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      ...(epoch !== undefined ? { epoch } : {}),
      connectionId: channel.browser.id,
    });
  }

  #relayControl(channel: Channel, record: ControlState): void {
    // Amendment 4: the page compares this state against the identity
    // `term.opened` gave it, so the relay names the channel's canonical identity
    // whatever the producer stamped on the record.
    const { generation, incarnation } = channel.identity!;
    const frame = { ...record, generation, incarnation, ch: channel.ch };
    if ('syncEnded' in frame) delete frame.syncEnded;
    this.#sendChannel(channel, frame);
    this.#pruneBrowser(channel.browser);
  }

  async mutateChat(session: BrowserSession, view: ChatView, command: ChatMutation): Promise<ChatAdmission> {
    const browser = this.#browsers.get(view.connectionId);
    const channel = browser?.channels.get(view.ch);
    const mapping = channel?.mapping;
    const lease = channel?.lease;
    const grant = browser?.controlGrant;
    const fence = this.#authorizationFence;
    const audit = this.#auditGate;
    const { epoch, payload } = command;
    const operation = payload.t === 'sx.input' ? 'sx-input' : 'sx-permission';
    if (!audit || !this.#stepUpGate || !audit.isHealthy()) return 503;
    if (!ordinal(command.byteCount, 1) || command.byteCount > 8192) return 413;
    if (!browser || !channel || !mapping || !grant || !lease || lease.epoch !== epoch) return 403;
    // Own words answer a question, never a permission (spec 7.6). Neither the handle nor anything else leaves.
    if (payload.t === 'sx.permission' && (!isRemoteDecision(payload.decision) || 'words' in payload)) return 409;
    // An answer names the epoch of this controller and the earlier of the grant and lease ends:
    // the workstation takes it only from a positive epoch before that time.
    const frame = payload.t === 'sx.permission'
      ? { ...payload, epoch, grantExpiresAtMs: Math.min(grant.expiresAtMs, lease.leaseExpiresAtMs), ch: mapping.ch, sid: view.sid }
      : { ...payload, ch: mapping.ch, sid: view.sid };
    if (!isSxRecord({ ...frame, v: 1, s: Number.MAX_SAFE_INTEGER })) return 409;
    // The whole record, escapes included, with the largest channel and hop sequence.
    const byteCount = payload.t === 'sx.permission'
      ? Math.max(command.byteCount, recordLength({ ...frame, ch: Number.MAX_SAFE_INTEGER, v: 1, s: Number.MAX_SAFE_INTEGER }))
      : command.byteCount;
    if (byteCount > 8192) return 413;

    const allowed = () =>
      this.resolveChatView(session, view.chatViewRef, view.sid) === view &&
      channel.mapping === mapping && channel.lease === lease && !channel.sync && !channel.parked &&
      lease.graceAt === undefined && lease.idleAt > this.#clock.now() && browser.controlGrant === grant &&
      this.#authorizationFence === fence && audit.isHealthy() &&
      this.#mutateDecision(browser, channel, byteCount).ok && command.current();
    // The workstation answers on the link of its node, and it can still send the receipt. A quiet
    // link keeps its leases (`#quiet`): nothing leaves on it, the refusal comes before any write.
    const linked = () => payload.t !== 'sx.permission' ||
      (!mapping.link.quiet && mapping.link.node.link === mapping.link && mapping.chat?.watch?.canDeliver() === true);
    if (!allowed()) return 409;
    if (!linked()) return 503;

    // Capture ownership before enqueueing. The audit wait and synchronous write
    // serialize with PTY input. Waiting for a provider receipt never holds the queue.
    const run = async (): Promise<ChatAdmission> => {
      if (!allowed()) return 409;
      if (!linked()) return 503;
      if (this.#canMutate) {
        try { if (!await this.#canMutate()) return 503; } catch { return 503; }
        if (!allowed()) return 409;
        if (!linked()) return 503;
      }
      // The size of an answer would tell its decision or its option: only a message keeps its size.
      const meta = {
        opId: audit.newOpId(), nodeId: view.nodeId, sid: view.sid,
        connectionId: browser.id, epoch, ...(operation === 'sx-input' ? { byteCount } : {}),
        ...(command.approvalId === undefined ? {}
          : { approvalSha256: createHash('sha256').update(command.approvalId).digest('hex') }),
      };
      let completed = false;
      const finish: ChatOutcome = (outcome, reason) => {
        if (completed) return;
        completed = true;
        audit.recordOutcome(`${operation}-outcome`, { ...meta, outcome, reason });
      };
      if (!await audit.commitIntent(`${operation}-intent`, meta)) {
        finish('refused', 'audit-unavailable');
        return 503;
      }
      if (!allowed()) {
        finish('refused', 'revoked');
        return 409;
      }
      // Checked again after the wait for the intent, with no wait before the write.
      if (!linked()) {
        finish('refused', 'link-unavailable');
        return 503;
      }
      lease.idleAt = this.#clock.now() + idleMs;
      const lost = command.dispatch(mapping.ch, finish);
      try {
        if (!this.#sendTrunk(mapping.link, frame)) lost();
      } catch {
        lost();
      }
      this.#schedule();
      return 202;
    };
    const pending = (channel.inputChain ?? Promise.resolve()).then(run);
    channel.inputChain = pending.then(() => undefined, () => undefined);
    return pending;
  }

  readonly #uploads = new Set<string>();

  async uploadChatFile(session: BrowserSession, view: ChatView, file: FileUpload & {
    epoch: number; revision: number; key: string;
  }): Promise<UploadResult> {
    const browser = this.#browsers.get(view.connectionId);
    const channel = browser?.channels.get(view.ch);
    const mapping = channel?.mapping;
    const watch = mapping?.chat?.watch;
    const lease = channel?.lease;
    const grant = browser?.controlGrant;
    const audit = this.#auditGate;
    const fence = this.#authorizationFence;
    const options = watch?.options;
    if (!audit?.isHealthy() || !this.#stepUpGate) return uploadRefusal('file-cut');
    if (!browser || !channel || !mapping || !grant || !lease || lease.epoch !== file.epoch) {
      return uploadRefusal('not-controller');
    }
    if (!watch || !options?.files || options.revision !== file.revision) return uploadRefusal('file-type');
    const allowed = () => !file.signal.aborted && !watch.closed && watch.options === options &&
      this.resolveChatView(session, view.chatViewRef, view.sid) === view &&
      channel.mapping === mapping && !channel.sync && !channel.parked &&
      channel.lease === lease && lease.graceAt === undefined && lease.idleAt > this.#clock.now() &&
      browser.controlGrant === grant && this.#authorizationFence === fence &&
      audit.isHealthy() && this.#mutateDecision(browser, channel, 1).ok;
    const linked = () => !mapping.link.quiet && mapping.link.node.link === mapping.link;
    if (!allowed()) return uploadRefusal('not-controller');
    if (!linked()) return uploadRefusal('file-cut');
    const target = JSON.stringify([view.tenantId, view.meshId, view.nodeId, view.enrolmentRef, view.sid]);
    if (this.#uploads.has(target)) return { status: 409, reason: 'file-cut' };
    this.#uploads.add(target);
    const upload = createHash('sha256').update(JSON.stringify([session.siteSessionId, file.epoch, file.key])).digest('hex');
    const { ch, link } = mapping;
    const meta = { opId: audit.newOpId(), nodeId: view.nodeId, sid: view.sid, connectionId: browser.id,
      epoch: file.epoch, byteCount: file.size };
    let intended = false;
    let started = false;
    let kept = false;
    try {
      if (this.#canMutate && !await this.#canMutate()) return uploadRefusal('file-cut');
      if (!allowed()) return uploadRefusal('not-controller');
      intended = true;
      if (!await audit.commitIntent('sx-file-intent', meta) || !linked()) return uploadRefusal('file-cut');
      if (!allowed()) return uploadRefusal('not-controller');
      const result = await transferFile(file, this.#clock, (n, of, dataB64) => {
        if (!allowed() || !linked()) return false;
        started = true;
        const piece = { t: 'x-sx-file', ch, kind: 'piece', upload, n, of, dataB64 } as const;
        return this.#sendTrunk(link, n === 0 ? { ...piece, name: file.name, size: file.size,
          sha256: file.sha256, epoch: file.epoch,
          grantExpiresAtMs: Math.min(grant.expiresAtMs, lease.leaseExpiresAtMs) } : piece);
      }, receive => {
        watch.cancelUpload = () => receive();
        watch.onFile = reply => { if (reply.upload === upload) receive(reply); };
      });
      kept = 'file' in result;
      if (file.signal.aborted || !linked()) return uploadRefusal('file-cut');
      return allowed() ? result : uploadRefusal('not-controller');
    } catch {
      return uploadRefusal('file-cut');
    } finally {
      watch.cancelUpload = watch.onFile = undefined;
      try {
        if (started && !kept && channel.mapping === mapping && linked()) {
          this.#sendTrunk(link, { t: 'x-sx-file', ch, kind: 'drop', upload });
        }
      } finally {
        this.#uploads.delete(target);
        if (intended) audit.recordOutcome('sx-file-outcome', { ...meta, outcome: kept ? 'applied' : 'refused' });
      }
    }
  }

  #input(browser: Browser, channel: Channel | undefined, record: Input): void {
    const lease = channel?.lease;
    const mapping = channel?.mapping;
    const refuse = (reason: string) => this.#sendBrowser(browser, {
      t: 'term.in.ack', ch: record.ch, inSeq: record.inSeq, result: 'refused', reason,
    });
    if (!channel || !sameTerminal(channel, record) || !lease || record.epoch !== lease.epoch) {
      refuse('stale-epoch');
      return;
    }
    if (!mapping?.opened || !channel.browserReady || channel.sync || lease.graceAt !== undefined) {
      refuse('not-controller');
      return;
    }
    // Review #12 & S4: strictly validate origin at runtime.
    if (record.origin !== 'user' && record.origin !== 'terminal-reply') {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    // §4.3.7 mutate: BASE + opted in + live grant + this connection holds the
    // lease (sid, epoch) + `now < leaseExpiresAtMs`.
    const mutate = this.#mutateDecision(browser, channel, 4096);
    if (!mutate.ok) {
      const reason = this.#refusalReason(mutate);
      refuse(mutate.reason === 'lease-expired' ? 'timebox-expired' : reason);
      if (mutate.reason !== 'payload-too-large') this.#release(channel, 'released');
      return;
    }
    // S1: verify the active connection-bound routine grant on every term.in when gated.
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser, channel.sid)) {
      refuse('not-controller');
      this.#release(channel, 'released');
      return;
    }
    if (!ordinal(record.ackThrough, lease.ackThrough) || record.ackThrough > lease.outcomeThrough ||
        !ordinal(record.inSeq, 1)) return this.#dropBrowser(browser, 'protocol-error');
    if (record.inSeq <= lease.sentThrough) {
      refuse('already-acked');
      return;
    }
    const bytes = base64Bytes(record.dataB64, 4096);
    if (bytes <= 0 || record.inSeq !== lease.sentThrough + 1) return this.#dropBrowser(browser, 'protocol-error');
    if (record.files !== undefined) {
      const offer = mapping.chat?.watch?.options?.files;
      const text = Buffer.from(record.dataB64, 'base64').toString('utf8');
      const plain = text.startsWith('\x1b[200~') && text.endsWith('\x1b[201~') ? text.slice(6, -6) : text;
      const reason = record.chat !== true || record.origin !== 'user' || !offer || mapping.chat?.watch?.closed
        ? 'file-type'
        : !Array.isArray(record.files) || record.files.length < 1 || record.files.length > offer.maxFiles ||
            !record.files.every(sessionFileId) || new Set(record.files).size !== record.files.length
          ? 'file-many'
          : Buffer.byteLength(plain) > SESSION_FILE_TEXT_BYTES || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(plain)
            ? 'file-text' : undefined;
      if (reason) {
        refuse(reason);
        // The workstation cannot skip the rejected input sequence.
        this.#release(channel, 'released');
        return;
      }
    }
    // S4: enforce deterministic terminal-reply allowlist (blocks OSC 52, DCS, APC) & 10/s rate limit.
    if (record.origin === 'terminal-reply') {
      const check = this.#authorizer.validateTerminalInput(
        `${browser.id}:${channel.ch}`,
        record.origin,
        record.dataB64,
        4096,
      );
      if (!check.ok) {
        refuse(check.reason);
        return;
      }
    }
    this.#ackThrough(lease, record.ackThrough);
    if (lease.pending.size >= inputRecords || lease.pendingBytes + bytes > inputBytes) {
      refuse('log-full');
      return;
    }

    const cleanOutbound: Input = {
      t: 'term.in',
      ch: mapping.ch,
      sid: record.sid,
      generation: channel.identity?.generation ?? recordGeneration(record),
      incarnation: channel.identity?.incarnation ?? record.incarnation,
      ...(channel.identity?.shareRevision !== undefined ? { shareRevision: channel.identity.shareRevision } : {}),
      epoch: record.epoch,
      inSeq: record.inSeq,
      ackThrough: record.ackThrough,
      origin: record.origin,
      dataB64: record.dataB64,
      ...(record.chat === true ? { chat: true as const } : {}),
      ...(record.files === undefined ? {} : { files: [...record.files] }),
    };

    if (!this.#auditGate) {
      if (this.#sendTrunk(mapping.link, cleanOutbound)) {
        lease.sentThrough = record.inSeq;
        lease.pending.set(record.inSeq, bytes);
        lease.pendingBytes += bytes;
        this.#renewIdle(lease, record.origin);
      }
      return;
    }

    // Reserve inSeq & pending window synchronously so consecutive inputs stay ordered,
    // then serialize durable pre-forward audit per channel (S5 / Review #4).
    lease.sentThrough = record.inSeq;
    lease.pending.set(record.inSeq, bytes);
    lease.pendingBytes += bytes;
    const prev = channel.inputChain ?? Promise.resolve();
    const next = prev.then(() => this.#durableInput(browser, channel, mapping, lease, cleanOutbound, bytes));
    channel.inputChain = next.catch(() => undefined);
  }

  /**
   * Input the page labels `user` keeps control. The shipped page labels the
   * answers of its terminal emulator `terminal-reply`; those do not. The label
   * is the page's word: a page that lies avoids the idle release, never the
   * 2 h lease cap nor the end of the session or of the v1 window.
   */
  #renewIdle(lease: Lease, origin: Input['origin']): void {
    if (origin === 'user') lease.idleAt = this.#clock.now() + idleMs;
  }

  async #durableInput(
    browser: Browser,
    channel: Channel,
    mapping: Mapping,
    lease: Lease,
    outbound: Input,
    bytes: number,
  ): Promise<void> {
    const auditGate = this.#auditGate!;
    // B2 (r2): the page numbers the inputs of a new lease from 1 again. A refusal of an input of the
    // lease before it would name one of them, and the page would end the new lease for it.
    const replaced = () => channel.lease !== undefined && channel.lease !== lease;
    // m3 (r3): the page can close this channel and open another one under the same number on the
    // same socket: a refusal for this one is not for that one.
    const socket = browser.socket;
    const here = () => browser.socket !== undefined && browser.socket === socket && channel.browserReady &&
      browser.channels.get(channel.ch) === channel && !replaced();
    const refuseAndRelease = (reason: string, opId?: string) => {
      lease.pending.delete(outbound.inSeq);
      lease.pendingBytes = Math.max(0, lease.pendingBytes - bytes);
      if (opId) {
        auditGate.recordOutcome('term-in-outcome', {
          opId,
          outcome: 'refused',
          reason,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: lease.epoch,
          inSeq: outbound.inSeq,
          origin: outbound.origin,
          byteCount: bytes,
          connectionId: browser.id,
        });
      }
      if (here()) {
        this.#sendBrowser(browser, {
          t: 'term.in.ack', ch: channel.ch, inSeq: outbound.inSeq, result: 'refused', reason,
        });
      }
      if (channel.lease === lease) this.#release(channel, 'released');
      this.#schedule();
    };

    // m1: the page left while this input waited. Its grant went with its socket, and its lease
    // keeps its grace: the input is dropped without ending the lease.
    const left = (opId?: string) => {
      if (socket !== undefined && browser.socket === socket && channel.browserReady && lease.graceAt === undefined) return false;
      lease.pending.delete(outbound.inSeq);
      lease.pendingBytes = Math.max(0, lease.pendingBytes - bytes);
      if (opId) {
        auditGate.recordOutcome('term-in-outcome', {
          opId, outcome: 'refused', reason: 'revoked-during-audit-wait', nodeId: channel.node.attachment.nodeId,
          sid: channel.sid, epoch: lease.epoch, inSeq: outbound.inSeq, origin: outbound.origin, byteCount: bytes,
          connectionId: browser.id,
        });
      }
      return true;
    };
    if (!this.#accepting || channel.lease !== lease || channel.mapping !== mapping || !mapping.opened) {
      return;
    }
    if (left()) return;
    const mutate = this.#mutateDecision(browser, channel, 1);
    if (!mutate.ok) {
      return refuseAndRelease(mutate.reason === 'lease-expired' ? 'timebox-expired' : this.#refusalReason(mutate));
    }
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (left()) return;
      if (!healthy) return refuseAndRelease('audit-unavailable');
    }

    const opId = auditGate.newOpId();
    const committed = await auditGate.commitIntent('term-in-intent', {
      opId,
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      epoch: lease.epoch,
      inSeq: outbound.inSeq,
      origin: outbound.origin,
      byteCount: bytes,
      connectionId: browser.id,
    }, { batch: true });

    if (!committed) {
      return refuseAndRelease('audit-unavailable', opId);
    }
    if (!this.#accepting || channel.lease !== lease || channel.mapping !== mapping || !mapping.opened) {
      // SAT-16: torn down while the intent was in flight (kill, logout,
      // opt-out, lease loss) — zero bytes forwarded, and the outcome is
      // recorded refused so reconciliation never replays the frame.
      lease.pending.delete(outbound.inSeq);
      lease.pendingBytes = Math.max(0, lease.pendingBytes - bytes);
      auditGate.recordOutcome('term-in-outcome', {
        opId,
        outcome: 'refused',
        reason: 'revoked-during-audit-wait',
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: lease.epoch,
        inSeq: outbound.inSeq,
        origin: outbound.origin,
        byteCount: bytes,
        connectionId: browser.id,
      });
      if (here()) {
        this.#sendBrowser(browser, {
          t: 'term.in.ack', ch: channel.ch, inSeq: outbound.inSeq, result: 'refused', reason: 'revoked-during-audit-wait',
        });
      }
      return;
    }
    if (left(opId)) return;
    if (outbound.files && (!mapping.chat?.watch?.options?.files || mapping.chat.watch.closed)) {
      return refuseAndRelease('file-type', opId);
    }
    // §4.3.2 / SAT-16: the full mutate predicate is re-evaluated here and the
    // forward follows in the SAME synchronous turn — no await in between. A
    // kill, a lease deadline, an opt-out or a logout during the audit wait
    // therefore forwards zero bytes.
    const lateMutate = this.#mutateDecision(browser, channel, 1);
    if (!lateMutate.ok) {
      // SAT-16: a kill, lease deadline, opt-out or logout that landed during
      // the audit wait is reported as revoked-during-audit-wait.
      return refuseAndRelease(
        lateMutate.reason === 'lease-expired'
          ? 'timebox-expired'
          : lateMutate.reason === 'killed' || lateMutate.reason === 'node-quarantined' ||
              lateMutate.reason === 'not-controller' ||
              lateMutate.reason === 'stale-incarnation' || lateMutate.reason === 'not-opted-in'
            ? 'revoked-during-audit-wait'
            : this.#refusalReason(lateMutate),
        opId,
      );
    }

    lease.opIds.set(outbound.inSeq, opId);
    this.#renewIdle(lease, outbound.origin);
    this.#sendTrunk(mapping.link, outbound);
    this.#schedule();
  }

  /**
   * §4.3.7 **mutate** predicate: `BASE` + opted in + live grant on this
   * connection + **this** connection holds the lease `(connectionId, sid, epoch)`
   * + `now < leaseExpiresAtMs` + payload bounds. A mutate without the lease is
   * refused `not-controller`.
   */
  #mutateDecision(browser: Browser, channel: Channel, maxBytes: number): PredicateDecision {
    const now = this.#clock.now();
    const base = this.#base(browser, now);
    if (!base.ok) return base;
    if (channel.waitingForObserve) return { ok: false, reason: 'not-controller' };
    const terminal: TerminalTarget = {
      sid: channel.sid,
      generation: channel.identity?.generation ?? '',
      incarnation: channel.identity?.incarnation ?? '',
      shareRevision: channel.identity?.shareRevision,
    };
    const optIn = evaluateOptIn(this.#optInOf(channel.node.attachment), terminal);
    if (!optIn.ok) return optIn;
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser, channel.sid)) {
      return { ok: false, reason: 'step-up-required' };
    }
    let allowed = false;
    try { allowed = channel.mapping?.link.mayOperate() ?? false; } catch { allowed = false; }
    if (!allowed) return { ok: false, reason: 'timebox-expired' };
    const lease = channel.lease;
    return evaluateMutate(base, {
      holdsLease: lease !== undefined,
      lease: lease
        ? { connectionId: browser.id, sid: channel.sid, epoch: lease.epoch, leaseExpiresAtMs: lease.leaseExpiresAtMs }
        : undefined,
      currentConnectionId: browser.id,
      nowMs: now,
      payloadOk: maxBytes > 0,
    });
  }

  /**
   * MAJOR-1 (§4.3.7): observe is `BASE + SHARED`. Callers pass the captured
   * catalogue identity (fresh opens) or the established channel identity, so
   * the exact opt-in/share check always runs; the sid-present fallback only
   * remains for defensive direct calls.
   */
  #observeOpen(
    browser: Browser,
    attachment: CatalogueAttachment,
    sid: string,
    identity?: { generation: Generation; incarnation: string; shareRevision?: string },
  ): PredicateDecision {
    const base = this.#base(browser);
    const shared = identity
      ? evaluateOptIn(this.#optInOf(attachment), { sid, ...identity })
      : this.#visibleSlice(attachment)?.rows.some((row) => row.sid === sid && row.operable)
        ? { ok: true as const }
        : { ok: false as const, reason: 'not-opted-in' as const };
    // A real share withdrawal wins even during a temporary loss of authority.
    if (!shared.ok && !base.ok && temporaryRefusal(base.reason)) return shared;
    const observe = evaluateObserve(base, shared);
    return observe.ok && !this.isAuditHealthy() ? { ok: false, reason: 'audit-unavailable' } : observe;
  }

  /**
   * Maps an observe predicate decision onto the browser-facing error code.
   * The open path keeps the historical `not-available` for opt-in absence
   * (default-deny observe); terminal latch codes stay explicit. The mutate
   * path's `excluded` mapping is untouched.
   */
  #observeErrorCode(decision: Extract<PredicateDecision, { ok: false }>): BrowserErrorCode {
    switch (decision.reason) {
      case 'killed':
        return 'killed';
      case 'node-quarantined':
        return 'node-quarantined';
      case 'audit-unavailable':
        return 'audit-unavailable';
      case 'broker-generation-unconfirmed':
      case 'authority-expired':
      case 'barrier-pending':
      case 'clock-unqualified':
      case 'restrictive-pending':
        return 'broker-generation-unconfirmed';
      case 'stale-incarnation':
        return 'stale-incarnation';
      default:
        return 'not-available';
    }
  }

  /** Maps a mutate predicate decision onto the browser-facing error code. */
  #mutateErrorCode(decision: Extract<PredicateDecision, { ok: false }>): BrowserErrorCode {
    switch (decision.reason) {
      case 'not-opted-in':
        return 'excluded';
      case 'step-up-required':
        return 'step-up-required';
      case 'not-controller':
      case 'lease-expired':
        return 'not-controller';
      default: {
        const code = this.#observeErrorCode(decision);
        return code === 'not-available' ? 'timebox-expired' : code;
      }
    }
  }

  // Only observation resumes. Never replay a refused mutation.
  #operationError(browser: Browser, ch: number, code: BrowserErrorCode): void {
    const channel = browser.channels.get(ch);
    if (channel?.browserReady && temporaryRefusal(code)) return this.#retryChannel(channel, code);
    this.#sendBrowser(browser, { t: 'err', ch, code, retryable: false });
  }

  #resize(browser: Browser, channel: Channel | undefined, record: Resize): void {
    const sendErr = (code: BrowserErrorCode) => this.#operationError(browser, record.ch, code);
    if (!channel || channel.sid !== record.sid || !channel.lease || !channel.mapping?.opened) {
      sendErr('not-controller');
      return;
    }
    const mutate = this.#mutateDecision(browser, channel, 1);
    if (!mutate.ok) {
      sendErr(this.#mutateErrorCode(mutate));
      if (mutate.reason !== 'not-controller' && mutate.reason !== 'lease-expired') {
        this.#release(channel, 'released');
      } else if (mutate.reason === 'lease-expired') {
        this.#release(channel, leaseExpiredLoss);
      }
      return;
    }
    const sizeCheck = this.#authorizer.validateResize(record.cols, record.rows);
    if (!sizeCheck.ok) {
      sendErr('protocol-error');
      return;
    }
    const mapping = channel.mapping;
    const outbound: Resize = {
      t: 'term.resize', ch: mapping.ch, sid: record.sid, cols: record.cols, rows: record.rows,
      // r4 §4.3.4: forwarded session operations carry the captured native identity.
      ...(channel.identity !== undefined
        ? {
          generation: channel.identity.generation,
          incarnation: channel.identity.incarnation,
          ...(channel.identity.shareRevision !== undefined ? { shareRevision: channel.identity.shareRevision } : {}),
        }
        : {}),
    };
    if (!this.#auditGate && !this.#canMutate) {
      channel.size = { cols: record.cols, rows: record.rows };
      this.#sendTrunk(mapping.link, outbound);
      return;
    }
    void this.#durableResizeOrStop(browser, channel, mapping, 'term-resize-intent', 'term-resize-outcome', outbound);
  }

  #stop(browser: Browser, channel: Channel | undefined, record: Stop): void {
    const sendErr = (code: BrowserErrorCode) => this.#operationError(browser, record.ch, code);
    if (!channel || !sameTerminal(channel, record) || !channel.mapping?.opened) {
      sendErr('not-available');
      return;
    }
    // §4.3.7 mutate: `term.stop` also needs the explicit confirmation, and it
    // stays a mutate — active routine grant, active lease, durable audit.
    if (record.confirm !== 'terminate-cli') {
      sendErr('not-controller');
      return;
    }
    const mutate = this.#mutateDecision(browser, channel, 1);
    if (!mutate.ok) {
      sendErr(this.#mutateErrorCode(mutate));
      if (mutate.reason !== 'not-controller' && mutate.reason !== 'lease-expired') {
        this.#release(channel, 'released');
      } else if (mutate.reason === 'lease-expired') {
        this.#release(channel, leaseExpiredLoss);
      }
      return;
    }
    const mapping = channel.mapping;
    const outbound: Stop = {
      t: 'term.stop',
      ch: mapping.ch,
      sid: record.sid,
      generation: channel.identity?.generation ?? recordGeneration(record),
      incarnation: channel.identity?.incarnation ?? record.incarnation,
      ...(channel.identity?.shareRevision !== undefined ? { shareRevision: channel.identity.shareRevision } : {}),
    };
    if (!this.#auditGate && !this.#canMutate) {
      this.#sendTrunk(mapping.link, outbound);
      return;
    }
    void this.#durableResizeOrStop(browser, channel, mapping, 'term-stop-intent', 'term-stop-outcome', outbound);
  }

  async #durableResizeOrStop(
    browser: Browser,
    channel: Channel,
    mapping: Mapping,
    intentEvent: 'term-resize-intent' | 'term-stop-intent',
    outcomeEvent: 'term-resize-outcome' | 'term-stop-outcome',
    outbound: Resize | Stop,
  ): Promise<void> {
    const sendErr = (code: BrowserErrorCode) => {
      if (browser.socket && channel.browserReady && channel.mapping === mapping) {
        this.#operationError(browser, channel.ch, code);
      }
    };
    // m1: as for an input, a page that left meanwhile ends nothing: its lease keeps its grace.
    // B2 (r2): the operation belongs to the lease it was asked under. Once that lease is over, it
    // does nothing, and nothing of it touches the next lease of the same page.
    const socket = browser.socket;
    const lease = channel.lease;
    const left = () => socket === undefined || browser.socket !== socket || !channel.browserReady ||
      channel.lease !== lease || channel.mapping !== mapping || lease?.graceAt !== undefined;
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (left()) return;
      if (!healthy) {
        sendErr('audit-unavailable');
        if (channel.lease) this.#release(channel, 'released');
        return;
      }
    }
    let opId: string | undefined;
    if (this.#auditGate) {
      opId = this.#auditGate.newOpId();
      const committed = await this.#auditGate.commitIntent(intentEvent, {
        opId,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: lease?.epoch,
        connectionId: browser.id,
      });
      if (!committed) {
        // The failure takes every lease itself: a later lease of this page is not this one's to end.
        if (channel.lease !== undefined && channel.lease !== lease) return;
        sendErr('audit-unavailable');
        if (channel.lease) this.#release(channel, 'released');
        return;
      }
    }
    if (!this.#accepting || !mapping.opened || !lease || left()) {
      // MAJOR-4 / SAT-16: torn down while the intent was in flight (kill,
      // logout, opt-out, lease loss) — zero bytes forwarded, and the
      // correlated refused outcome closes the intent so reconciliation
      // never appends `uncertain` for a refused resize/stop.
      if (opId && this.#auditGate) {
        this.#auditGate.recordOutcome(outcomeEvent, {
          opId,
          outcome: 'refused',
          reason: 'revoked-during-audit-wait',
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: lease?.epoch,
          connectionId: browser.id,
        });
      }
      return;
    }
    const mutate = this.#mutateDecision(browser, channel, 1);
    if (!mutate.ok) {
      // MAJOR-4 / SAT-16: a kill, lease deadline, opt-out or logout during
      // the audit wait forwards zero bytes; the correlated refused outcome
      // records exactly that.
      if (opId && this.#auditGate) {
        const decisionReason = mutate.reason;
        this.#auditGate.recordOutcome(outcomeEvent, {
          opId,
          outcome: 'refused',
          reason:
            decisionReason === 'lease-expired'
              ? 'timebox-expired'
              : decisionReason === 'killed' || decisionReason === 'node-quarantined' ||
                decisionReason === 'not-controller' ||
                decisionReason === 'stale-incarnation' || decisionReason === 'not-opted-in' ||
                decisionReason === 'step-up-required'
                ? 'revoked-during-audit-wait'
                : this.#refusalReason(mutate),
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: channel.lease?.epoch,
          connectionId: browser.id,
        });
      }
      sendErr(this.#mutateErrorCode(mutate));
      if (mutate.reason === 'lease-expired') this.#release(channel, leaseExpiredLoss);
      else if (mutate.reason !== 'not-controller') this.#release(channel, 'released');
      return;
    }
    if (outbound.t === 'term.resize') channel.size = { cols: outbound.cols, rows: outbound.rows };
    // MAJOR-4: §4.3.5 reserves `applied` for a matching workstation
    // acknowledgement. The trunk wire has no resize/stop ack, so a completed
    // socket write is `uncertain`, never `applied` — the trail must not
    // certify a termination the workstation refused or never received.
    // Promoting this to `applied` needs a workstation ack the lane must add.
    this.#sendTrunk(mapping.link, outbound);
    if (opId && this.#auditGate) {
      this.#auditGate.recordOutcome(outcomeEvent, {
        opId,
        outcome: 'uncertain',
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: channel.lease?.epoch,
        connectionId: browser.id,
      });
    }
  }

  #ack(channel: Channel, record: InputAck): void {
    const lease = channel.lease;
    const sync = channel.sync;
    if (sync) {
      if (!ordinal(record.inSeq, sync.replayedThrough + 1)) return this.#dropLink(channel.mapping!.link, 'protocol-error');
      sync.replayedThrough = record.inSeq;
    } else if (!lease || record.inSeq !== lease.outcomeThrough + 1 || record.inSeq > lease.sentThrough) {
      return;
    }
    const opId = lease?.opIds.get(record.inSeq);
    if (opId) {
      lease?.opIds.delete(record.inSeq);
      this.#auditGate?.recordOutcome('term-in-outcome', {
        opId,
        outcome: record.result,
        ...(record.reason ? { reason: record.reason } : {}),
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        epoch: lease?.epoch,
        inSeq: record.inSeq,
        connectionId: channel.browser.id,
      });
    }
    if (record.result === 'uncertain') this.#audit.record('uncertain', 1, opId ? { opId } : undefined);
    if (this.#sendChannel(channel, { ...record, ch: channel.ch }) && lease && (!sync || sync.epoch === lease.epoch)) {
      lease.outcomeThrough = Math.max(lease.outcomeThrough, record.inSeq);
    }
  }

  #sync(channel: Channel, epoch: number, lastAckedInSeq: number, lost = false): void {
    const mapping = channel.mapping!;
    const record: InputSync = {
      t: 'term.in.sync', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch, lastAckedInSeq,
    };
    channel.sync = { epoch, lastAckedInSeq, replayedThrough: lastAckedInSeq, ...(lost ? { lost } : {}) };
    this.#sendTrunk(mapping.link, record);
  }

  #synced(channel: Channel, record: Extract<TrunkRecord, { t: 'term.in.synced' }>): void {
    const sync = channel.sync;
    if (!sync || record.epoch !== sync.epoch || record.syncedThroughInSeq !== sync.replayedThrough) {
      return this.#dropLink(channel.mapping!.link, 'protocol-error');
    }
    channel.sync = undefined;
    if (sync.lost) {
      // The workstation bound the lease to this channel, which the site does not give it: it goes back.
      const mapping = channel.mapping!;
      this.#sendTrunk(mapping.link, {
        t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch: sync.epoch,
      });
      return this.#notifyLoss(channel, sync.epoch, { syncEnded: true });
    }
    const lease = channel.lease;
    if (lease?.epoch === sync.epoch) {
      if (record.evicted) {
        this.#forgetLease(channel, 'lost-link', true);
        this.#closeParked(channel);
      } else {
        if (record.syncedThroughInSeq < lease.outcomeThrough) return this.#dropLink(channel.mapping!.link, 'protocol-error');
        this.#ackThrough(lease, sync.lastAckedInSeq);
        for (const [seq, bytes] of lease.pending) {
          if (seq > record.syncedThroughInSeq) {
            lease.pending.delete(seq);
            lease.pendingBytes -= bytes;
          }
        }
        lease.outcomeThrough = record.syncedThroughInSeq;
        lease.sentThrough = record.syncedThroughInSeq;
        if (channel.browserReady && channel.browser.socket) lease.graceAt = undefined;
      }
    }
    this.#sendChannel(channel, { ...record, ch: channel.ch });
  }

  #ackThrough(lease: Lease, through: number): void {
    lease.ackThrough = through;
    for (const [seq, bytes] of lease.pending) {
      if (seq > through) break;
      lease.pending.delete(seq);
      lease.pendingBytes -= bytes;
    }
  }

  #lossKey(channel: Channel, epoch: number): string {
    return JSON.stringify([channel.node.key, channel.sid, channel.identity?.generation, channel.identity?.incarnation, epoch]);
  }

  #notifyLoss(channel: Channel, epoch: number, loss?: LossOrLeaseExpired | { syncEnded: true }): void {
    const state = typeof loss === 'string' ? loss : this.#losses.get(this.#lossKey(channel, epoch)) ?? 'released';
    this.#sendChannel(channel, {
      t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state, epoch,
      ...(typeof loss === 'object' ? loss : {}),
      // `lease-expired` is wire-only (see protocol.ts): `src/ui` keys its copy map
      // by `Loss` and the UI lane adds its own string; the wire value is exact.
    } as ControlState);
  }

  #refuseControl(
    channel: Channel,
    state: 'refused-held' | 'refused-step-up-required',
    reason?: ControlRefusalReason,
  ): void {
    this.#audit.record('control-refused', 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      reason: reason ?? state,
      connectionId: channel.browser.id,
    });
    const frame: BrowserMessage = state === 'refused-step-up-required'
      ? {
          t: 'term.ctl.state',
          ch: channel.ch,
          sid: channel.sid,
          ...channel.identity!,
          state,
          ...(reason !== undefined ? { reason } : {}),
          // No acquire challenge or start ticket is ever attached: routine
          // control needs no ceremony, and recovery uses `ctl.recover.state`.
        }
      : { t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state };
    this.#sendChannel(channel, frame);
  }

  #forgetLease(channel: Channel, state: LossOrLeaseExpired, notify: boolean): Lease | undefined {
    const lease = channel.lease;
    if (!lease) return;
    channel.lease = undefined;
    channel.mapping?.chat?.watch?.cancelUpload?.();
    // One dedicated timer per lease, independent of the 1 s sweep (§4.3.2).
    lease.cancelExpiry?.();
    lease.cancelExpiry = undefined;
    this.#rememberLoss(channel, lease.epoch, state);
    if (notify) this.#notifyLoss(channel, lease.epoch, state);
    return lease;
  }

  /**
   * §4.3.2 broker enforcement: a dedicated timer per lease releases it at the
   * deadline and emits `term.ctl.state { state: 'lease-expired' }`,
   * independently of the 1 s sweep.
   */
  #armLeaseExpiry(channel: Channel): void {
    const lease = channel.lease;
    if (!lease) return;
    lease.cancelExpiry?.();
    const delay = Math.max(0, lease.leaseExpiresAtMs - this.#clock.now());
    lease.cancelExpiry = this.#clock.schedule(delay, () => {
      if (channel.lease !== lease || !this.#accepting) return;
      this.#release(channel, leaseExpiredLoss);
      this.#schedule();
    });
  }

  #rememberLoss(channel: Channel, epoch: number, state: LossOrLeaseExpired): void {
    this.#losses.set(this.#lossKey(channel, epoch), state);
    if (this.#losses.size > 4096) this.#losses.delete(this.#losses.keys().next().value!);
    this.#audit.record(state, 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      epoch,
      connectionId: channel.browser.id,
    });
  }

  #release(channel: Channel, state: LossOrLeaseExpired, refusedSync?: Sync): void {
    const lease = this.#forgetLease(channel, state, this.#accepting && !refusedSync);
    // The refusal ends sync even if this channel already lost its lease. Send one final loss in either case.
    if (refusedSync && this.#accepting) this.#notifyLoss(channel, refusedSync.epoch, { syncEnded: true });
    const mapping = channel.parked ?? channel.mapping;
    if (lease && mapping?.opened) this.#sendTrunk(mapping.link, {
      t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch: lease.epoch,
    });
    this.#closeParked(channel);
  }

  /**
   * M4: the workstation retires a channel of this terminal, and can be retiring all of them in
   * the same turn: the lease and the channel left behind end here, with no frame now.
   */
  #retire(channel: Channel): void {
    this.#forgetLease(channel, 'released', true);
    this.#closeParked(channel, true);
  }

  #closeParked(channel: Channel, later = false): void {
    const parked = channel.parked;
    if (!parked) return;
    channel.parked = undefined;
    parked.link.channels.delete(parked.ch);
    if (later) return this.#closeLater(parked.link, parked.ch, channel.sid, parked.opened);
    this.#sendTrunk(parked.link, { t: 'term.close', ch: parked.ch, sid: channel.sid });
    this.#bind(parked.link, parked.ch, { sid: channel.sid, opened: parked.opened });
  }

  /**
   * When the workstation ends a channel, it says so in several records of one turn: the loss of the
   * lease, an error, its own close. A close that answers the first of them reaches a channel that
   * is already gone there, and that cuts the link for every session. So this close waits, and is
   * not sent at all when the workstation closes the channel meanwhile.
   */
  #closeLater(link: Link, ch: number, sid: string, opened = true): void {
    this.#bind(link, ch, { sid, at: this.#clock.now() + closeAfterMs, opened });
  }

  /** M5: the site keeps the session of each channel it retires, for the records that still name it. */
  #bind(link: Link, ch: number, bound: { sid: string; at?: number; opened: boolean }): void {
    link.retired.delete(ch);
    link.retired.set(ch, bound);
    if (link.retired.size <= maxRetired) return;
    // m1 (r3): the oldest channel that waits for nothing goes. When every one waits for its close,
    // the oldest close goes now: what waits stays bounded, and no channel stays open there.
    const done = [...link.retired].find(([, entry]) => entry.at === undefined);
    const [old, entry] = done ?? link.retired.entries().next().value!;
    link.retired.delete(old);
    link.revisions.delete(old);
    if (!done) this.#sendTrunk(link, { t: 'term.close', ch: old, sid: entry.sid });
  }

  #unmap(channel: Channel, close: boolean, later = false): void {
    const mapping = channel.mapping;
    channel.mapping = undefined;
    channel.sync = undefined;
    // The acquire asked on this channel can be answered no more: its request ends without control.
    const asked = mapping?.asking;
    if (asked !== undefined && channel.attempt === asked) this.#answered(channel, asked, 'refused-held', 'channel-closed', false);
    channel.attempt = undefined;
    if (!mapping) return;
    mapping.chat?.watch?.close(mapping.link.node.link === mapping.link ? 'closed' : 'parked');
    mapping.link.channels.delete(mapping.ch);
    if (close && later) return this.#closeLater(mapping.link, mapping.ch, channel.sid, mapping.opened);
    if (close) this.#sendTrunk(mapping.link, { t: 'term.close', ch: mapping.ch, sid: channel.sid });
    this.#bind(mapping.link, mapping.ch, { sid: channel.sid, opened: mapping.opened });
  }

  #remove(channel: Channel): void {
    this.#authorizer.clearChannel(`${channel.browser.id}:${channel.ch}`);
    channel.browser.channels.delete(channel.ch);
    channel.node.channels.delete(channel);
    this.#release(channel, 'released');
    this.#unmap(channel, true);
    if (!channel.browser.socket && !channel.browser.channels.size) this.#browsers.delete(channel.browser.id);
    this.#pruneNode(channel.node);
  }

  #sendBrowser(browser: Browser, frame: BrowserMessage): boolean {
    const socket = browser.socket;
    if (!socket) return false;
    const s = browser.sent + 1;
    if (socket.write({ ...frame, v: 1, s })) {
      browser.sent = s;
      return true;
    }
    this.#dropBrowser(browser, 'disconnected');
    return false;
  }

  #sendChannel(channel: Channel, frame: BrowserMessage): boolean {
    return channel.browserReady && this.#sendBrowser(channel.browser, frame);
  }

  #sendTrunk(link: Link, frame: TrunkFrame): boolean {
    if (link.node.link !== link) return false;
    if (link.socket.write(frame)) return true;
    this.#dropLink(link, 'disconnected');
    return false;
  }

  #dropBrowser(browser: Browser, reason: 'disconnected' | 'protocol-error'): void {
    const socket = browser.socket;
    browser.socket = undefined;
    for (const { link } of this.#nodes.values()) if (link?.phoneCall?.browser === browser) link.phoneCall.cancel?.();
    browser.controlGrant = undefined;
    this.#tickets.revokeConnection(browser.id);
    browser.catalogue = new BrowserCatalogue();
    socket?.close(reason);
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected', 1, { connectionId: browser.id });
    for (const channel of browser.channels.values()) {
      channel.browserReady = false;
      if (channel.lease) channel.mapping?.chat?.watch?.close('parked');
      if (channel.lease) this.#suspend(channel.lease);
      else this.#remove(channel);
    }
    this.#pruneBrowser(browser);
    for (const node of this.#nodes.values()) this.#watch(node);
  }

  #endBrowser(browser: Browser, reason?: 'killed' | 'timebox-expired' | 'session-expired'): void {
    // A local kill precedes persistence. Expiry bypasses the observation
    // predicate entirely. Report the cause before detaching the socket.
    if (reason) for (const channel of browser.channels.values()) {
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid, reason });
    }
    const socket = browser.socket;
    browser.socket = undefined;
    for (const { link } of this.#nodes.values()) if (link?.phoneCall?.browser === browser) link.phoneCall.cancel?.();
    browser.controlGrant = undefined;
    this.#tickets.revokeConnection(browser.id);
    for (const channel of [...browser.channels.values()]) this.#remove(channel);
    this.#browsers.delete(browser.id);
    socket?.close('session-ended');
    for (const node of this.#nodes.values()) this.#watch(node);
  }

  #dropLink(link: Link, reason: 'disconnected' | 'protocol-error'): void {
    link.node.link = undefined;
    link.phoneCall?.cancel?.();
    link.catalogue.disconnect();
    for (const channel of link.channels.values()) {
      if (channel.lease) this.#suspend(channel.lease);
      if (channel.parked?.link === link) channel.parked = undefined;
      if (channel.mapping?.link === link) {
        if (channel.pendingOpen && !channel.waitingForObserve) channel.waitingForObserve = 'catalogue';
        const asked = channel.mapping.asking;
        if (asked !== undefined && channel.attempt === asked) this.#answered(channel, asked, 'refused-held', 'link-lost');
        if (channel.sync && !channel.lease) {
          channel.resume = { epoch: channel.sync.epoch, lastAckedInSeq: channel.sync.lastAckedInSeq };
        }
        this.#unmap(channel, false);
      }
    }
    link.channels.clear();
    link.socket.close(reason);
    this.#audit.record(reason === 'protocol-error' ? reason : 'link-disconnected', 1, {
      nodeId: link.node.attachment.nodeId,
    });
    if (link.node.revision) this.#broadcastCatalogue(link.node);
    this.#pruneNode(link.node);
  }

  #pruneBrowser(browser: Browser): void {
    for (const channel of [...browser.channels.values()]) {
      if (channel.browserReady || channel.lease) continue;
      this.#remove(channel);
    }
    if (!browser.socket && !browser.channels.size) this.#browsers.delete(browser.id);
  }

  #pruneNode(node: Node): void {
    if (node.link || node.channels.size) return;
    if ([...this.#browsers.values()].some((browser) => browser.socket && sameScope(browser.session, node.attachment))) return;
    this.#readModel.removeAttachment(node.attachment);
    this.#nodes.delete(node.key);
  }

  #suspend(lease: Lease): void {
    lease.graceAt ??= this.#clock.now() + graceMs;
  }

  #expire(): void {
    if (!this.#accepting) return;
    const now = this.#clock.now();
    for (const [id, expiresAt] of this.#loggedOutSessions) {
      if (expiresAt <= now) this.#loggedOutSessions.delete(id);
    }
    // S2 / Review #6: active hard timebox expiry closes browsers and releases all leases in <= 1 s.
    // Trunk links are not dropped here: the trunk adapter owns that single
    // close path (the `hard-expired` notice, then 1008). Dropping the link
    // from this timer — or from the 1 s sweep below — raced it and closed
    // the socket with 1000 and no notice.
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) {
      for (const browser of [...this.#browsers.values()]) this.#endBrowser(browser, 'timebox-expired');
      return;
    }
    for (const node of this.#nodes.values()) {
      const { link, workspaceGrace } = node;
      if (workspaceGrace?.size) {
        const expired = new Set<string>();
        for (const [sid, until] of workspaceGrace) {
          if (now < until) continue;
          workspaceGrace.set(sid, Infinity);
          expired.add(sid);
        }
        if (expired.size) {
          // Silence ends control, never the subscription. Keep the checked
          // identity for the next list's diff and the cursor for replay.
          this.#left([...expired]);
          for (const channel of node.channels) {
            if (!expired.has(channel.sid)) continue;
            this.#release(channel, 'released');
            channel.mapping?.chat?.watch?.close('closed');
            this.#retryChannel(channel, 'not-available');
          }
          node.revision = ++this.#catalogueRevision;
          for (const browser of this.#browsers.values()) {
            if (sameScope(browser.session, node.attachment)) this.#publish(browser);
          }
        }
      }
      for (const [ch, bound] of link?.retired ?? []) {
        if (bound.at === undefined || bound.at > now) continue;
        bound.at = undefined;
        this.#sendTrunk(link!, { t: 'term.close', ch, sid: bound.sid });
      }
    }
    for (const browser of [...this.#browsers.values()]) {
      if (browser.session.expiresAt <= now) {
        this.#endBrowser(browser, 'session-expired');
        continue;
      }
      const grantExpired = browser.controlGrant !== undefined && browser.controlGrant.expiresAtMs <= now;
      if (grantExpired) {
        browser.controlGrant = undefined;
        this.#publishConnState(browser);
      }
      for (const channel of [...browser.channels.values()]) {
        // RESULTS #14: no answer in time ends this request only. The link and every other session
        // on it go on; the answer, when it comes, finds no request (`#granted`).
        const attempt = channel.attempt;
        if (attempt?.asked && attempt.asked.until <= now) this.#answered(channel, attempt, 'refused-held', 'no-answer');
        const lease = channel.lease;
        if (!lease) continue;
        if (grantExpired || (channel.mapping && !channel.mapping.link.mayOperate())) {
          this.#release(channel, 'released');
        } else if (now >= lease.leaseExpiresAtMs) {
          // §4.3.2 second line behind the per-lease timer.
          this.#release(channel, leaseExpiredLoss);
        } else if (lease.graceAt !== undefined && lease.graceAt <= now) {
          this.#release(channel, 'lost-link');
        } else if (lease.idleAt <= now) {
          this.#release(channel, 'idle-released');
        }
      }
      this.#pruneBrowser(browser);
    }
  }

  #schedule(): void {
    this.#cancelTimer?.();
    if (!this.#accepting) return;
    // The hard-expiry wake-up exists to end browsers; the trunk adapter's
    // own timer closes trunk links. Scheduling it for nodes alone would
    // only re-enter `#expire` at an already-past deadline.
    let next = this.#v1ExpiresAtMs !== undefined && this.#browsers.size > 0
      ? this.#v1ExpiresAtMs
      : Infinity;
    for (const expiresAt of this.#loggedOutSessions.values()) next = Math.min(next, expiresAt);
    for (const { link, workspaceGrace } of this.#nodes.values()) {
      for (const until of workspaceGrace?.values() ?? []) next = Math.min(next, until);
      for (const { at } of link?.retired.values() ?? []) next = Math.min(next, at ?? Infinity);
    }
    for (const browser of this.#browsers.values()) {
      next = Math.min(next, browser.session.expiresAt, browser.controlGrant?.expiresAtMs ?? Infinity);
      for (const channel of browser.channels.values()) {
        next = Math.min(
          next,
          channel.attempt?.asked?.until ?? Infinity,
          channel.lease?.idleAt ?? Infinity,
          channel.lease?.graceAt ?? Infinity,
          channel.lease?.leaseExpiresAtMs ?? Infinity,
        );
      }
    }
    if (Number.isFinite(next)) this.#cancelTimer = this.#clock.schedule(Math.max(0, next - this.#clock.now()), () => {
      this.#expire();
      this.#schedule();
    });
  }

  #watch(node: Node): void {
    const link = node.link;
    if (!link) return this.#pruneNode(node);
    const watching = [...this.#browsers.values()].some((browser) => browser.socket && sameScope(browser.session, node.attachment));
    if (watching === link.watching) return;
    link.watching = watching;
    this.#resetSummaries(link);
    if (this.#sendTrunk(link, { t: watching ? 'watch.start' : 'watch.stop', ch: 1 }) && watching) {
      this.#grantCatalogue(link);
    }
  }

  #refuseSummary(node: Node, sid: string, stale?: string): boolean {
    const revision = this.#readModel.read(node.attachment)?.rows.find(row => row.sid === sid)?.shareRevision;
    if (stale && stale !== revision) return false;
    if (typeof revision === 'string') (node.refusedSummaries ??= new Map()).set(sid, revision);
    return node.link?.summaries?.forget(sid) ?? false;
  }

  #resetSummaries(link: Link): void {
    const watch = new SummaryWatch(this.#clock, () => {
      if (link.summaries === watch) this.#publishSummaries(link);
    });
    link.summaries = link.watching ? watch : undefined;
  }

  /** Display changes never enter the share, channel or grant update paths. */
  #publishSummaries(link: Link): void {
    const { node } = link;
    if (node.link !== link || !link.catalogueChecked || !link.watching || link.quiet) return;
    node.revision = ++this.#catalogueRevision;
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  /**
   * Amendment 5 (row 12): the workstation failed the whole catalogue producer on
   * `ch: 1`. The trunk stays up — a bounded display failure is not a transport
   * fault — but the installed slice stops being authoritative: identity capture
   * reads it, so keeping it would fail open. Clear it, audit it, and republish so
   * every scoped browser sees the node as unavailable until a fresh snapshot
   * installs; `#freshObserveIdentity` then refuses opens `not-available`.
   */
  #invalidateCatalogue(link: Link, record: Err): void {
    const node = link.node;
    this.#readModel.invalidate(node.attachment);
    link.snapshotWithdrawals = undefined;
    node.verifiedSlice = undefined;
    node.verifySeq = (node.verifySeq ?? 0) + 1;
    link.catalogueReady = false;
    link.catalogueChecked = false;
    this.#resetSummaries(link);
    for (const channel of node.channels) channel.mapping?.chat?.watch?.close('closed');
    this.#audit.record('catalogue-invalidated', 1, {
      nodeId: node.attachment.nodeId,
      reason: record.code,
    });
    node.revision = ++this.#catalogueRevision;
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  /**
   * Rows 12–13: a terminal error retires the workstation mapping. A retryable
   * failure keeps the subscription. The code is mapped onto the browser's
   * closed vocabulary — an unknown code never reaches the page verbatim.
   */
  #trunkError(link: Link, channel: Channel, record: Err): void {
    this.#audit.record('terminal-error', 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      reason: record.code,
      connectionId: channel.browser.id,
    });
    // Exclusion ends the subscription with the same cause on every page, including this one.
    const reason = withdrawalReason(record);
    if (reason) return this.#withdraw(link.node, [channel.sid], reason);
    if (terminalRestriction(record.code)) {
      this.#retire(channel);
      return this.#endObservation(channel, record.code);
    }
    const retry = temporaryRefusal(record.code) ||
      (record.code !== 'recovery-required' && retryableTerminalError(record));
    // The peer may already have freed this mapping. Retry after reconfirmation,
    // never in the peer's error handler or with the old lease.
    if (retry) {
      this.#retire(channel);
      return this.#retryChannel(channel, browserErrorCode(record.code));
    }
    this.#sendChannel(channel, {
      t: 'err',
      ch: channel.ch,
      code: browserErrorCode(record.code),
      retryable: false,
    });
    // M4: the workstation can be retiring every channel of this terminal in this turn.
    this.#retire(channel);
    this.#remove(channel);
  }

  #fromCatalogue(link: Link, record: CatalogueRecord, bytes?: number): void {
    if (bytes === undefined || !ordinal(bytes, 1) || !link.credit.canSend(bytes)) return this.#dropLink(link, 'protocol-error');
    const result = link.catalogue.receive(record, bytes);
    if (result.kind === 'protocol-error') return this.#dropLink(link, 'protocol-error');
    link.credit.sent(bytes);
    if (record.t === 'cat.snapshot.part') link.snapshotWithdrawals ??= new Set();
    // B1 (r2), M1: a list that names a withdrawn session shares it again. One that removes or
    // omits it confirms the withdrawal, which is not made a second time.
    const marked = link.node.withdrawn;
    if (result.kind === 'published' && marked) {
      const named = new Set((record.t === 'cat.delta' ? record.upserts : this.#readModel.read(link.node.attachment)?.rows ?? [])
        .map(({ sid }) => sid));
      // Naming permits verification. Only publication of a checked row clears the
      // list mark, so the previous verified row cannot reopen during the check.
      const pending = new Map(marked);
      for (const sid of named) {
        if (marked.get(sid) === 'channel' && !link.snapshotWithdrawals?.has(sid)) pending.set(sid, 'list');
      }
      link.node.withdrawn = pending;
    }
    // Even after watch.stop, an already credited removal is authoritative. Apply it
    // before a failed credit write can take the link offline and skip the diff.
    if (result.kind === 'published') {
      link.snapshotWithdrawals = undefined;
      if (result.omissionChanged !== undefined) this.#audit.record('catalogue-omitted', result.omissionChanged);
      link.catalogueReady = true;
      this.#broadcastCatalogue(link.node);
    }
    if (link.watching) this.#grantCatalogue(link);
  }

  #broadcastCatalogue(node: Node): void {
    const link = node.link;
    const raw = link?.catalogueReady ? this.#readModel.read(node.attachment) : undefined;
    if (raw) {
      link?.summaries?.checking(raw.rows);
      // Refusals follow the node across redials, bounded by the current list.
      if (node.refusedSummaries?.size) {
        const listed = new Map(raw.rows.map(row => [row.sid, row.shareRevision]));
        for (const [sid, revision] of node.refusedSummaries) {
          if (listed.get(sid) === revision) link?.summaries?.forget(sid);
          else node.refusedSummaries.delete(sid);
        }
      }
    }
    if (this.#verifyWorkspace && link?.catalogueReady) {
      if (!raw) return;
      const seq = (node.verifySeq ?? 0) + 1;
      node.verifySeq = seq;
      this.#withholdWithdrawn(node, raw);
      void this.#verifySlice(node, link, raw, seq);
      return;
    }
    if (raw) link?.summaries?.checked(raw.rows);
    this.#commitCatalogue(node, raw, link);
  }

  /**
   * B2: the check of a new list takes time, and the last checked one must not speak for a session
   * the workstation withdrew meanwhile. A row that is gone leaves the checked list at once. One
   * that can no longer be operated, or that names another instance, share or workspace, stays as
   * it was checked, but no longer operable. A new row waits for the check. Nothing is published
   * when nothing of this kind changed.
   */
  #withholdWithdrawn(node: Node, raw: CatalogueSlice): void {
    const checked = node.verifiedSlice;
    const now = new Map(raw.rows.map((row) => [row.sid, row]));
    if (!checked) {
      // A channel-1 failure clears the cache but retains the last shown SIDs.
      this.#omitVerified(node, new Set([...node.lastSids ?? []].filter(sid => !now.has(sid))));
      return;
    }
    let changed = false;
    const rows: CatalogueRow[] = [];
    for (const row of checked.rows) {
      const next = now.get(row.sid);
      if (!next || node.withdrawn?.get(row.sid) === 'list') {
        changed = true;
        continue;
      }
      // A personal row is checked under the id of the personal workspace, with no workspace name.
      const sameWorkspace = next.workspaceId === undefined ? row.workspaceName === undefined : next.workspaceId === row.workspaceId;
      const same = sameWorkspace && String(next.generation ?? '') === String(row.generation ?? '') &&
        next.incarnation === row.incarnation && next.shareRevision === row.shareRevision;
      const operable = row.operable && next.operable && same;
      if (operable === row.operable && (row.excluded || !next.excluded)) {
        rows.push(row);
        continue;
      }
      changed = true;
      rows.push(Object.freeze({ ...row, operable, ...(next.excluded ? { excluded: next.excluded } : {}) }));
    }
    if (!changed) return;
    const slice = Object.freeze({ rows: Object.freeze(rows), truncatedRows: checked.truncatedRows });
    node.verifiedSlice = slice;
    this.#commitCatalogue(node, slice);
  }

  /** A late success cannot authorize a row. A refusal can still end its grace. */
  #answerInTime<T>(ask: () => Promise<T>, lateRefusal: () => void): Promise<T | undefined> {
    return new Promise((resolve) => {
      let expired = false;
      const cancel = this.#clock.schedule(workspaceDeadlineMs, () => { expired = true; resolve(undefined); });
      void Promise.resolve().then(ask).catch(() => undefined).then((answer) => {
        cancel();
        if (expired && answer === null) lateRefusal();
        else resolve(answer);
      });
    });
  }

  #omitVerified(node: Node, sids: ReadonlySet<string>): void {
    const checked = node.verifiedSlice;
    if (!checked) {
      const gone = [...sids].filter(sid => node.lastSids?.delete(sid));
      if (gone.length) this.#withdraw(node, gone, null);
      return;
    }
    const rows = checked.rows.filter(row => !sids.has(row.sid));
    const removed = checked.rows.length - rows.length;
    if (!removed) return;
    node.verifiedSlice = Object.freeze({ rows: Object.freeze(rows), truncatedRows: checked.truncatedRows + removed });
    this.#commitCatalogue(node, node.verifiedSlice);
  }

  async #verifySlice(node: Node, link: Link, raw: CatalogueSlice, seq: number): Promise<void> {
    const verify = this.#verifyWorkspace!;
    const watch = link.summaries;
    const { userId, tenantId } = node.attachment;
    const groups = new Map<string | undefined, CatalogueRow[]>();
    for (const row of raw.rows) {
      const group = groups.get(row.workspaceId) ?? [];
      group.push(row);
      groups.set(row.workspaceId, group);
    }
    const checked = new Map<string, CatalogueRow>();
    const prior = new Map(node.verifiedSlice?.rows.map(row => [row.sid, row]));
    const current = () => node.link === link && link.catalogueReady && node.verifySeq === seq;
    // A dropped link retains the checked rows for redial. Their deadlines and
    // refusals still apply, but only this link's current list can add rights.
    const retained = () => this.#accepting && this.#nodes.get(node.key) === node && link.catalogueReady;
    const applies = (row: CatalogueRow) =>
      prior.get(row.sid) === row && (this.#verifiedThrough.get(row) ?? 0) <= seq;
    const check = async (workspaceId: string | undefined, group: CatalogueRow[]) => {
      const refuse = () => {
        if (!retained()) return;
        const refused = new Set(group.map(row => row.sid));
        // A newer check supersedes this refusal only once it verifies the row.
        if (node.verifySeq !== seq) {
          if (!node.verifiedSlice) return;
          for (const row of node.verifiedSlice.rows) if (!applies(row)) refused.delete(row.sid);
        }
        this.#omitVerified(node, refused);
      };
      // Only an absent id is personal. A malformed or unknown id is refused.
      const answer = workspaceId === undefined
        ? await this.#answerInTime(async () => this.#personalWorkspace?.(node.attachment) ?? null, refuse)
        : workspaceId ? await this.#answerInTime(() => verify({ userId, tenantId, workspaceId }), refuse) : null;
      if (!retained()) return;
      if (answer === undefined) {
        // Only the last checked rows can survive. #withholdWithdrawn already removed
        // departures and disabled changed shares. Never copy new fields from the wire.
        const grace = node.workspaceGrace ??= new Map();
        for (const { sid } of group) {
          const old = node.verifiedSlice?.rows.find(row => row.sid === sid);
          if (old && applies(old) && !node.withdrawn?.has(sid) && !grace.has(sid)) {
            grace.set(sid, this.#clock.now() + workspaceGraceMs);
          }
        }
        this.#schedule();
        return;
      }
      if (!answer || (typeof answer !== 'string' && answer.workspaceId !== workspaceId)) return refuse();
      if (!current()) return;
      for (const { sid } of group) {
        const old = prior.get(sid);
        if (old) this.#verifiedThrough.set(old, seq);
        node.workspaceGrace?.delete(sid);
      }
      const fields = typeof answer === 'string' ? { workspaceId: answer }
        : { workspaceId: answer.workspaceId, workspaceName: answer.name };
      for (const row of group) checked.set(row.sid, Object.freeze({ ...row, ...fields }));
    };

    // An unanswered check must not prevent rechecking other live rows on every
    // subsequent list. Rows without a verified predecessor can wait their turn.
    const rechecks = [];
    for (const [workspaceId, group] of groups) {
      if (!group.some(row => prior.has(row.sid))) continue;
      groups.delete(workspaceId);
      rechecks.push(check(workspaceId, group));
    }
    if (rechecks.length) await Promise.all(rechecks);
    for (const [workspaceId, group] of groups) {
      if (!current()) return;
      await check(workspaceId, group);
    }
    if (!current()) return;
    // A deadline can expire while a different workspace is still being checked.
    for (const row of node.verifiedSlice?.rows ?? []) {
      if (node.workspaceGrace?.has(row.sid)) checked.set(row.sid, row);
    }
    const verified = raw.rows.flatMap(row => checked.get(row.sid) ?? []);
    const refused = raw.rows.length - verified.length;
    if (refused > 0) this.#audit.record('catalogue-omitted', refused, { nodeId: node.attachment.nodeId, reason: 'workspace-refused' });
    const slice = Object.freeze({ rows: Object.freeze(verified), truncatedRows: raw.truncatedRows + refused });
    node.verifiedSlice = slice;
    // A late answer for an earlier watch cannot unlock this watch's summaries.
    if (watch === link.summaries) watch?.checked(slice.rows, node.workspaceGrace);
    this.#commitCatalogue(node, slice, link);
  }

  #commitCatalogue(node: Node, slice: CatalogueSlice | undefined, checkedLink?: Link): void {
    node.revision = ++this.#catalogueRevision;
    // §4.3.4 / SAT-19: a `cat.delta` removal (e.g. `h2a remote off <sid>`)
    // closes the browser subscriptions and revokes the lease at once. An
    // offline slice (link dropped) is not a removal: the row goes offline, it
    // is not revoked.
    if (slice) {
      const sids = new Set(slice.rows.map((row) => row.sid));
      const removed = [...node.lastSids ?? []].filter((sid) => !sids.has(sid));
      node.lastSids = sids;
      const marks = [...node.withdrawn ?? []];
      const kept = marks.filter(([sid, mark]) => mark === 'channel' || !sids.has(sid));
      if (kept.length < marks.length) node.withdrawn = kept.length ? new Map(kept) : undefined;
      if (removed.length) this.#withdraw(node, removed, null);
      // Intermediate removals during verification cannot authorize a replay.
      if (checkedLink && node.link === checkedLink) checkedLink.catalogueChecked = true;
      for (const channel of node.channels) {
        const chat = channel.mapping?.chat;
        if (chat?.watch && !this.#chatLive(channel, chat.view)) chat.watch.close('closed');
        if (!channel.waitingForObserve) continue;
        // An explicit loss of operability or identity takes effect even
        // before the asynchronous workspace checks finish.
        if (channel.identity) {
          const shared = evaluateOptIn(this.#optInOf(node.attachment), { sid: channel.sid, ...channel.identity });
          if (!shared.ok) {
            this.#endObservation(channel, shared.reason);
            continue;
          }
        }
        if (checkedLink) this.#openMapping(channel);
      }
    }
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  #grantCatalogue(link: Link): void {
    const credit = link.credit.grant(1, windowRecords, windowBytes);
    if (credit) this.#sendTrunk(link, credit);
  }

  /** Display only. A finished row can retain its summary under the same
   * checks, but remains ineligible for chat, terminal open and control. */
  #pageSummary(browser: Browser, link: Link, row: CatalogueRow, previous?: PaneSummary): PaneSummary | undefined {
    const { node } = link;
    const summary = link.summaries?.get(row);
    if (!summary || !this.#accepting || !browser.socket || node.link !== link || !link.watching || link.quiet ||
        !link.catalogueChecked || !sameScope(browser.session, node.attachment) || node.withdrawn?.has(row.sid) ||
        this.#isSuperseded?.() || !this.isAuditHealthy()) return;
    const generation = normalizeGeneration(row.generation);
    if (!generation || !row.incarnation) return;
    if (row.operable) {
      const identity = { generation, incarnation: row.incarnation, shareRevision: row.shareRevision };
      if (!this.#observeOpen(browser, node.attachment, row.sid, identity).ok) return;
    } else if (row.workStatus !== 'done' || !this.#base(browser).ok ||
        !this.#visibleSlice(node.attachment)?.rows.includes(row)) return;
    // No new recipient or reading during workspace grace.
    const until = node.workspaceGrace?.get(row.sid);
    if (until !== undefined) return until !== Infinity && this.#clock.now() < until ? previous : undefined;
    return summary;
  }

  #publish(browser: Browser): void {
    if (!browser.socket) return;
    // MAJOR-1 (§4.3.9 restricted mode): a fenced broker serves `conn.state`
    // and the `ctl.recover` exchange only — no catalogue.
    if (!this.isAuditHealthy() || !this.#base(browser).ok) return;
    const entries = [];
    const offlineNodes = new Set<string>();
    for (const node of this.#nodes.values()) {
      if (!node.revision || !sameScope(browser.session, node.attachment)) continue;
      // A dropped link is marked offline until the first list of the next one; a link up
      // with a failed catalogue clears the rows without proposing a reconnect `up`.
      let slice = node.link?.quiet ? offlineCatalogue
        : node.link?.catalogueReady ? this.#visibleSlice(node.attachment)
        : node.link?.catalogueReady === false ? emptyCatalogue
        : offlineCatalogue;
      if (slice && node.workspaceGrace?.size) {
        // The page treats omission as a withdrawal. Only its existing
        // subscription may retain the old checked row while it waits.
        const rows = slice.rows.filter(row => node.workspaceGrace?.get(row.sid) !== Infinity ||
          [...browser.channels.values()].some(c => c.node === node && c.sid === row.sid && c.browserReady && !c.pendingOpen));
        slice = { ...slice, rows, truncatedRows: slice.truncatedRows + slice.rows.length - rows.length };
      }
      if (slice) {
        const link = node.link;
        const summary = link?.summaries && !slice.offline
          ? (row: CatalogueRow, previous?: PaneSummary) => this.#pageSummary(browser, link, row, previous)
          : undefined;
        entries.push({ nodeId: node.attachment.nodeId, revision: node.revision, slice, summary });
        if (slice.offline) offlineNodes.add(node.attachment.nodeId);
      }
    }
    // Browser-bound only: the marker never enters a trunk (h2a) record.
    const write = (record: CatalogueRecord) => {
      if (record.t !== 'cat.snapshot.end' || !offlineNodes.has(record.nodeId)) {
        return this.#sendBrowser(browser, record);
      }
      const marked = { ...record, offline: true };
      if (!this.#sendBrowser(browser, marked)) return false;
      // The catalogue counts the unmarked record; the page acknowledges the wire bytes.
      browser.catalogue.credit.bytes +=
        Buffer.byteLength(JSON.stringify(marked)) - Buffer.byteLength(JSON.stringify(record));
      return true;
    };
    const nextSequence = () => browser.sent + 1;
    if (!browser.catalogue.publish(entries, write, nextSequence) && browser.socket) {
      this.#dropBrowser(browser, 'protocol-error');
    }
  }
}
