import { ChatViews } from '../chat/views.ts';
import { createCommands } from '../chat/commands.ts';
import { deliveries } from '../chat/delivery.ts';
import { VolatileCommands } from '../chat/reservations.ts';
import type { ChatView } from '../broker/broker.ts';
import type { ChatFeed } from '../chat/feed.ts';
import { OlderTurns } from '../chat/history.ts';
import type { OlderPage, OlderRefusal } from '../chat/history.ts';
import type { BrokerAudit } from '../audit/broker.ts';
import { RemoteBroker } from '../broker/broker.ts';
import { isShareRevision } from '../broker/notices.ts';
import type { PersonalWorkspaceResolver, RecoveryChallenge, WorkspaceVerifier } from '../broker/broker.ts';
import { systemClock } from '../broker/protocol.ts';
import type {
  BrowserFrame, BrowserRecord, BrowserSession, BrokerClock, BrokerSocket, TrunkFrame, TrunkRecord,
} from '../broker/protocol.ts';
import type { RedeemResult } from '../auth/step-up-start.ts';
import type { CatalogueAttachment } from '../catalogue/read-model.ts';
import { remoteMounts } from '../ports/remote.ts';
import type { SiteLoginPort, StepUpGatePort, TrunkUpgradePort } from '../ports/remote.ts';
import type { ControlStateStore } from './control-state-store.ts';

const browserPath = '/ws/v1';

export interface BrowserConnection {
  // The upgrade adapter returns this opaque reconnect ID to the browser.
  readonly connectionId: string;
  receive(record: BrowserRecord): void;
  disconnect(): void;
}
export type BrowserUpgrade = (
  request: Request, socket: BrokerSocket<BrowserFrame>, previousConnectionId?: string,
) => Promise<BrowserConnection | undefined>;

// A transport that can still refuse HTTP before the handshake resolves this once.
export type PrepareBrowserUpgrade = (request: Request) => Promise<BrowserUpgrade | undefined>;

export interface TrunkConnection {
  // The trunk adapter owns its link-wide envelope sequencing and supplies the
  // measured JCS byte length for catalogue and structured records after wire validation.
  receive(record: TrunkRecord, encodedBytes?: number): void;
  disconnect(): void;
}
export interface TrunkServer {
  // Called only after admission and state.active, and once per link generation.
  // mayOperate is scoped to this link and re-evaluated on each acquire.
  onAdmitted(
    attachment: CatalogueAttachment, socket: BrokerSocket<TrunkFrame>, mayOperate: () => boolean,
  ): TrunkConnection | undefined;
}

interface Options<Router> {
  root: Router;
  origin: string;
  cookieName: string;
  siteLogin: SiteLoginPort<Router, BrowserSession>;
  browser: { install(path: typeof browserPath, upgrade: BrowserUpgrade, prepare: PrepareBrowserUpgrade): void };
  trunk: TrunkUpgradePort<TrunkServer>;
  audit: BrokerAudit;
  clock?: BrokerClock;
  stepUpGate?: StepUpGatePort;
  canMutate?: () => boolean | Promise<boolean>;
  durableAudit?: boolean;
  auditTimeoutMs?: number;
  termInBatchMs?: number;
  chatDiscoveryMs?: number;
  v1ExpiresAtMs?: number;
  controlState?: ControlStateStore;
  onAuditUnavailable?: () => void;
  /** §4.3.9: `false` while the broker generation is unconfirmed. */
  isGenerationConfirmed?: () => boolean;
  /** r4 §4.3.2/§4.3.9: the suspend-aware clock is currently qualified. */
  clockQualified?: () => boolean;
  /** r4 §4.3.9: the request-anchored generation-authority window is valid. */
  authorityValid?: () => boolean;
  /** r4 §4.3.9: absolute end of the current authority window, `null` when none. */
  authorityExpiresAtMs?: () => number | null;
  /** r4 §4.3.9: the predecessor barrier completed and the watermark committed. */
  barrierComplete?: () => boolean;
  /** r4 §4.3.9: the (generation, boot) identity this broker claimed. */
  brokerIdentity?: () => { readonly brokerGeneration: number; readonly bootId: string } | undefined;
  /** MINOR-2: the pinned workstation key fingerprint for predicate completeness. */
  pinnedKeyFingerprint?: string;
  /** M8: auth-hono 0.19.0 `revokeStepUpAuthorizations`, called on restrictive transitions. */
  revokeStepUpAuthorizations?: (siteSessionId: string) => void;
  /** S3 (Q3): authoritative Cluster Mesh verifier for catalogue row workspaceId. */
  verifyWorkspace?: WorkspaceVerifier;
  /** Workspace of the rows that name none, from the enrolment of their connection. */
  personalWorkspace?: PersonalWorkspaceResolver;
}

