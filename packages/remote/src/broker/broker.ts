import { randomBytes } from 'node:crypto';
import { isSxRecord } from '#cluster-mesh/trunk';
import { isRemoteDecision } from '../chat/decisions.ts';
import type { ChatCommand } from './protocol.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import {
  acquireIntent,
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
  StepUpConsumeResult,
  StepUpGatePort,
} from '../ports/remote.ts';
import type { ControlStateStore } from '../server/control-state-store.ts';
import { ChatWatch } from './chat-watch.ts';
import type { ChatSink, ChatCheckpoint } from './chat-watch.ts';
import { BrowserCatalogue } from './catalogue.ts';
import { Notices } from './notices.ts';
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
  Loss, LossOrLeaseExpired, OlderRecord, OlderRequest, Open, Opened, Output,
  RecoverRequest, RecoveryOpWire, Resize, Resized, Resume, Stop, TrunkFrame, TrunkRecord,
} from './protocol.ts';
import { leaseExpiredLoss, stepUpPendingState } from './protocol.ts';

/** Why the broker is not serving the full catalogue (MONDAY.md §4.3.9 restricted mode). */
export type RestrictedReason = 'killed' | 'quarantined' | 'recovery-required' | 'superseded';

export interface VerifiedWorkspace {
  readonly workspaceId: string;
  readonly name: string;
}

export type WorkspaceVerifier = (input: {
  readonly userId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
}) => Promise<VerifiedWorkspace | null>;

/**
 * The personal workspace of the user a connection is enrolled for, or null. The
 * answer comes from the stored enrolment of that connection only: nothing the
 * workstation sends in a row can choose it.
 */
export type PersonalWorkspaceResolver = (attachment: CatalogueAttachment) => Promise<string | null>;

/** The whole of one workspace check, however many queries it takes. */
const workspaceDeadlineMs = 2_000;

export interface RemoteBrokerOptions {
  /** Authoritative Cluster Mesh identity check for row workspaceId membership and access (Q3). */
  readonly verifyWorkspace?: WorkspaceVerifier;
  /** Workspace of the rows that name none. Absent, those rows are refused. */
  readonly personalWorkspace?: PersonalWorkspaceResolver;
  /** One frame of older turns for the view of its mapping, live or not: the view that asked judges it. */
  readonly olderPage?: (view: ChatView, record: OlderRecord, bytes: number) => void;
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
  'resume-after-unclean': 'resume-after-unclean',
  unquarantine: 'unquarantine',
});

const graceMs = 30_000;
const idleMs = 15 * 60_000;
const drainMs = 5_000;
const maxBrowsers = 256;
const maxNodes = 128;
const maxBrowserChannels = 32;
// A viewer can hold two mappings during browser reconnect, each with one
// max-size record's worth of raw credit. RM-L2 can stage another 256 KiB.
const maxTrunkChannels = 24;
const maxSegmentBytes = 4 * 1024 * 1024;
const offlineCatalogue = { rows: [], truncatedRows: 0, offline: true };
/** As many as the summaries a link keeps (`broker/notices.ts`). */
const maxUnshared = 512;
/** The channels of a link that the site closed and still knows the share of, besides those open (review r3 B9). */
const maxBound = 64;

/**
 * The channels of a link, and the session and share revision that each one was opened with, kept a while after the
 * site closes it: a withdrawal that crosses a close still ends what was said of its share (review r3 B9).
 */
class LinkChannels extends Map<number, Channel> {
  readonly #bound = new Map<number, { readonly sid: string; readonly shareRevision?: string }>();

  override set(ch: number, channel: Channel): this {
    this.#bound.delete(ch);
    this.#bound.set(ch, { sid: channel.sid, shareRevision: channel.identity?.shareRevision });
    for (const old of this.#bound.keys()) {
      if (this.#bound.size <= maxBound) break;
      if (!this.has(old)) this.#bound.delete(old);
    }
    return super.set(ch, channel);
  }

  /** What the channel `ch` was opened for, open or closed since. */
  bound(ch: number): { readonly sid: string; readonly shareRevision?: string } | undefined {
    return this.#bound.get(ch);
  }
}

/**
 * Browser-bound only: the markers and the summaries never enter a trunk (h2a) record. They are added before the
 * record is measured and paid for, and a summary that may not be read any more is taken out of a waiting list.
 */
function shapeCatalogue(
  record: CatalogueRecord, offline: boolean, notices: Notices | undefined, readable: (row: CatalogueRow) => boolean,
): CatalogueRecord {
  if (record.t === 'cat.snapshot.part') {
    const told = (row: CatalogueRow) => 'summary' in row;
    if (!record.rows.some(told)) return record;
    // The very summary kept now for this share, on a row that may still be read: a forgotten one is not revived.
    const kept = (row: CatalogueRow) => notices?.said(row.sid, row.shareRevision) === (row as { summary?: unknown }).summary;
    return { ...record, rows: record.rows.map((row) => {
      if (!told(row) || (notices && kept(row) && readable(row))) return row;
      const { summary: _, ...rest } = row as CatalogueRow & { summary: unknown };
      return rest;
    }) };
  }
  const name = record.t === 'cat.snapshot.end' ? notices?.name : undefined;
  if (record.t !== 'cat.snapshot.end' || (!offline && !name)) return record;
  return { ...record, ...(offline ? { offline: true } : {}), ...(name ? { workstationName: name } : {}) };
}
const emptyCatalogue: CatalogueSlice = { rows: [], truncatedRows: 0 };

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

/**
 * r4 M2 acquire ceremony record: one active record per connection, with the
 * `issued → started → checking → consumed / cancelled` state machine of §2.4.
 * `checking` is a temporary exclusive reservation, NOT consumption.
 */
interface CeremonyRecord {
  readonly id: string;
  readonly targetId: string;
  readonly expiresAtMs: number;
  readonly startTicket: string;
  readonly ticketExpiresAtMs: number;
  readonly sid: string;
  readonly generation: Generation;
  readonly incarnation: string;
  /** r4 §2.4: for acquire, the exact current share revision at issuance. */
  readonly shareRevision?: string;
  /** Captured fences at issuance; validated again before any async success applies. */
  readonly brokerGeneration: number;
  readonly bootId: string;
  readonly authorizationFence: number;
  state: CeremonyState;
}

interface Browser {
  session: BrowserSession;
  id: string;
  socket?: BrokerSocket<BrowserFrame>;
  sent: number;
  channels: Map<number, Channel>;
  catalogue: BrowserCatalogue;
  /** S1: strictly connection-bound step-up grant, never shared across sockets. */
  controlGrant?: ConnectionControlGrant;
  /** r4 M2: at most one live ceremony record per connection. */
  ceremony?: CeremonyRecord;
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
  /** Monotonic sequence guarding async workspace verification against stale overwrites. */
  verifySeq?: number;
}

interface Link {
  node: Node;
  socket: BrokerSocket<TrunkFrame>;
  mayOperate: () => boolean;
  catalogue: CatalogueLink;
  credit: CreditLedger;
  channels: LinkChannels;
  nextCh: number;
  /** What the workstation said beside its list during this watch, since its last list failure. */
  notices?: Notices;
  /**
   * The rows, by session, of the last list of this link and watch whose workspaces were checked. None before it, nor
   * for a session that left the list since: nothing is said or read of it beyond its row (review r3 B8, M14, M15).
   */
  approved?: Map<string, CatalogueRow>;
  /** The sessions of the last list of this watch, to forget at once one that leaves it (review r3 M15). */
  listed?: ReadonlySet<string>;
  watching: boolean;
  /** Undefined until the first list of this link, false once the workstation withdrew its list. */
  catalogueReady?: boolean;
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
  readonly payload: Omit<Extract<ChatCommand, { t: 'sx.input' }>, 'ch' | 'sid'>
    | Omit<Extract<ChatCommand, { t: 'sx.permission' }>, 'ch' | 'sid'>;
  readonly byteCount: number;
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
  wire: Cursor;
  segment: number;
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

interface Sync {
  epoch: number;
  lastAckedInSeq: number;
  replayedThrough: number;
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
  credit: CreditLedger;
  browserReady: boolean;
  epochFloor: number;
  mapping?: Mapping;
  parked?: Mapping;
  lease?: Lease;
  acquireUntil?: number;
  acquireChecking?: boolean;
  /**
   * The grant the in-flight acquire will use. `source` is opaque here: the
   * grant was already validated before the await, and the post-audit recheck
   * reads this field synchronously instead of awaiting `stepUpGate` again.
   */
  acquireGrantSource?: unknown;
  pendingCtlOpId?: string;
  /**
   * MAJOR-2: the authorization fence captured when the acquire was forwarded.
   * A workstation `granted` that arrives after an invalidation installs no
   * lease: the fence no longer matches, and the epoch is released instead.
   */
  pendingCtlFence?: number;
  /** The deadline forwarded with the acquire: the lease installed on `granted` ends exactly there. */
  pendingLeaseExpiresAtMs?: number;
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
    case 'recovery-required': case 'excluded': case 'stale-incarnation':
    case 'broker-generation-unconfirmed': case 'protocol-error':
      return code;
    default: return 'not-available';
  }
}

function copyCursor(seq: number | null, bytes: number): Cursor {
  return { seq, bytes };
}

function mintConnectionId(): string {
  return 'conn_' + randomBytes(16).toString('base64url');
}

function mintChallengeId(): string {
  return randomBytes(16).toString('base64url');
}

export class RemoteBroker {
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
  readonly #isGenerationConfirmed?: () => boolean;
  readonly #barrierComplete?: () => boolean;
  readonly #authorityValid?: () => boolean;
  readonly #authorityExpiresAtMs?: () => number | null;
  readonly #clockQualified?: () => boolean;
  readonly #brokerIdentity?: () => { readonly brokerGeneration: number; readonly bootId: string } | undefined;
  readonly #pinnedKeyFingerprint?: string;
  readonly #onRecoveryChallenge?: (challenge: RecoveryChallenge) => void;
  readonly #revokeStepUp?: (siteSessionId: string) => void;
  readonly #verifyWorkspace?: WorkspaceVerifier;
  readonly #personalWorkspace?: PersonalWorkspaceResolver;
  readonly #olderPage?: RemoteBrokerOptions['olderPage'];
  /**
   * The shares that a workstation withdrew, by session: nothing is read again under these revisions (B6), each kept
   * while a list of its node still gives it (review r3 M16).
   */
  readonly #unshared = new WeakMap<Node, Map<string, Set<string | undefined>>>();
  /** The views whose conversation ended because their share may not be read any more: a right that ended, never a move. */
  readonly #lostShare = new WeakSet<ChatView>();
  readonly #tickets: ReturnType<typeof createStartTicketRegistry>;
  /** Recovery challenges minted over `/ws/v1`, redeemed by the HTTP routes (§2.4). */
  readonly #recoveryChallenges = new Map<string, RecoveryChallenge>();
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
    this.#isGenerationConfirmed = options?.isGenerationConfirmed;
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
    this.#olderPage = options?.olderPage;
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
            // invalidates every grant, pending ceremony, ticket and queued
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
    this.#schedule();
  }