function hasSessionCookie(request: Request, name: string): boolean {
  const cookies = (request.headers.get('cookie') ?? '').split(';').map((part) => part.trim());
  const matches = cookies.filter((cookie) => cookie.split('=', 1)[0] === name);
  return matches.length === 1 && /^=[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(matches[0].slice(name.length));
}

export function createRemoteServer<Router>(options: Options<Router>) {
  const { audit, browser, cookieName, origin, root, siteLogin, trunk } = options;
  if (!/^__Host-[A-Za-z0-9_-]+$/.test(cookieName) || new URL(origin).origin !== origin || !origin.startsWith('https://')) {
    throw new Error('Invalid Remote browser upgrade configuration');
  }
  // MAJOR-7 (server item 12): a step-up gate without durable write-ahead
  // audit would expose the alternate unguarded forward path. Refuse it here
  // (and in the broker constructor) instead of silently disabling S1+S5.
  if (options.stepUpGate !== undefined && options.durableAudit !== true) {
    throw new Error('Invalid Remote server configuration: durableAudit is required with a step-up gate');
  }
  const broker = new RemoteBroker(options.clock ?? systemClock, audit, {
    stepUpGate: options.stepUpGate,
    canMutate: options.canMutate,
    durableAudit: options.durableAudit,
    auditTimeoutMs: options.auditTimeoutMs,
    termInBatchMs: options.termInBatchMs,
    chatDiscoveryMs: options.chatDiscoveryMs,
    v1ExpiresAtMs: options.v1ExpiresAtMs,
    controlState: options.controlState,
    onAuditUnavailable: options.onAuditUnavailable,
    isGenerationConfirmed: options.isGenerationConfirmed,
    clockQualified: options.clockQualified,
    authorityValid: options.authorityValid,
    authorityExpiresAtMs: options.authorityExpiresAtMs,
    barrierComplete: options.barrierComplete,
    brokerIdentity: options.brokerIdentity,
    pinnedKeyFingerprint: options.pinnedKeyFingerprint,
    revokeStepUpAuthorizations: options.revokeStepUpAuthorizations,
    verifyWorkspace: options.verifyWorkspace,
    personalWorkspace: options.personalWorkspace,
    olderPage: (view, record, bytes) => chatViews.older(view)?.receive(record, bytes),
  });
  siteLogin.mount(root, remoteMounts.siteLogin);
  const prepare: PrepareBrowserUpgrade = async (request) => {
    if (broker.isAccepting() && request.method === 'GET' && new URL(request.url).pathname === browserPath &&
        request.headers.get('origin') === origin && hasSessionCookie(request, cookieName)) {
      try {
        const session = await siteLogin.authorizeWebSocket(request);
        if (session) return async (_, socket, previousConnectionId) => {
          const connection = broker.connectBrowser(session, socket, previousConnectionId);
          if (!connection) {
            audit.record('upgrade-refused');
            socket.close('session-ended');
          }
          return connection;
        };
      } catch {
        // A port error is an upgrade refusal. It may include request data.
      }
    }
    return undefined;
  };
  browser.install(browserPath, async (request, socket, previousConnectionId) => {
    const upgrade = await prepare(request);
    if (upgrade) return upgrade(request, socket, previousConnectionId);
    audit.record('upgrade-refused');
    socket.close('session-ended');
    return undefined;
  }, prepare);
  trunk.install({ onAdmitted: (attachment, socket, mayOperate) => broker.connectTrunk(attachment, socket, mayOperate) },
    remoteMounts.trunk);
  const chatViews = new ChatViews(undefined, (view) => broker.chatBound(view));
  const clock = options.clock ?? systemClock;
  const commands = new VolatileCommands();
  return {
    submitChat: createCommands(clock, commands, broker, deliveries(clock, commands)),
    chatReceipts: (view: ChatView) => commands.receipts(view, clock.now()),
    isAccepting: () => broker.isAccepting(),
    resolveChatView: broker.resolveChatView.bind(broker),
    chatMoved: broker.chatMoved.bind(broker),
    watchChat: broker.watchChat.bind(broker),
    chatViews,
    startChat(session: BrowserSession, view: ChatView, feed: ChatFeed) {
      feed.controllerEpoch = () => broker.chatControllerEpoch(view);
      feed.older = new OlderTurns();
      const { producer, cliSeq } = feed.store.head;
      return broker.watchChat(view, {
        authorized: () => !feed.closed && broker.resolveChatView(session, view.chatViewRef, view.sid) === view,
        onEvent: event => feed.accept(event, clock.now()),
        onUnavailable: () => feed.unavailable("unsupported"),
        onClose(reason) {
          if (reason === "parked") chatViews.park(view, clock.now());
          else chatViews.remove(view);
        },
      }, producer ? { producer, afterCliSeq: cliSeq } : undefined);
    },
    /** Older turns of a live conversation, from `place`: '' for the first page, else the `before` of the last one. */
    async olderChat(view: ChatView, place: string, signal?: AbortSignal): Promise<OlderPage | OlderRefusal> {
      // The workstation reads a share of its own shape only (22 base64url characters), as a string (review r2 m4).
      if (!isShareRevision(view.shareRevision)) return 'forbidden';
      const feed = chatViews.get(view);
      const { producer, cliSeq } = feed?.store.head ?? {};
      // Only once the opening snapshot is read, up to its boundary (CM-RECORDS.md).
      if (!feed?.older || feed.reason !== 'live' || !producer || !(Number(cliSeq) >= Number(feed.capabilities?.liveBoundary))) return 'not-live';
      const answer = await feed.older.read(place, producer, (request) => broker.askOlder(view, request), clock, signal);
      // The conversation can change hands during the wait, even in the batch that brought the page.
      return chatViews.get(view) === feed && feed.reason === 'live' && feed.store.head.producer === producer ? answer : 'replaced';
    },
    /** §4.3.2: the 1 s deadline sweep, driven by the composition root. */
    sweep: () => {
      broker.sweep();
      chatViews.sweep(clock.now());
    },
    isAuditHealthy: () => broker.isAuditHealthy(),
    resetAuditHealthy: () => broker.resetAuditHealthy(),
    releaseAllLeases: () => broker.releaseAllLeases(),
    /** r4 §4.3.8/§4.3.9 M8: fence every grant, ceremony, ticket and checking reservation. */
    invalidateAuthorizations: (reason: string) => broker.invalidateAuthorizations(reason),
    killAll: () => broker.killAll(),
    logout: (id: string) => broker.logout(id),
    drain: () => broker.drain(),
    /** §4.3.4 / SAT-19: `h2a remote off <sid>` — close subscriptions, revoke the lease. */
    revokeShare: (sid: string) => broker.revokeShare(sid),
    /** §4.3.9: re-read durable state and republish `conn.state`; closes the trunk on a latch. */
    refreshConnState: () => broker.refreshConnState(),
    closeTrunk: () => broker.closeTrunk(),
    /** §2.4 phase 1/3 r4: the recovery challenge reservation exchange lives on the broker. */
    reserveRecoveryChallenge: (id: string): RecoveryChallenge | undefined => broker.reserveRecoveryChallenge(id),
    releaseRecoveryChallenge: (id: string): void => broker.releaseRecoveryChallenge(id),
    completeRecoveryChallenge: (id: string, outcome: 'consumed' | 'cancelled'): void =>
      broker.completeRecoveryChallenge(id, outcome),
    isRecoveryChallengeContended: (id: string): boolean => broker.isRecoveryChallengeContended(id),
    authorizationFence: (): number => broker.authorizationFence(),
    isConnectionLive: (connectionId: string, siteSessionId: string): boolean =>
      broker.isConnectionLive(connectionId, siteSessionId),
    redeemStartTicket: (ticket: unknown): RedeemResult => broker.redeemStartTicket(ticket),
  };
}