  isAuditHealthy(): boolean {
    return this.#auditGate?.isHealthy() ?? true;
  }

  resetAuditHealthy(): void {
    this.#auditGate?.resetHealthy();
  }

  connectBrowser(session: BrowserSession, socket: BrokerSocket<BrowserFrame>, previousId?: string) {
    this.#expire();
    const now = this.#clock.now();
    if (!this.#accepting || !Number.isFinite(session.expiresAt) || session.expiresAt <= now) return undefined;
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
      // S1: a reconnected WebSocket fails closed to observe mode and must re-run step-up.
      browser.controlGrant = undefined;
      if (browser.ceremony) browser.ceremony.state = 'cancelled';
      browser.ceremony = undefined;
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
        this.#tickets.revokeConnection(browser.id);
        if (this.#accepting && browser.socket === socket) this.#dropBrowser(browser, 'disconnected');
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
    for (const stale of this.#nodes.values()) {
      if (stale.link || stale.key === key || stale.attachment.nodeId !== nodeId ||
          !sameScope(stale.attachment, attachment)) continue;
      for (const channel of stale.channels) {
        this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
        this.#remove(channel);
      }
      this.#readModel.removeAttachment(stale.attachment);
      this.#nodes.delete(stale.key);
    }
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
      credit: new CreditLedger(), channels: new LinkChannels(), nextCh: 2, watching: false,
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
    };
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
   * pending ceremony, start ticket, queued forward and lease captured under the
   * previous fence. Called on every global restrictive transition (kill,
   * quarantine, key revocation, broker-known opt-out), authority loss, trunk
   * loss, clock uncertainty and transition into audit-unavailable.
   */
  invalidateAuthorizations(reason: string): void {
    this.#authorizationFence += 1;
    for (const browser of this.#browsers.values()) {
      browser.controlGrant = undefined;
      if (browser.ceremony) {
        browser.ceremony.state = 'cancelled';
        browser.ceremony = undefined;
      }
      this.#tickets.revokeConnection(browser.id);
      for (const channel of browser.channels.values()) {
        channel.acquireChecking = undefined;
        channel.acquireGrantSource = undefined;
        // MAJOR-2: `acquireUntil` and the `pendingCtl*`/`pendingLease*` fields are left
        // for the `granted` path to consume: a delayed `granted` must release
        // the workstation epoch and answer the browser with a loss state,
        // not drop the link. The bumped fence above is what makes it stale.
      }
    }
    this.releaseAllLeases('released');
    this.#audit.record('authorizations-invalidated', 1, { reason });
    this.#publishAllConnStates();
    this.#schedule();
  }

  /** Unconditional emergency kill: releases leases, clears grants, and ends browser connections (S3). */
  killAll(): void {
    // M8: a kill invalidates every grant, pending ceremony and ticket first.
    this.invalidateAuthorizations('killed');
    for (const browser of [...this.#browsers.values()]) {
      try { this.#revokeStepUp?.(browser.session.siteSessionId); } catch { /* best-effort */ }
      this.#endBrowser(browser);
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
    let touched = false;
    for (const browser of this.#browsers.values()) {
      for (const channel of [...browser.channels.values()]) {
        if (channel.sid !== sid) continue;
        touched = true;
        if (channel.lease) this.#release(channel, 'released');
        this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
        this.#remove(channel);
      }
    }
    if (touched) {
      // r4 M7/M8: a broker-known opt-out invalidates ALL browser control grants
      // and pending ceremonies on this broker (the v1 conservative global rule),
      // plus the session's library step-up authorizations.
      this.invalidateAuthorizations('share-revoked');
      for (const browser of this.#browsers.values()) {
        try { this.#revokeStepUp?.(browser.session.siteSessionId); } catch { /* best-effort */ }
      }
    }
    this.#audit.record('share-revoked', 1, { sid });
    this.#schedule();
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
    if (this.restrictedReason() !== undefined) this.closeTrunk();
    this.#schedule();
  }

  logout(siteSessionId: string): void {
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
   * marker failure still exits and the next broker starts `recovery-required`.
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

  #hasValidControlGrant(browser: Browser): boolean {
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
    return true;
  }

  /**
   * MONDAY.md §4.3.9 restricted mode: while a latch is set the authenticated
   * owner is still accepted but receives only `conn.state` and the
   * `ctl.recover` exchange — no catalogue, no `term.*`.
   */
  restrictedReason(): RestrictedReason | undefined {
    if (this.#isGenerationConfirmed !== undefined && !this.#isGenerationConfirmed()) return 'superseded';
    const snap = this.#controlStateStore?.snapshot();
    if (!snap) return undefined;
    if (snap.killed) return 'killed';
    if (snap.quarantined) return 'quarantined';
    if (snap.recoveryRequired) return 'recovery-required';
    return undefined;
  }

  /**
   * r4 §4.3.9: `true` while the predecessor barrier has not completed (or the
   * generation is unconfirmed). The data plane is restricted then even when no
   * durable latch is set; `brokerFencePending` is published on `conn.state`.
   */
  brokerFencePending(): boolean {
    if (this.#isGenerationConfirmed !== undefined && !this.#isGenerationConfirmed()) return true;
    if (this.#barrierComplete !== undefined && !this.#barrierComplete()) return true;
    return false;
  }

  #connState(browser: Browser): ConnState {
    const restricted = this.restrictedReason();
    const fencePending = this.brokerFencePending();
    const grant = !fencePending && this.#hasValidControlGrant(browser) ? browser.controlGrant : undefined;
    const snap = this.#controlStateStore?.snapshot();
    const latches: ConnLatch[] = [
      ...(snap?.killed ? ['killed'] as const : []),
      ...(snap?.quarantined ? ['quarantined'] as const : []),
      ...(snap?.recoveryRequired ? ['recovery-required'] as const : []),
    ];
    // Compatibility summary, priority killed > quarantined > recovery-required > active.
    const control: ConnState['control'] = snap?.killed
      ? 'killed'
      : snap?.quarantined
        ? 'quarantined'
        : snap?.recoveryRequired
          ? 'recovery-required'
          : 'active';
    // UI hint only: recovery is plausibly available when a latch is durably set,
    // nothing is unpersisted, and the broker holds authority past the barrier.
    const recoveryAvailable = latches.length > 0 && (snap?.persisted ?? false) &&
      !fencePending && (this.#authorityValid === undefined || this.#authorityValid());
    return {
      t: 'conn.state',
      ch: 0,
      mode: restricted === undefined && !fencePending ? 'full' : 'restricted',
      controlGrant: grant !== undefined,
      ...(grant ? { grantExpiresAtMs: grant.expiresAtMs } : {}),
      control,
      latches,
      persisted: snap?.persisted ?? true,
      // Decimal string, never a JSON number or bigint (§2.4 wire constants).
      stateGeneration: snap ? String(snap.stateGeneration) : null,
      brokerFencePending: fencePending,
      recoveryAvailable,
    };
  }

  /** Pushes `conn.state` at open and on every change (§2.4 step 0). */
  #publishConnState(browser: Browser): void {
    if (!browser.socket) return;
    this.#sendBrowser(browser, this.#connState(browser));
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
          : snap?.recoveryRequired
            ? 'recovery_required' as const
            : undefined;
    const generationConfirmed = this.#isGenerationConfirmed === undefined || this.#isGenerationConfirmed();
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
    if (!this.#verifyWorkspace) return this.#readModel.read(attachment);
    const { meshId, tenantId, userId, enrolmentRef, nodeId } = attachment;
    const key = JSON.stringify([meshId, tenantId, userId, enrolmentRef, nodeId]);
    return this.#nodes.get(key)?.verifiedSlice;
  }

  /**
   * The one gate of what is said or read of a share beyond its row: a summary, older turns, a size. Its exact row,
   * operable, neither excluded nor revoked, under a revision that its workstation did not withdraw. With workspaces
   * checked, the list of the current link and watch must have been checked with this row (review r3: B8, M15), and,
   * while a newer list is checked, the list of the workstation must still give the same row.
   */
  #readable(node: Node, sid: string, view: Pick<CatalogueRow, 'generation' | 'incarnation' | 'shareRevision'>): boolean {
    // A generation of the wire can be anything, even a value without a string form: only a canonical one compares.
    const generation = normalizeGeneration(view.generation);
    if (generation === undefined || this.#unshared.get(node)?.get(sid)?.has(view.shareRevision)) return false;
    const same = (row: CatalogueRow | undefined): row is CatalogueRow => !!row?.operable && !row.excluded &&
      row.instanceStatus !== 'revoked' && normalizeGeneration(row.generation) === generation &&
      (row.incarnation ?? '') === (view.incarnation ?? '') && row.shareRevision === view.shareRevision;
    if (!same(this.#visibleSlice(node.attachment)?.rows.find((row) => row.sid === sid))) return false;
    if (!this.#verifyWorkspace) return true;
    const raw = this.#readModel.read(node.attachment)?.rows.find((row) => row.sid === sid);
    // Approved on this link and watch only: a list checked for the previous link or watch proves nothing (B5, B8).
    const from = node.link?.approved?.get(sid);
    return same(raw) && !!from && raw.workspaceId === from.workspaceId;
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
      case 'recovery-required': return 'recovery-required';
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
    if (this.restrictedReason() !== undefined) {
      if (record.t === 'term.ctl' && record.action === 'release') {
        const channel = browser.channels.get(record.ch);
        if (channel?.lease?.epoch === record.epoch) this.#release(channel, 'released');
        return;
      }
      // A browser may still acknowledge credit and drop a channel it no longer needs.
      if (record.t === 'credit' || record.t === 'term.close') return;
      this.#sendBrowser(browser, { t: 'err', ch: record.ch, code: 'killed', retryable: false });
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
    const channel = browser.channels.get(record.ch);
    switch (record.t) {
      case 'term.open':
      case 'resume':
        this.#open(browser, record, channel);
        return;
      case 'credit':
        // The page grants its window right behind the open: the open may be refused already.
        if (!channel) return;
        if (!channel.credit.accept(record)) this.#dropBrowser(browser, 'protocol-error');
        else this.#grantTerminal(channel);
        return;
      case 'term.close':
        if (channel?.sid === record.sid) this.#remove(channel);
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
    if (op !== 'reactivate' && op !== 'resume-after-unclean' && op !== 'unquarantine') {
      return this.#dropBrowser(browser, 'protocol-error');
    }
    const snap = this.#controlStateStore?.snapshot();
    const now = this.#clock.now();
    const generationConfirmed = this.#isGenerationConfirmed === undefined || this.#isGenerationConfirmed();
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
    const latchSet = op === 'unquarantine'
      ? snap.quarantined
      : op === 'resume-after-unclean'
        ? snap.recoveryRequired
        : snap.killed;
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
      supersededOrDraining: !this.#accepting || (this.#isGenerationConfirmed !== undefined && !this.#isGenerationConfirmed()),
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
    if (mapping.chat.watch) {
      if (!mapping.chat.watch.closed) return false;
      // One watch a channel (FL5, review r2 M4): the workstation reads a second `x-sx-watch` on an open channel as
      // credit and refuses a reset, so a retired watch never starts again. Its receiver stays for the records in
      // flight, and the conversation of this mapping is terminal only until the terminal opens again on a new one.
      sink.onUnavailable();
      return true;
    }
    const watch = new ChatWatch(mapping.ch, channel.sid, sink,
      () => this.#chatLive(channel, view), frame => this.#sendTrunk(mapping.link, frame), checkpoint);
    mapping.chat.watch = watch;
    return watch.start(this.#clock, this.#chatDiscoveryMs);
  }

  /**
   * The owner still holds the terminal of this view and every right to it, but the view is gone: the terminal
   * moved to another mapping, or lost its workstation. A share, session or fence that ended is not that.
   */
  chatMoved(session: BrowserSession, view: ChatView): boolean {
    const browser = this.#browsers.get(view.connectionId);
    const channel = browser?.channels.get(view.ch);
    return !!browser && channel?.channelId === view.channelId && this.isConnectionLive(browser.id, session.siteSessionId) &&
      sameScope(session, browser.session) && session.expiresAt > this.#clock.now() && this.#base(browser).ok &&
      channel.mapping?.chat?.view !== view && !this.#lostShare.has(view);
  }

  /** Asks the workstation for older turns while the watch of this view is live. The frames go to `olderPage`. */
  askOlder(view: ChatView, request: OlderRequest): boolean {
    const channel = this.#browsers.get(view.connectionId)?.channels.get(view.ch);
    const mapping = channel?.mapping;
    if (!channel || !mapping?.chat?.watch || mapping.chat.watch.closed || !this.#chatLive(channel, view)) return false;
    return this.#sendTrunk(mapping.link, { t: 'x-sx-history', ch: mapping.ch, sid: channel.sid, ...request });
  }

  /** The current mapping of this terminal, on a share that its page may still observe. */
  #observing(channel: Channel): boolean {
    const { browser, mapping, node, identity, sid } = channel;
    return this.#accepting && channel.browserReady && !!browser.socket && !!identity && !!mapping?.opened &&
      node.link === mapping.link && mapping.link.catalogueReady === true && mapping.link.channels.get(mapping.ch) === channel &&
      browser.channels.get(channel.ch) === channel && sameScope(browser.session, node.attachment) &&
      this.#observeOpen(browser, node.attachment, sid, identity).ok;
  }

  #chatLive(channel: Channel, view: ChatView): boolean {
    const { browser, mapping, identity } = channel;
    return this.#observing(channel) && mapping?.chat?.view === view && mapping.chat.socket === browser.socket &&
      browser.channels.get(view.ch) === channel && browser.id === view.connectionId && sameTerminal(channel, view) &&
      identity?.shareRevision === view.shareRevision && this.#readable(channel.node, channel.sid, view);
  }

  /** The view is still the conversation of the current mapping of its terminal, with a watch or terminal only. */
  chatBound(view: ChatView): boolean {
    return this.#browsers.get(view.connectionId)?.channels.get(view.ch)?.mapping?.chat?.view === view;
  }

  /**
   * The workstation withdrew the share of this channel, even of one that the site closed meanwhile (review r3 B9).
   * What was said of it goes, every page is told now, and nothing of it is read again under the revisions it had:
   * a share given again has a new one. A revision that is not the share's any more (`stale-share-revision`) ends
   * that revision alone, on every channel of the node: a newer one can be listed already (review r3 B10).
   */
  #unshare(link: Link, record: Extract<TrunkRecord, { t: 'err' | 'term.closed' }>, share: boolean): void {
    const bound = link.channels.bound(record.ch);
    if (!bound || (record.t === 'term.closed' && record.sid !== bound.sid)) return;
    const { node } = link;
    const { sid } = bound;
    const channel = link.channels.get(record.ch);
    const revisions = new Set<string | undefined>([bound.shareRevision, ...this.#unshared.get(node)?.get(sid) ?? []]);
    if (channel?.mapping?.link === link && channel.mapping.ch === record.ch) revisions.add(channel.identity?.shareRevision);
    for (const slice of share ? [this.#readModel.read(node.attachment), this.#visibleSlice(node.attachment)] : []) {
      for (const row of slice?.rows ?? []) if (row.sid === sid) revisions.add(row.shareRevision);
    }
    const unshared = this.#unshared.get(node) ?? new Map<string, Set<string | undefined>>();
    this.#unshared.set(node, unshared);
    unshared.delete(sid);
    if (unshared.size >= maxUnshared) unshared.delete(unshared.keys().next().value!);
    unshared.set(sid, revisions);
    this.#retireChats(node);
    // Every page is told at once that nothing is said of it any more; nothing to tell, no list.
    const said = share || [...revisions].some((revision) => link.notices?.said(sid, revision));
    if (said && link.notices?.forget(sid)) this.#notice(link);
  }

  /**
   * A withdrawn revision stays refused while a list of its node still gives it. Once neither the list of the
   * workstation nor the checked one does, nothing can be read under it any more, and it goes (review r3 M16).
   */
  #compactUnshared(node: Node): void {
    const unshared = this.#unshared.get(node);
    if (!unshared) return;
    const listed = new Set<string>();
    for (const slice of [this.#readModel.read(node.attachment), this.#visibleSlice(node.attachment)]) {
      for (const row of slice?.rows ?? []) listed.add(JSON.stringify([row.sid, row.shareRevision ?? null]));
    }
    for (const [sid, revisions] of unshared) {
      for (const revision of revisions) if (!listed.has(JSON.stringify([sid, revision ?? null]))) revisions.delete(revision);
      if (!revisions.size) unshared.delete(sid);
    }
  }

  /** A size or a page of older turns, on the current mapping of its own terminal only. */
  #fromTerminal(link: Link, record: Resized | OlderRecord, encodedBytes?: number): void {
    const channel = link.channels.get(record.ch);
    const mapping = channel?.mapping;
    if (!channel || mapping?.link !== link || mapping.ch !== record.ch || record.sid !== channel.sid) return;
    if (record.t === 'x-sx-page') {
      // Older turns belong to the view of this mapping, whatever happens to its watch.
      if (mapping.chat) this.#olderPage?.(mapping.chat.view, record, encodedBytes ?? Infinity);
      return;
    }
    // A size and nothing else: no credit, no control, never a `term.resize`. Any other one is ignored. Only on a
    // share that may still be read as it was opened, as the conversation (review r2 M9): neither side effect else.
    const { cols, rows } = { ...record.size };
    if (this.#observing(channel) && !!channel.identity && this.#readable(channel.node, channel.sid, channel.identity) &&
        record.incarnation === channel.identity.incarnation &&
        [cols, rows].every((value) => ordinal(value, 1) && value <= 65_535)) {
      channel.size = { cols, rows };
      this.#sendChannel(channel, { t: 'x-term-size', ch: channel.ch, sid: channel.sid, incarnation: record.incarnation, size: { ...channel.size } });
    }
  }

  /** Redeems a start ticket (§2.4 phase 2). */
  redeemStartTicket(startTicket: unknown): RedeemedTicket {
    const redeemed: RedeemedTicket =
      isWellFormedTicket(startTicket) ? this.#tickets.redeem(startTicket) : { ok: false };
    // MINOR-1: redeeming the ticket moves the ceremony `issued` → `started`,
    // so the wire and diagnostics show the start instead of jumping straight
    // to the retry's `checking` reservation.
    if (redeemed.ok && 'intent' in redeemed) {
      const intent = redeemed.intent;
      if (intent.kind === 'operate-acquire') {
        for (const browser of this.#browsers.values()) {
          const ceremony = browser.ceremony;
          if (ceremony?.id === intent.acquireChallengeId && ceremony.state === 'issued') {
            ceremony.state = 'started';
          }
        }
      } else {
        const challenge = this.#recoveryChallenges.get(intent.recoveryChallengeId);
        if (challenge && challenge.state === 'issued') challenge.state = 'started';
      }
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
    if (!node) {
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
    if (!observe.ok) {
      const code = this.#observeErrorCode(observe);
      this.#sendBrowser(browser, { t: 'err', ch, code, retryable: code === 'not-available' });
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
    this.#openMapping(channel);
  }

  #openMapping(channel: Channel): void {
    const link = channel.node.link;
    if (!link || channel.mapping || !channel.browserReady || !channel.browser.socket) return;
    // MAJOR-1: the observe predicate is re-evaluated at forward time — an
    // authority, barrier or clock loss between admission and this forward must
    // not leak a `term.open` onto an already-admitted link.
    const observe = this.#observeOpen(channel.browser, channel.node.attachment, channel.sid, channel.identity);
    if (!observe.ok) {
      const code = this.#observeErrorCode(observe);
      this.#sendBrowser(channel.browser, { t: 'err', ch: channel.ch, code, retryable: code === 'not-available' });
      this.#remove(channel);
      return;
    }
    const ch = link.nextCh++;
    channel.mapping = {
      link, ch, credit: new CreditLedger(), opened: false, segment: 0,
      wire: copyCursor(channel.delivered.seq, 0),
    };
    link.channels.set(ch, channel);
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
    // A share that its workstation withdraws is read no more from now, before its list says so (B6), and a revision
    // that is not the share's any more neither (review r3 B10): on a channel closed meanwhile too (B9).
    if ((record.t === 'err' && (record.code === 'excluded' || record.code === 'stale-share-revision')) ||
        (record.t === 'term.closed' && record.reason === 'opt-out')) {
      this.#unshare(link, record, record.t === 'term.closed' || record.code === 'excluded');
    }
    // An extension (CM-RECORDS.md) grants nothing and ends nothing: one on a channel that is not its own is ignored.
    if (record.t === 'x-sx-summary' || record.t === 'x-workstation-name') {
      // Said on channel zero during a watch only, for the pages that watch.
      if (record.ch === 0 && link.watching) this.#noticesOf(link).receive(record);
      return;
    }
    if (record.t === 'x-term-size' || record.t === 'x-sx-page') return this.#fromTerminal(link, record, encodedBytes);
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
    if (!channel) {
      if (!ordinal(record.ch, 2) || record.ch >= link.nextCh) this.#dropLink(link, 'protocol-error');
      return;
    }
    // A resume can leave two mappings for one terminal on the same link.
    // Only retire the mapping addressed by this link and channel number.
    if (channel.parked?.link === link && channel.parked.ch === record.ch) {
      if (record.t === 'err' || (record.t === 'term.close' && record.sid === channel.sid)) {
        link.channels.delete(record.ch);
        channel.parked = undefined;
        return;
      }
      if (record.t === 'term.ctl.state' && record.epoch !== undefined && record.state !== 'granted' &&
          sameTerminal(channel, record)) this.#controlState(channel, record);
      return;
    }
    const mapping = channel.mapping;
    if (mapping?.link !== link || mapping.ch !== record.ch) return;
    if (record.t === 'err' || record.t === 'term.close') {
      if (record.t === 'term.close' && record.sid !== channel.sid) return this.#dropLink(link, 'protocol-error');
      // The peer already retired this channel. Detach before cleanup so neither
      // a release nor a close goes back to an unallocated workstation channel.
      this.#unmap(channel, false);
      if (record.t === 'err') return this.#trunkError(channel, record);
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
      this.#remove(channel);
      return;
    }
    if (record.t === 'sx.event') {
      if (!mapping.chat?.watch?.receive(record, encodedBytes)) this.#dropLink(link, 'protocol-error');
      return;
    }
    if (record.t === 'term.opened') return this.#opened(channel, mapping, record);
    if (record.t === 'term.gap') {
      mapping.opened = false;
      mapping.wire = copyCursor(record.toSeq, 0);
      mapping.segment = 0;
      if (this.#sendChannel(channel, { ...record, ch: channel.ch })) {
        channel.delivered = copyCursor(record.toSeq, 0);
      }
      return;
    }
    if ('sid' in record && record.sid !== channel.sid) return this.#dropLink(link, 'protocol-error');
    if (record.t === 'term.exit' || (record.t === 'term.closed' && !mapping.opened)) {
      // Also before `term.opened`: the session can end, or its share be withdrawn, during its
      // open. The workstation has retired the channel: a close sent back would cut its link.
      this.#unmap(channel, false);
      this.#sendChannel(channel, record.t === 'term.exit' ? { ...record, ch: channel.ch } : {
        t: 'term.exit', ch: channel.ch, sid: channel.sid,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
      });
      this.#remove(channel);
      if (record.t === 'term.closed' && record.reason === 'opt-out') this.revokeShare(record.sid);
      return;
    }
    if (!mapping.opened) return this.#dropLink(link, 'protocol-error');
    switch (record.t) {
      case 'term.out':
        this.#output(channel, mapping, record);
        return;
      case 'term.ctl.state':
        if (sameTerminal(channel, record)) this.#controlState(channel, record);
        return;
      case 'term.in.ack':
        this.#ack(channel, record);
        return;
      case 'term.in.synced':
        this.#synced(channel, record);
        return;
      case 'term.closed':
        // §4.3.4 / SAT-19: `h2a remote off` — opt-out closes subscriptions and
        // revokes the lease immediately, on the workstation's authority.
        // r4 (M7): the browser exit keeps the confirmed cause so the UI renders
        // the opt-out distinctly; any other closure stays cause-less.
        if (record.reason === 'opt-out') this.revokeShare(record.sid);
        this.#sendChannel(channel, {
          t: 'term.exit', ch: channel.ch, sid: channel.sid,
          ...(record.reason !== undefined ? { reason: record.reason } : {}),
        });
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
    if (channel.identity && (!sameTerminal(channel, record) || channel.identity.shareRevision !== revision ||
        (record.shareRevision !== undefined && record.shareRevision !== revision))) {
      this.#forgetLease(channel, 'released', false);
      this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
      this.#remove(channel);
      return;
    }
    // MAJOR-1: the workstation-reported identity authorizes the subscription
    // now. SHARED is the exact (sid, generation, incarnation, shareRevision):
    // a rebooted incarnation under a known generation is a different terminal
    // and is refused `stale-incarnation` until it is opted in again.
    {
      const shared = evaluateOptIn(this.#optInOf(channel.node.attachment), {
        sid: channel.sid,
        generation,
        incarnation: record.incarnation,
        ...(record.shareRevision !== undefined ? { shareRevision: record.shareRevision } : {}),
      });
      const observe = evaluateObserve(this.#base(channel.browser), shared);
      if (!observe.ok) {
        const code = this.#observeErrorCode(observe);
        this.#sendBrowser(channel.browser, { t: 'err', ch: channel.ch, code, retryable: code === 'not-available' });
        this.#remove(channel);
        return;
      }
    }
    channel.identity = {
      generation,
      incarnation: record.incarnation,
      shareRevision: revision,
    };
    channel.epochFloor = Math.max(channel.epochFloor, record.controllerEpoch);
    const { status, latestSeq, gap, modePrefix, controllerEpoch, holderKind, size } = record;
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
      if (holder !== channel && (resume || channel.lease !== lease)) {
        if (channel.lease === lease) this.#notifyLoss(channel, epoch);
      }
      this.#sync(channel, epoch, holder !== channel && holder?.lease?.epoch === epoch ? 0 : through);
    }
    this.#grantTerminal(channel);
    if (channel.acquireOnOpen) {
      channel.acquireOnOpen = false;
      this.#control(channel, { t: 'term.ctl', ch: channel.ch, sid: channel.sid, ...channel.identity, action: 'acquire' });
    }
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
    // MAJOR-1: output is authorized per relay, not by admission. While the
    // predicate fails (fence, authority/barrier loss, revoked share) the
    // channel closes explicitly — nothing streams to a fenced screen, and no
    // sequence error poisons the link: the next `term.out` arrives for a
    // closed mapping and is ignored, instead of killing a healthy trunk.
    // (`term.out` carries no generation; the authorized identity does.)
    if (channel.identity !== undefined) {
      const observe = evaluateObserve(
        this.#base(channel.browser),
        evaluateOptIn(this.#optInOf(channel.node.attachment), {
          sid: channel.sid,
          generation: channel.identity.generation,
          incarnation: channel.identity.incarnation,
          shareRevision: channel.identity.shareRevision,
        }),
      );
      if (!observe.ok) {
        this.#sendChannel(channel, { t: 'term.exit', ch: channel.ch, sid: channel.sid });
        this.#remove(channel);
        return;
      }
    }
    mapping.credit.sent(bytes);
    const browserOpen = channel.browserReady && channel.browser.socket !== undefined;
    if (browserOpen && !channel.credit.canSend(bytes)) return this.#dropLink(mapping.link, 'protocol-error');
    const written = browserOpen && this.#sendBrowser(channel.browser, { ...record, ch: channel.ch });
    if (written) channel.credit.sent(bytes);
    if (segLast) {
      mapping.wire = copyCursor(lastSeq, 0);
      mapping.segment = 0;
      if (written) channel.delivered = copyCursor(lastSeq, 0);
    } else {
      if (wire.seq === null) wire.seq = firstSeq - 1;
      wire.bytes += bytes;
      mapping.segment++;
      if (written) channel.delivered.bytes = Math.max(channel.delivered.bytes, wire.bytes);
    }
    if (written) this.#grantTerminal(channel);
  }

  #grantTerminal(channel: Channel): void {
    const mapping = channel.mapping;
    // Also before `term.opened`: a workstation with output to replay answers an open only
    // once it holds credit. Nothing reaches the page before the checks of `#opened`.
    if (!mapping || !channel.browserReady || !channel.browser.socket) return;
    const credit = mapping.credit.grant(mapping.ch,
      channel.credit.limitSeq - channel.credit.seq,
      Math.min(recordBytes, channel.credit.limitBytes - channel.credit.bytes));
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
   * §2.4 step 1 / r4 M2: mint the ceremony record and its single-use
   * `startTicket` on the live socket. One live ceremony per connection: a new
   * request replaces and cancels the previous one. The record captures the
   * broker generation, boot identity and authorization fence at issuance.
   */
  #issueAcquireCeremony(browser: Browser, terminal: TerminalTarget): CeremonyRecord {
    if (browser.ceremony) browser.ceremony.state = 'cancelled';
    const id = mintChallengeId();
    const intent = acquireIntent({
      meshId: browser.session.meshId,
      connectionId: browser.id,
      siteSessionId: browser.session.siteSessionId,
      userId: browser.session.userId,
      acquireChallengeId: id,
      sid: terminal.sid,
      generation: terminal.generation,
      incarnation: terminal.incarnation,
    });
    const ticket = this.#tickets.issue(intent);
    const identity = this.#brokerIdentity?.();
    const ceremony: CeremonyRecord = {
      id,
      targetId: intent.targetId,
      expiresAtMs: this.#clock.now() + challengeTtlMs,
      startTicket: ticket.startTicket,
      ticketExpiresAtMs: ticket.ticketExpiresAtMs,
      sid: terminal.sid,
      generation: terminal.generation,
      incarnation: terminal.incarnation,
      shareRevision: terminal.shareRevision,
      brokerGeneration: identity?.brokerGeneration ?? 0,
      bootId: identity?.bootId ?? '',
      authorizationFence: this.#authorizationFence,
      state: 'issued',
    };
    browser.ceremony = ceremony;
    return ceremony;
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
    if (!mapping?.opened || !channel.browserReady || !browser.socket || channel.sync) return;
    if (this.#controller(channel) || [...channel.node.channels].some((peer) =>
      (peer.acquireUntil !== undefined || peer.acquireChecking) && sameTerminal(peer, record))) {
      this.#refuseControl(channel, 'refused-held');
      return;
    }
    // §4.3.7 acquire: BASE + opted in and operable for the exact
    // (sid, generation, incarnation) + no lease held by another connection.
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

    const grant = this.#hasValidControlGrant(browser) ? browser.controlGrant : undefined;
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
    // r4 §2.4 / SAT-01: a retry carrying an `acquireChallengeId` is NEVER
    // treated as an ordinary grant-backed acquire — an unknown, consumed or
    // cancelled challenge is refused even when this connection already holds
    // a grant. The challenge path is therefore resolved before the
    // grant/execute split.
    const suppliedId = typeof record.acquireChallengeId === 'string' && record.acquireChallengeId.length > 0
      ? record.acquireChallengeId
      : undefined;
    let ceremony: CeremonyRecord | undefined;
    if (suppliedId !== undefined) {
      const live = browser.ceremony;
      if (!live || live.id !== suppliedId || live.state === 'consumed' || live.state === 'cancelled') {
        const fresh = this.#issueAcquireCeremony(browser, terminal);
        this.#refuseControl(
          channel, 'refused-step-up-required',
          live && live.id === suppliedId && live.state === 'consumed' ? 'step-up-already-consumed' : 'step-up-target-mismatch',
          fresh,
        );
        return;
      }
      if (live.state === 'checking') {
        // r4 M2: another attempt holds the exclusive reservation — reply
        // pending WITHOUT consuming anything and retain the same challenge.
        this.#sendChannel(channel, {
          t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!,
          state: stepUpPendingState, acquireChallengeId: live.id, expiresAtMs: live.expiresAtMs,
        } as ControlState);
        return;
      }
      if (this.#clock.now() >= live.expiresAtMs) {
        live.state = 'cancelled';
        const fresh = this.#issueAcquireCeremony(browser, terminal);
        this.#refuseControl(channel, 'refused-step-up-required', 'step-up-expired', fresh);
        return;
      }
      // Synchronous exclusive reservation (`issued`/`started` → `checking`),
      // before any await, so concurrent retries cannot share one challenge.
      live.state = 'checking';
      ceremony = live;
    }

    const needsStepUp = ceremony === undefined && this.#stepUpGate !== undefined && grant === undefined;
    if (needsStepUp) {
      // `acquire-init` without a proof: mint the challenge, no grant, no lease.
      const fresh = this.#issueAcquireCeremony(browser, terminal);
      this.#refuseControl(channel, 'refused-step-up-required', 'step-up-required', fresh);
      return;
    }
    if (ceremony === undefined) {
      // `acquire-execute`: init + a valid grant on this exact connection + a
      // computed valid per-lease deadline. Still no existing lease required.
      const exec = evaluateAcquireExecute(init, {
        hasGrant: true,
        ...(leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs } : {}),
      });
      if (!exec.ok) {
        this.#refuseControl(channel, 'refused-step-up-required', this.#refusalReason(exec));
        return;
      }
    }

    // Resolve the grant source once, before the audit wait, so the recheck is
    // a pure synchronous read (§4.3.2: no await between recheck and forward).
    // The recheck after the audit wait compares grant identity: the object that
    // was valid at receipt must still be the live grant, so a revocation during
    // the wait fails the recheck. A ceremony-path grant is attached below,
    // right after the proof is consumed.
    channel.acquireGrantSource = grant;

    if (!needsStepUp && this.#canMutate === undefined && !this.#durableAudit) {
      channel.acquireUntil = this.#clock.now() + graceMs;
      // MAJOR-2: capture the fence here too — the `granted` path rechecks it.
      channel.pendingCtlFence = this.#authorizationFence;
      channel.pendingLeaseExpiresAtMs = leaseExpiresAtMs;
      const identity = channel.identity;
      const forward: Extract<TrunkFrame, { t: 'term.ctl' }> = {
        t: 'term.ctl', ch: mapping.ch, sid: record.sid,
        generation: identity?.generation ?? recordGeneration(record),
        incarnation: identity?.incarnation ?? record.incarnation,
        // r4 §4.3.4: the forwarded op carries the captured current share revision.
        ...(identity?.shareRevision !== undefined ? { shareRevision: identity.shareRevision } : {}),
        action: 'acquire',
        ...(leaseExpiresAtMs !== undefined ? { leaseExpiresAtMs } : {}),
      };
      this.#sendTrunk(mapping.link, forward);
      return;
    }

    // Review #10: use `acquireChecking` during async gates; set `acquireUntil` only on trunk send.
    channel.acquireChecking = true;
    this.#schedule();
    void this.#authorizeAcquire(channel, mapping, record, ceremony);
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

  /** §4.3.7 acquire/mutate recheck, evaluated with **no await** before the forward. */
  #recheck(channel: Channel, browser: Browser, grantSource: unknown, leaseNeeded: boolean): PredicateDecision {
    const now = this.#clock.now();
    const base = this.#base(browser, now);
    const mapping = channel.mapping;
    if (!mapping) return { ok: false, reason: 'not-controller' };
    let allowed = false;
    try { allowed = mapping.link.mayOperate(); } catch { allowed = false; }
    if (!allowed) return { ok: false, reason: 'timebox-expired' };
    const optIn = evaluateOptIn(this.#optInOf(channel.node.attachment), {
      sid: channel.sid, generation: channel.identity?.generation ?? '', incarnation: channel.identity?.incarnation ?? '',
      shareRevision: channel.identity?.shareRevision,
    });
    if (!optIn.ok) return optIn;
    // Re-read the grant synchronously: if it was revoked during the audit wait,
    // the source no longer matches.
    if (grantSource !== undefined) {
      const current = this.#hasValidControlGrant(browser) ? browser.controlGrant : undefined;
      if (grantSource !== current) return { ok: false, reason: 'step-up-required' };
    }
    if (!leaseNeeded) return base;
    return evaluateMutate(base, {
      holdsLease: channel.lease !== undefined,
      lease: channel.lease
        ? {
            connectionId: browser.id,
            sid: channel.sid,
            epoch: channel.lease.epoch,
            leaseExpiresAtMs: channel.lease.leaseExpiresAtMs,
          }
        : undefined,
      currentConnectionId: browser.id,
      nowMs: now,
      payloadOk: true,
    });
  }

  async #authorizeAcquire(
    channel: Channel,
    mapping: Mapping,
    record: Extract<Control, { action: 'acquire' }>,
    ceremony?: CeremonyRecord,
  ): Promise<void> {
    const browser = channel.browser;
    const socket = browser.socket;
    const { siteSessionId, userId, meshId, tenantId, loginJti } = browser.session;
    // r4 M3: stale-completion protection — the ceremony's captured fence and
    // identity must still be current after every await, or nothing applies.
    const fenceValid = () =>
      ceremony === undefined ||
      (browser.ceremony === ceremony && this.#authorizationFence === ceremony.authorizationFence &&
        (this.#brokerIdentity?.()?.brokerGeneration ?? ceremony.brokerGeneration) === ceremony.brokerGeneration &&
        (this.#brokerIdentity?.()?.bootId ?? ceremony.bootId) === ceremony.bootId &&
        // r4 §2.4: the captured share revision must still be the current one —
        // an off/on of the same incarnation issues a fresh revision and
        // invalidates the ceremony captured under the old one.
        (ceremony.shareRevision === undefined || channel.identity?.shareRevision === ceremony.shareRevision));
    const reservationValid = () =>
      ceremony === undefined ||
      (browser.ceremony === ceremony && (ceremony.state === 'checking' || ceremony.state === 'consumed'));
    const isStillLive = () =>
      this.#accepting && channel.mapping === mapping && mapping.opened && channel.browserReady &&
      browser.socket === socket && !channel.sync && channel.acquireChecking === true &&
      browser.channels.get(channel.ch) === channel && fenceValid() && reservationValid();

    const pending = () => {
      // r4 M2: proof not yet available — restore `started`, retain the SAME
      // challenge, reply `step-up-pending`; nothing was consumed. Liveness is
      // captured BEFORE the reservation is released, because `isStillLive`
      // reads the very flags cleared below.
      const live = isStillLive();
      if (ceremony && browser.ceremony === ceremony && ceremony.state === 'checking') ceremony.state = 'started';
      channel.acquireChecking = undefined;
      if (live && ceremony) {
        this.#sendChannel(channel, {
          t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!,
          state: stepUpPendingState, acquireChallengeId: ceremony.id, expiresAtMs: ceremony.expiresAtMs,
        } as ControlState);
        this.#audit.record('control-refused', 1, {
          nodeId: channel.node.attachment.nodeId, sid: channel.sid,
          reason: 'step-up-pending', connectionId: browser.id,
        });
        this.#schedule();
      }
    };

    const fail = (reason: ControlRefusalReason, includeFreshChallenge = false) => {
      // Capture liveness BEFORE cancelling the reservation — `isStillLive`
      // requires the reservation to still be held.
      const live = isStillLive();
      if (ceremony && browser.ceremony === ceremony && ceremony.state === 'checking') ceremony.state = 'cancelled';
      channel.acquireChecking = undefined;
      if (live) {
        const fresh = includeFreshChallenge
          ? this.#issueAcquireCeremony(browser, {
            sid: channel.sid, generation: recordGeneration(record), incarnation: record.incarnation,
          })
          : undefined;
        this.#refuseControl(channel, 'refused-step-up-required', reason, fresh);
        this.#schedule();
      }
    };

    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
      if (!healthy) {
        channel.acquireChecking = undefined;
        if (ceremony && browser.ceremony === ceremony && ceremony.state === 'checking') ceremony.state = 'cancelled';
        if (this.#accepting && browser.socket === socket && channel.browserReady) {
          this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
          this.#schedule();
        }
        return;
      }
    }

    if (ceremony && this.#stepUpGate && !this.#hasValidControlGrant(browser)) {
      // r4 M2 step 3: the write-ahead `step_up.consume` intent is committed
      // BEFORE the durable JTI consumption; a pending check records only its
      // own metadata.
      let consumeOpId: string | undefined;
      if (this.#auditGate) {
        consumeOpId = this.#auditGate.newOpId();
        const committed = await this.#auditGate.commitIntent('step-up-consume-intent', {
          opId: consumeOpId,
          connectionId: browser.id,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          phase: 'intent',
        });
        if (!committed) return fail('audit-unavailable');
        if (!isStillLive()) {
          // MAJOR-4 / SAT-16: torn down while the consume intent was in
          // flight — zero consumption, and the correlated refused outcome
          // closes the intent so reconciliation never appends `uncertain`.
          if (consumeOpId && this.#auditGate) {
            this.#auditGate.recordOutcome('step-up-consume-outcome', {
              opId: consumeOpId,
              outcome: 'refused',
              reason: 'revoked-during-audit-wait',
              connectionId: browser.id,
            });
          }
          channel.acquireChecking = undefined;
          return;
        }
      }
      let result: StepUpConsumeResult;
      try {
        result = await this.#stepUpGate.consumeStepUpProof({
          siteSessionId,
          userId,
          purpose: 'operate-acquire',
          targetId: ceremony.targetId,
          binding: { kind: 'connection', value: browser.id },
          ...(meshId ? { meshId } : {}),
          ...(tenantId ? { tenantId } : {}),
          ...(loginJti ? { loginJti } : {}),
        });
      } catch {
        result = { ok: false, reason: 'step-up-store-unavailable' };
      }
      if (!result.ok) {
        if (consumeOpId && this.#auditGate) {
          this.#auditGate.recordOutcome('step-up-consume-outcome', {
            opId: consumeOpId,
            outcome: result.reason === 'step-up-required' ? 'refused' : 'refused',
            reason: result.reason === 'step-up-required' ? 'step-up-pending' : result.reason,
            connectionId: browser.id,
          });
        }
        if (result.reason === 'step-up-required') {
          // No matching proof yet: pending, NOT consumed — the same challenge
          // survives polling.
          return pending();
        }
        // Terminal refusal (mismatch, already consumed, expired) or an ambiguous
        // store commit: fail closed, cancel the ceremony, require a fresh one.
        return fail(result.reason, true);
      }
      // Definitive outcome: the challenge is spent exactly once.
      if (browser.ceremony === ceremony && ceremony.state === 'checking') ceremony.state = 'consumed';
      // MAJOR-4: close the pre-consumption intent with its own correlated
      // outcome, so the reconciler never appends `uncertain` for a successful
      // ceremony in the next generation.
      if (consumeOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('step-up-consume-outcome', {
          opId: consumeOpId,
          outcome: 'applied',
          jti: result.jti,
          connectionId: browser.id,
        });
      }
      // S5: durable audit of step-up consumption before activating grant.
      if (this.#auditGate) {
        const stepUpOpId = this.#auditGate.newOpId();
        const committed = await this.#auditGate.commitIntent('step-up-consumed', {
          opId: stepUpOpId,
          jti: result.jti,
          connectionId: browser.id,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
        });
        if (!committed) return fail('audit-unavailable');
        this.#auditGate.recordOutcome('step-up-consumed', {
          opId: stepUpOpId, outcome: 'applied', jti: result.jti, connectionId: browser.id,
        });
      } else {
        // BLOCKER-2: gate-less composition still stamps the claimed identity.
        const fallbackIdentity = this.#brokerIdentity?.();
        this.#audit.record('step-up-consumed', 1, {
          jti: result.jti,
          connectionId: browser.id,
          ...(fallbackIdentity ? { brokerGeneration: fallbackIdentity.brokerGeneration, bootId: fallbackIdentity.bootId } : {}),
        });
      }
      if (!isStillLive()) {
        channel.acquireChecking = undefined;
        return;
      }
      // The proof only opens control: it must still hold here, after the audit
      // waits. How long the grant then lasts is the session's bound, while each
      // lease ends on its own idle, grace and deadline rules (spec 5.4, 8.1).
      if (result.expiresAtMs <= this.#clock.now()) return fail('step-up-expired', true);
      const grantExpiresAt = Math.min(browser.session.expiresAt, this.#v1ExpiresAtMs ?? Infinity);
      const identity = this.#brokerIdentity?.();
      browser.controlGrant = {
        jti: result.jti,
        connectionId: browser.id,
        siteSessionId,
        userId,
        meshId,
        tenantId,
        grantedAtMs: this.#clock.now(),
        expiresAtMs: grantExpiresAt,
        brokerGeneration: identity?.brokerGeneration ?? ceremony.brokerGeneration,
        bootId: identity?.bootId ?? ceremony.bootId,
        authorizationFence: this.#authorizationFence,
      };
      // The challenge path now holds a grant: the recheck compares identity.
      channel.acquireGrantSource = browser.controlGrant;
      // §2.4 step 0: push `conn.state` (`controlGrant: true`) so the live UI lifts its write-fence hint.
      this.#publishConnState(browser);
    }

    if (!isStillLive()) {
      channel.acquireChecking = undefined;
      return;
    }
    const lateBase = this.#base(browser);
    if (!lateBase.ok) return fail(this.#refusalReason(lateBase));

    // S5 / Review #4: write-ahead durable audit before forwarding term.ctl acquire.
    let ctlOpId: string | undefined;
    if (this.#auditGate) {
      ctlOpId = this.#auditGate.newOpId();
      const committed = await this.#auditGate.commitIntent('term-ctl-intent', {
        opId: ctlOpId,
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        connectionId: browser.id,
      });
      if (!committed) {
        channel.acquireChecking = undefined;
        if (this.#accepting && browser.socket === socket && channel.browserReady) {
          this.#refuseControl(channel, 'refused-step-up-required', 'audit-unavailable');
          this.#schedule();
        }
        return;
      }
    }

    if (!isStillLive()) {
      // MAJOR-4 / SAT-16: torn down after the `term-ctl-intent` commit —
      // zero forward, and the correlated refused outcome closes the intent
      // so reconciliation never appends `uncertain` for a refused acquire.
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'refused',
          reason: 'revoked-during-audit-wait',
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          connectionId: browser.id,
        });
      }
      channel.acquireChecking = undefined;
      return;
    }
    // §4.3.2 / SAT-16: the full acquire predicate is evaluated a second time
    // here, and the forward below follows in the SAME synchronous turn. There
    // is deliberately no `await` between this recheck and `#sendTrunk`.
    const lateDecision = this.#recheck(channel, browser, channel.acquireGrantSource, false);
    if (!lateDecision.ok) {
      // MAJOR-4 / SAT-16: a kill, lease deadline, opt-out or logout during
      // the audit wait forwards zero bytes; the correlated refused outcome
      // records exactly that.
      if (ctlOpId && this.#auditGate) {
        const decisionReason = lateDecision.reason;
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'refused',
          reason:
            decisionReason === 'killed' || decisionReason === 'node-quarantined' ||
            decisionReason === 'recovery-required' || decisionReason === 'not-controller' ||
            decisionReason === 'stale-incarnation' || decisionReason === 'not-opted-in' ||
            decisionReason === 'step-up-required'
              ? 'revoked-during-audit-wait'
              : this.#refusalReason(lateDecision),
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          connectionId: browser.id,
        });
      }
      channel.acquireGrantSource = undefined;
      return fail(this.#refusalReason(lateDecision));
    }
    const leaseExpiresAtMs = this.#lateLeaseDeadline(browser);
    if (leaseExpiresAtMs === undefined) {
      // MAJOR-4 / SAT-16: a lease too short after the intent commit is a
      // refusal, not an `uncertain`: record the correlated outcome.
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'refused',
          reason: 'lease-too-short',
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          connectionId: browser.id,
        });
      }
      channel.acquireGrantSource = undefined;
      return fail('lease-too-short');
    }

    channel.acquireChecking = undefined;
    channel.acquireGrantSource = undefined;
    channel.acquireUntil = this.#clock.now() + graceMs;
    channel.pendingCtlOpId = ctlOpId;
    // MAJOR-2: capture the fence (and grant identity) with the forward, so a
    // `granted` that arrives after an invalidation cannot install a lease.
    channel.pendingCtlFence = this.#authorizationFence;
    channel.pendingLeaseExpiresAtMs = leaseExpiresAtMs;
    // Review #12: construct clean outbound object (strip acquireChallengeId & any extra keys).
    // §4.3.2: the forwarded acquire carries the per-lease deadline in server time,
    // so the end of the browser session ends each workstation lease.
    this.#sendTrunk(mapping.link, {
      t: 'term.ctl',
      ch: mapping.ch,
      sid: record.sid,
      generation: channel.identity?.generation ?? recordGeneration(record),
      incarnation: channel.identity?.incarnation ?? record.incarnation,
      ...(channel.identity?.shareRevision !== undefined ? { shareRevision: channel.identity.shareRevision } : {}),
      action: 'acquire',
      leaseExpiresAtMs,
    });
    this.#schedule();
  }

  #controlState(channel: Channel, record: ControlState): void {
    const ctlOpId = channel.pendingCtlOpId;
    if (record.state === 'granted') {
      if (!channel.acquireUntil || !ordinal(record.epoch, channel.epochFloor + 1) || this.#controller(channel) ||
          this.#losses.has(this.#lossKey(channel, record.epoch))) {
        this.#dropLink(channel.mapping!.link, 'protocol-error');
        return;
      }
      for (const peer of channel.node.channels) {
        if (sameTerminal(peer, record)) peer.epochFloor = Math.max(peer.epochFloor, record.epoch);
      }
      channel.acquireUntil = undefined;
      // MAJOR-2: the workstation acknowledgement alone never installs a lease.
      // In a gated composition the fence captured at forward time, the live
      // grant, the base predicate and the recomputed deadline are rechecked
      // synchronously first. A stale `granted` releases the workstation epoch
      // and answers the browser with a loss state — never a fake "in control"
      // indicator, never a link drop. Gate-less (test-only) compositions keep
      // the previous behavior: they hold no grants to invalidate.
      const fence = channel.pendingCtlFence;
      channel.pendingCtlFence = undefined;
      const forwardedDeadline = channel.pendingLeaseExpiresAtMs;
      channel.pendingLeaseExpiresAtMs = undefined;
      const staleOpId = channel.pendingCtlOpId;
      channel.pendingCtlOpId = undefined;
      const grantedAtMs = this.#clock.now();
      const gated = this.#stepUpGate !== undefined;
      // Only a check that a lease is still possible now: recomputing it here
      // would move the 2 h cap by the time the workstation took to answer.
      const stillPossible = this.#lateLeaseDeadline(channel.browser) !== undefined;
      const base = gated ? this.#base(channel.browser, grantedAtMs) : { ok: true as const };
      const stale = gated && (fence !== this.#authorizationFence ||
        !this.#hasValidControlGrant(channel.browser) || !base.ok || !stillPossible ||
        forwardedDeadline === undefined);
      if (stale) {
        const mapping = channel.mapping;
        if (mapping?.opened) {
          this.#sendTrunk(mapping.link, {
            t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid,
            ...channel.identity!, epoch: record.epoch,
          });
        }
        this.#rememberLoss(channel, record.epoch, 'released');
        this.#notifyLoss(channel, record.epoch, 'released');
        if (staleOpId && this.#auditGate) {
          this.#auditGate.recordOutcome('term-ctl-outcome', {
            opId: staleOpId,
            outcome: 'refused',
            reason: 'step-up-required',
            nodeId: channel.node.attachment.nodeId,
            sid: channel.sid,
            epoch: record.epoch,
            connectionId: channel.browser.id,
          });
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
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'applied',
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          epoch: record.epoch,
          connectionId: channel.browser.id,
        });
      }
    } else if (record.epoch !== undefined) {
      if (channel.lease?.epoch === record.epoch) {
        this.#forgetLease(channel, record.state, false);
        this.#closeParked(channel);
      } else if (channel.sync?.epoch === record.epoch) {
        if (this.#losses.get(this.#lossKey(channel, record.epoch)) === record.state) return;
        this.#rememberLoss(channel, record.epoch, record.state);
      } else {
        return;
      }
    } else {
      channel.acquireUntil = undefined;
      channel.pendingCtlOpId = undefined;
      channel.pendingCtlFence = undefined;
      channel.pendingLeaseExpiresAtMs = undefined;
      this.#audit.record('control-refused', 1, {
        ...(ctlOpId ? { opId: ctlOpId } : {}),
        nodeId: channel.node.attachment.nodeId,
        sid: channel.sid,
        reason: record.state,
        connectionId: channel.browser.id,
      });
      if (ctlOpId && this.#auditGate) {
        this.#auditGate.recordOutcome('term-ctl-outcome', {
          opId: ctlOpId,
          outcome: 'refused',
          reason: record.state,
          nodeId: channel.node.attachment.nodeId,
          sid: channel.sid,
          connectionId: channel.browser.id,
        });
      }
    }
    // Amendment 4: the page compares this state against the identity
    // `term.opened` gave it, so the relay names the channel's canonical string
    // whatever the producer stamped on the record.
    this.#sendChannel(channel, { ...record, generation: channel.identity!.generation, ch: channel.ch });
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
    const { epoch, payload, byteCount } = command;
    const operation = payload.t === 'sx.input' ? 'sx-input' : 'sx-permission';
    if (!audit || !this.#stepUpGate || !audit.isHealthy()) return 503;
    if (!ordinal(byteCount, 1) || byteCount > 8192) return 413;
    if (!browser || !channel || !mapping || !grant || !lease || lease.epoch !== epoch) return 403;
    if (payload.t === 'sx.permission' && !isRemoteDecision(payload.decision)) return 409;
    const frame = { ...payload, ch: mapping.ch, sid: view.sid };
    if (!isSxRecord({ ...frame, v: 1, s: Number.MAX_SAFE_INTEGER })) return 409;

    const allowed = () =>
      this.resolveChatView(session, view.chatViewRef, view.sid) === view &&
      channel.mapping === mapping && channel.lease === lease && !channel.sync && !channel.parked &&
      lease.graceAt === undefined && lease.idleAt > this.#clock.now() && browser.controlGrant === grant &&
      this.#authorizationFence === fence && audit.isHealthy() &&
      this.#mutateDecision(browser, channel, byteCount).ok && command.current();
    if (!allowed()) return 409;

    // Capture ownership before enqueueing. The audit wait and synchronous write
    // serialize with PTY input. Waiting for a provider receipt never holds the queue.
    const run = async (): Promise<ChatAdmission> => {
      if (!allowed()) return 409;
      if (this.#canMutate) {
        try { if (!await this.#canMutate()) return 503; } catch { return 503; }
        if (!allowed()) return 409;
      }
      const meta = {
        opId: audit.newOpId(), nodeId: view.nodeId, sid: view.sid,
        connectionId: browser.id, epoch, byteCount,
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
    // S1: verify active connection-bound step-up grant on every term.in when gate is configured.
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser)) {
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
      if (browser.socket && channel.browserReady) {
        this.#sendBrowser(browser, {
          t: 'term.in.ack', ch: channel.ch, inSeq: outbound.inSeq, result: 'refused', reason,
        });
      }
      if (channel.lease === lease) this.#release(channel, 'released');
      this.#schedule();
    };

    if (!this.#accepting || channel.lease !== lease || channel.mapping !== mapping || !mapping.opened) {
      return;
    }
    const mutate = this.#mutateDecision(browser, channel, 1);
    if (!mutate.ok) {
      return refuseAndRelease(mutate.reason === 'lease-expired' ? 'timebox-expired' : this.#refusalReason(mutate));
    }
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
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
      if (browser.socket && channel.browserReady) {
        this.#sendBrowser(browser, {
          t: 'term.in.ack', ch: channel.ch, inSeq: outbound.inSeq, result: 'refused', reason: 'revoked-during-audit-wait',
        });
      }
      return;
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
              lateMutate.reason === 'recovery-required' || lateMutate.reason === 'not-controller' ||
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
    const terminal: TerminalTarget = {
      sid: channel.sid,
      generation: channel.identity?.generation ?? '',
      incarnation: channel.identity?.incarnation ?? '',
      shareRevision: channel.identity?.shareRevision,
    };
    const optIn = evaluateOptIn(this.#optInOf(channel.node.attachment), terminal);
    if (!optIn.ok) return optIn;
    if (this.#stepUpGate !== undefined && !this.#hasValidControlGrant(browser)) {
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
    return evaluateObserve(base, shared);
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
      case 'recovery-required':
        return 'recovery-required';
      case 'broker-generation-unconfirmed':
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
      case 'killed':
        return 'killed';
      case 'node-quarantined':
        return 'node-quarantined';
      case 'recovery-required':
        return 'recovery-required';
      case 'broker-generation-unconfirmed':
        return 'broker-generation-unconfirmed';
      case 'not-opted-in':
        return 'excluded';
      case 'stale-incarnation':
        return 'stale-incarnation';
      case 'step-up-required':
        return 'step-up-required';
      case 'not-controller':
      case 'lease-expired':
        return 'not-controller';
      default:
        return 'timebox-expired';
    }
  }

  #resize(browser: Browser, channel: Channel | undefined, record: Resize): void {
    const sendErr = (code: BrowserErrorCode) => this.#sendBrowser(browser, {
      t: 'err', ch: record.ch, code, retryable: false,
    });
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
    const sendErr = (code: BrowserErrorCode) => this.#sendBrowser(browser, {
      t: 'err', ch: record.ch, code, retryable: false,
    });
    if (!channel || !sameTerminal(channel, record) || !channel.mapping?.opened) {
      sendErr('not-available');
      return;
    }
    // §4.3.7 mutate: `term.stop` also needs the explicit confirmation, and it
    // stays a mutate — active step-up grant, active lease, durable audit.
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
      if (browser.socket && channel.browserReady) {
        this.#sendBrowser(browser, { t: 'err', ch: channel.ch, code, retryable: false });
      }
    };
    if (this.#canMutate) {
      let healthy = false;
      try { healthy = await this.#canMutate(); } catch { healthy = false; }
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
        epoch: channel.lease?.epoch,
        connectionId: browser.id,
      });
      if (!committed) {
        sendErr('audit-unavailable');
        if (channel.lease) this.#release(channel, 'released');
        return;
      }
    }
    if (!this.#accepting || channel.mapping !== mapping || !mapping.opened || !channel.lease) {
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
          epoch: channel.lease?.epoch,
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
                decisionReason === 'recovery-required' || decisionReason === 'not-controller' ||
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

  #sync(channel: Channel, epoch: number, lastAckedInSeq: number): void {
    const mapping = channel.mapping!;
    const record: InputSync = {
      t: 'term.in.sync', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch, lastAckedInSeq,
    };
    channel.sync = { epoch, lastAckedInSeq, replayedThrough: lastAckedInSeq };
    this.#sendTrunk(mapping.link, record);
  }

  #synced(channel: Channel, record: Extract<TrunkRecord, { t: 'term.in.synced' }>): void {
    const sync = channel.sync;
    if (!sync || record.epoch !== sync.epoch || record.syncedThroughInSeq !== sync.replayedThrough) {
      return this.#dropLink(channel.mapping!.link, 'protocol-error');
    }
    channel.sync = undefined;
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

  #notifyLoss(channel: Channel, epoch: number, state: LossOrLeaseExpired = this.#losses.get(this.#lossKey(channel, epoch)) ?? 'released'): void {
    this.#sendChannel(channel, {
      t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state, epoch,
      // `lease-expired` is wire-only (see protocol.ts): `src/ui` keys its copy map
      // by `Loss` and the UI lane adds its own string; the wire value is exact.
    } as ControlState);
  }

  #refuseControl(
    channel: Channel,
    state: 'refused-held' | 'refused-step-up-required',
    reason?: ControlRefusalReason,
    challenge?: CeremonyRecord,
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
          // §2.4: the challenge carries the single-use `startTicket`. There is no
          // `stepUpTargetId` on the wire — the server derives it from the ticket.
          ...(challenge
            ? {
                acquireChallengeId: challenge.id,
                startTicket: challenge.startTicket,
                ticketExpiresAtMs: challenge.ticketExpiresAtMs,
                expiresAtMs: challenge.expiresAtMs,
              }
            : {}),
        }
      : { t: 'term.ctl.state', ch: channel.ch, sid: channel.sid, ...channel.identity!, state };
    this.#sendChannel(channel, frame);
  }

  #forgetLease(channel: Channel, state: LossOrLeaseExpired, notify: boolean): Lease | undefined {
    const lease = channel.lease;
    if (!lease) return;
    channel.lease = undefined;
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

  #release(channel: Channel, state: LossOrLeaseExpired): void {
    const lease = this.#forgetLease(channel, state, this.#accepting);
    const mapping = channel.parked ?? channel.mapping;
    if (lease && mapping?.opened) this.#sendTrunk(mapping.link, {
      t: 'term.ctl', action: 'release', ch: mapping.ch, sid: channel.sid, ...channel.identity!, epoch: lease.epoch,
    });
    this.#closeParked(channel);
  }

  #closeParked(channel: Channel): void {
    const parked = channel.parked;
    if (!parked) return;
    channel.parked = undefined;
    parked.link.channels.delete(parked.ch);
    this.#sendTrunk(parked.link, { t: 'term.close', ch: parked.ch, sid: channel.sid });
  }

  #unmap(channel: Channel, close: boolean): void {
    const mapping = channel.mapping;
    channel.mapping = undefined;
    channel.sync = undefined;
    channel.acquireUntil = undefined;
    channel.acquireChecking = undefined;
    channel.pendingCtlOpId = undefined;
    channel.pendingCtlFence = undefined;
    channel.pendingLeaseExpiresAtMs = undefined;
    if (!mapping) return;
    mapping.chat?.watch?.close(mapping.link.node.link === mapping.link ? 'closed' : 'parked');
    mapping.link.channels.delete(mapping.ch);
    if (close) this.#sendTrunk(mapping.link, { t: 'term.close', ch: mapping.ch, sid: channel.sid });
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
    browser.controlGrant = undefined;
    if (browser.ceremony) browser.ceremony.state = 'cancelled';
    browser.ceremony = undefined;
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

  #endBrowser(browser: Browser): void {
    const socket = browser.socket;
    browser.socket = undefined;
    browser.controlGrant = undefined;
    if (browser.ceremony) browser.ceremony.state = 'cancelled';
    browser.ceremony = undefined;
    for (const channel of [...browser.channels.values()]) this.#remove(channel);
    this.#browsers.delete(browser.id);
    socket?.close('session-ended');
    for (const node of this.#nodes.values()) this.#watch(node);
  }

  #dropLink(link: Link, reason: 'disconnected' | 'protocol-error'): void {
    link.node.link = undefined;
    link.catalogue.disconnect();
    for (const channel of link.channels.values()) {
      if (channel.lease) this.#suspend(channel.lease);
      if (channel.parked?.link === link) channel.parked = undefined;
      if (channel.mapping?.link === link) {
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
    // S2 / Review #6: active hard timebox expiry closes browsers and releases all leases in <= 1 s.
    // Trunk links are not dropped here: the trunk adapter owns that single
    // close path (the `hard-expired` notice, then 1008). Dropping the link
    // from this timer — or from the 1 s sweep below — raced it and closed
    // the socket with 1000 and no notice.
    if (this.#v1ExpiresAtMs !== undefined && now >= this.#v1ExpiresAtMs) {
      for (const browser of [...this.#browsers.values()]) this.#endBrowser(browser);
      return;
    }
    for (const browser of [...this.#browsers.values()]) {
      if (browser.session.expiresAt <= now) {
        this.#endBrowser(browser);
        continue;
      }
      const grantExpired = browser.controlGrant !== undefined && browser.controlGrant.expiresAtMs <= now;
      if (grantExpired) {
        browser.controlGrant = undefined;
        this.#publishConnState(browser);
      }
      for (const channel of [...browser.channels.values()]) {
        if (channel.acquireUntil !== undefined && channel.acquireUntil <= now && channel.mapping) {
          this.#dropLink(channel.mapping.link, 'protocol-error');
        }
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
    for (const browser of this.#browsers.values()) {
      next = Math.min(next, browser.session.expiresAt, browser.controlGrant?.expiresAtMs ?? Infinity);
      for (const channel of browser.channels.values()) {
        next = Math.min(
          next,
          channel.acquireUntil ?? Infinity,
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
    // The workstation says its name and each summary again after its next `watch.start`, and the list of the next
    // watch is checked again: no check of this one, even one that answers later, holds for it (review r3 B8).
    this.#forgetWatch(link);
    if (this.#sendTrunk(link, { t: watching ? 'watch.start' : 'watch.stop', ch: 1 }) && watching) {
      this.#grantCatalogue(link);
    }
  }

  /** What a watch said and had checked: none of it holds for the next watch, nor after a failed list. */
  #forgetWatch(link: Link): void {
    link.notices = undefined;
    link.approved = undefined;
    link.listed = undefined;
    link.node.verifySeq = (link.node.verifySeq ?? 0) + 1;
  }

  /** A notice of a retired watch or list changes nothing. */
  #noticesOf(link: Link): Notices {
    const notices: Notices = link.notices ?? new Notices(link.node.attachment, this.#clock, () => {
      if (link.notices === notices) this.#notice(link);
    });
    return link.notices = notices;
  }

  /** Only what is said beside the rows changed: no share is compared or revoked here. */
  #notice(link: Link): void {
    const node = link.node;
    if (node.link !== link || !link.catalogueReady) return;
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
    node.verifiedSlice = undefined;
    link.catalogueReady = false;
    // Nothing proves that what was said or checked before still holds: the workstation says it again (FL3 rejected).
    this.#forgetWatch(link);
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
   * Rows 12–13: relay one terminal `err` to the browser channel that opened it and
   * free that channel only. The workstation code is mapped onto the browser's
   * closed vocabulary — an unknown code never reaches the page verbatim.
   */
  #trunkError(channel: Channel, record: Err): void {
    this.#audit.record('terminal-error', 1, {
      nodeId: channel.node.attachment.nodeId,
      sid: channel.sid,
      reason: record.code,
      connectionId: channel.browser.id,
    });
    this.#sendChannel(channel, {
      t: 'err',
      ch: channel.ch,
      code: browserErrorCode(record.code),
      retryable: record.retryable,
    });
    this.#remove(channel);
  }

  #fromCatalogue(link: Link, record: CatalogueRecord, bytes?: number): void {
    if (bytes === undefined || !ordinal(bytes, 1) || !link.credit.canSend(bytes)) return this.#dropLink(link, 'protocol-error');
    const result = link.catalogue.receive(record, bytes);
    if (result.kind === 'protocol-error') return this.#dropLink(link, 'protocol-error');
    link.credit.sent(bytes);
    if (link.watching) this.#grantCatalogue(link);
    if (result.kind === 'published' && link.watching) {
      if (result.omissionChanged !== undefined) this.#audit.record('catalogue-omitted', result.omissionChanged);
      link.catalogueReady = true;
      this.#broadcastCatalogue(link.node);
    }
  }

  #broadcastCatalogue(node: Node): void {
    const link = node.link;
    // What this list ended stops now, not once the workspaces are checked.
    if (link?.catalogueReady) {
      const rows = this.#readModel.read(node.attachment)?.rows ?? [];
      const listed = new Set(rows.map(({ sid }) => sid));
      // A session that leaves the list loses now what was said and checked of it: if it comes back, it is checked
      // and said again before anything beyond its row (review r3 M15). One said before its first row waits for it.
      for (const sid of link.listed ?? []) {
        if (listed.has(sid)) continue;
        link.approved?.delete(sid);
        link.notices?.forget(sid);
      }
      link.listed = listed;
      link.notices?.retire(rows);
      this.#compactUnshared(node);
      this.#retireChats(node);
    }
    if (this.#verifyWorkspace && link?.catalogueReady) {
      const raw = this.#readModel.read(node.attachment);
      if (!raw) return;
      const seq = (node.verifySeq ?? 0) + 1;
      node.verifySeq = seq;
      void this.#verifySlice(node, link, raw, seq);
      return;
    }
    this.#commitCatalogue(node, node.link?.catalogueReady ? this.#readModel.read(node.attachment) : undefined);
  }

  /** Null on an error or past the deadline. A later answer is discarded. */
  #answerInTime<T>(ask: () => Promise<T | null>): Promise<T | null> {
    return new Promise((resolve) => {
      const cancel = this.#clock.schedule(workspaceDeadlineMs, () => resolve(null));
      void Promise.resolve().then(ask).catch(() => null).then((answer) => { cancel(); resolve(answer); });
    });
  }

  async #verifySlice(node: Node, link: Link, raw: CatalogueSlice, seq: number): Promise<void> {
    const verify = this.#verifyWorkspace!;
    const { userId, tenantId } = node.attachment;
    const cache = new Map<string, Promise<VerifiedWorkspace | null>>();
    const lookup = (workspaceId: string) => {
      let pending = cache.get(workspaceId);
      if (!pending) {
        pending = this.#answerInTime(() => verify({ userId, tenantId, workspaceId }));
        cache.set(workspaceId, pending);
      }
      return pending;
    };
    let personal: Promise<string | null> | undefined;
    const verified: CatalogueRow[] = [];
    let refused = 0;
    for (const row of raw.rows) {
      // Only a row that names no workspace at all is personal. An id that is
      // present but empty, malformed or unknown is refused, never reassigned.
      if (row.workspaceId === undefined) {
        personal ??= this.#answerInTime(async () => await this.#personalWorkspace?.(node.attachment) ?? null);
        const workspaceId = await personal;
        if (workspaceId) verified.push(Object.freeze({ ...row, workspaceId }));
        else refused++;
        continue;
      }
      const ws = row.workspaceId ? await lookup(row.workspaceId) : null;
      if (!ws || ws.workspaceId !== row.workspaceId) {
        refused++;
        continue;
      }
      verified.push(Object.freeze({ ...row, workspaceId: ws.workspaceId, workspaceName: ws.name }));
    }
    if (node.link !== link || !link.catalogueReady || node.verifySeq !== seq) return;
    if (refused > 0) this.#audit.record('catalogue-omitted', refused, { nodeId: node.attachment.nodeId, reason: 'workspace-refused' });
    const slice = Object.freeze({ rows: Object.freeze(verified), truncatedRows: raw.truncatedRows + refused });
    node.verifiedSlice = slice;
    link.approved = new Map();
    for (const row of raw.rows) if (!link.approved.has(row.sid)) link.approved.set(row.sid, row);
    this.#commitCatalogue(node, slice);
  }

  #commitCatalogue(node: Node, slice: CatalogueSlice | undefined): void {
    node.revision = ++this.#catalogueRevision;
    // §4.3.4 / SAT-19: a `cat.delta` removal (e.g. `h2a remote off <sid>`)
    // closes the browser subscriptions and revokes the lease at once. An
    // offline slice (link dropped) is not a removal: the row goes offline, it
    // is not revoked.
    if (node.link?.catalogueReady) {
      const sids = new Set((slice?.rows ?? []).map((row) => row.sid));
      for (const removed of node.lastSids ?? []) {
        if (sids.has(removed)) continue;
        this.revokeShare(removed);
        node.link?.notices?.forget(removed);
      }
      node.lastSids = sids;
      this.#compactUnshared(node);
      this.#retireChats(node);
    }
    for (const browser of this.#browsers.values()) {
      if (sameScope(browser.session, node.attachment)) this.#publish(browser);
    }
  }

  #retireChats(node: Node): void {
    for (const channel of node.channels) {
      const chat = channel.mapping?.chat;
      if (!chat?.watch || this.#chatLive(channel, chat.view)) continue;
      // The reason stays with the view, whatever happens next to its terminal (review r2 m5).
      if (!this.#readable(node, channel.sid, chat.view)) this.#lostShare.add(chat.view);
      chat.watch.close('closed');
    }
  }

  #grantCatalogue(link: Link): void {
    const credit = link.credit.grant(1, windowRecords, windowBytes);
    if (credit) this.#sendTrunk(link, credit);
  }

  #publish(browser: Browser): void {
    if (!browser.socket) return;
    // MAJOR-1 (§4.3.9 restricted mode): a fenced broker serves `conn.state`
    // and the `ctl.recover` exchange only — no catalogue.
    if (!this.#base(browser).ok) return;
    const entries = [];
    for (const node of this.#nodes.values()) {
      if (!node.revision || !sameScope(browser.session, node.attachment)) continue;
      const link = node.link;
      // A dropped link is marked offline until the first list of the next one; a link up
      // with a failed catalogue clears the rows without proposing a reconnect `up`.
      // Until a list of this link and watch is checked, the page keeps what it had, offline after a cut: the
      // list checked for the previous link or watch is not said again online (review r3 M14).
      const slice = node.link?.catalogueReady ? (this.#verifyWorkspace && !node.link.approved ? undefined : this.#visibleSlice(node.attachment))
        : node.link?.catalogueReady === false ? emptyCatalogue
        : offlineCatalogue;
      if (!slice) continue;
      const notices = link?.catalogueReady ? link.notices : undefined;
      const readable = (row: CatalogueRow) => this.#readable(node, row.sid, row);
      // A list that waits for room says, as each record goes, only what the same watch of the same link says.
      const said = () => notices && node.link === link && link?.notices === notices && link.catalogueReady ? notices : undefined;
      entries.push({
        nodeId: node.attachment.nodeId, revision: node.revision,
        slice: notices?.beside(slice, readable, this.#readModel.read(node.attachment)) ?? slice,
        // A link that went meanwhile is offline at the end of its list, as its next list says (review r2 M12).
        shape: (record: CatalogueRecord) => shapeCatalogue(record, slice.offline === true || node.link !== link, said(), readable),
      });
    }
    const write = (record: CatalogueRecord) => this.#sendBrowser(browser, record);
    const nextSequence = () => browser.sent + 1;
    if (!browser.catalogue.publish(entries, write, nextSequence) && browser.socket) {
      this.#dropBrowser(browser, 'protocol-error');
    }
  }
}
