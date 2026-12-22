import {
  isActiveBlockage,
  type H2ABlockage
} from "../../blockage.js";
import {
  H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS,
  H2A_SESSION_NOTIFICATION_TOPICS,
  type H2ASession,
  type H2ASessionNotificationTopic
} from "../../session.js";

import { listBlockages } from "../blockage/registry.js";
import { withoutLockOwnership, withRequestLockBudget } from "../handover/mutation.js";
import { digest } from "../handover/wire.js";
import { listPresence } from "../local-files/presence.js";
import type { LocalStore } from "../local-files/store.js";
import type { McpIdentityStatus } from "./identity-state.js";
import type { SessionRegistry } from "./sessions.js";

/** JSON-RPC notification (no id, no response) emitted on push. */
export interface McpPushNotification {
  jsonrpc: "2.0";
  method: "notifications/h2a";
  params: {
    topic: H2ASessionNotificationTopic;
    sessionId: string;
    data: Record<string, unknown>;
  };
}

/**
 * L1: a sink may return a receipt so the dispatcher advances a session's
 * snapshot ONLY after the notification left bounded (or its intact bytes were
 * persisted). `void`/`undefined` is treated as accepted, keeping existing mock
 * sinks working. When a push is not accepted (persistence impossible), the
 * session's snapshot is NOT advanced, so the diff is retried next tick — no ACK
 * of a purely-ephemeral event is fabricated.
 */
export type NotificationReceipt = { readonly accepted: boolean; readonly delivered?: boolean } | void;

export type NotificationSink = (notification: McpPushNotification, sequence?: number) => NotificationReceipt;

interface InboxSnapshot {
  /** Set of envelope ids seen in this session's inbox at last scan. */
  envelopeIds: Set<string>;
}

interface NegotiationSnapshot {
  /** Number of journal entries observed at last scan. */
  count: number;
  lastHash?: string;
}

interface SessionDiffState {
  /** Peer presence (sessionId set) observed at last scan, minus self. */
  peers: Set<string>;
  inbox: InboxSnapshot;
  /** Per-negotiation journal-length snapshots. */
  negotiations: Map<string, NegotiationSnapshot>;
  /** Instances seen with an active in-scope blockage (minus self) at last scan. */
  blocked: Set<string>;
}

function isInterestedIn(
  session: H2ASession,
  topic: H2ASessionNotificationTopic
): boolean {
  return session.subscribedTopics.includes(topic);
}

function readInboxIds(store: LocalStore, instance: string, retained = false): string[] | undefined {
  try {
    if (retained) return store.readInbox(instance).map(e => e.id);
    return [...store.scanInboxGroups(instance).keys()].sort();
  } catch {
    return undefined;
  }
}

function readJournalTail(store: LocalStore, negotiationId: string): NegotiationSnapshot | { readonly error: unknown } {
  try {
    // NOTIFY-TAIL-01 (#1014): bounded stamp-cached tail (count + last only);
    // a failed read still surfaces as { error } so callers preserve baselines.
    const journal = store.readNegotiationJournalTail(negotiationId);
    return { count: journal.count, lastHash: digest(journal.last ?? null) };
  } catch (error) {
    return { error };
  }
}

function emptyDiffState(): SessionDiffState {
  return {
    peers: new Set(),
    inbox: { envelopeIds: new Set() },
    negotiations: new Map(),
    blocked: new Set()
  };
}

/** One immutable scan of the shared state: presence, blockages, inboxes, journals. */
export interface NotificationSnapshot {
  readonly observedAt: number;
  readonly peers: readonly H2ASession[];
  readonly blockages: readonly H2ABlockage[];
  readonly inboxIds: ReadonlyMap<string, readonly string[] | undefined>;
  readonly journals: ReadonlyMap<string, NegotiationSnapshot | { readonly error: unknown }>;
}
export type NotificationSnapshotConsumer = {
  readonly followedSessions: readonly H2ASession[];
  observeInbox?(snapshot?: Pick<NotificationSnapshot, "inboxIds" | "observedAt">): void;
  tick(): void;
  reportError?(error: unknown): void;
};
export type NotificationSnapshotSource = {
  readonly store: LocalStore; readonly root: string;
  scanFreshPeers(now: number): readonly H2ASession[]; now?(): number;
};

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== "object" || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Map) {
    value.forEach((v, k) => { deepFreeze(k, seen); deepFreeze(v, seen); });
    const ro = () => { throw new TypeError("NotificationSnapshot is immutable"); };
    Object.assign(value, { set: ro, delete: ro, clear: ro });
  } else (Array.isArray(value) ? value : Object.values(value)).forEach((v) => deepFreeze(v, seen));
  return Object.freeze(value);
}

function scanNotificationSnapshot(source: NotificationSnapshotSource,
  plan: { instances: Set<string>; negotiations: Set<string> }, now: number): NotificationSnapshot {
  const inboxIds = new Map([...plan.instances].map((i) => [i, readInboxIds(source.store, i)]));
  const journals = new Map([...plan.negotiations].map((id) => [id, readJournalTail(source.store, id)]));
  return deepFreeze({ observedAt: now, peers: structuredClone(source.scanFreshPeers(now)),
    blockages: structuredClone(listBlockages(source.root).filter(isActiveBlockage)), inboxIds, journals });
}

/** Central's ONE scan per cadence; `publishing` prevents overlap and `pendingRetry` preserves retries. */
export class NotificationSnapshotPoller {
  private readonly subscribers = new Set<NotificationSnapshotConsumer>();
  private readonly pendingRetry = new Set<NotificationSnapshotConsumer>();
  current?: NotificationSnapshot;
  publishing = false;

  constructor(private readonly source: NotificationSnapshotSource, private readonly intervalMs: number) {}

  subscribe(consumer: NotificationSnapshotConsumer): () => void {
    this.subscribers.add(consumer);
    return () => { this.subscribers.delete(consumer); this.pendingRetry.delete(consumer); };
  }

  poll(cadenceMs: number = this.intervalMs): void {
    if (this.publishing) return;
    const now = this.source.now?.() ?? Date.now();
    const fresh = Boolean(this.current && now - this.current.observedAt < cadenceMs);
    if (fresh && this.pendingRetry.size === 0) return;
    this.publishing = true;
    try {
      if (!fresh) {
        try { this.current = scanNotificationSnapshot(this.source, this.plan(), now); }
        catch (error) { this.subscribers.forEach(c => c.observeInbox?.()); throw error; }
        this.pendingRetry.clear();
        this.subscribers.forEach(c => c.observeInbox?.(this.current));
      }
      for (const consumer of [...(fresh ? this.pendingRetry : this.subscribers)]) {
        if (!this.subscribers.has(consumer)) continue;
        try { consumer.tick(); this.pendingRetry.delete(consumer); }
        catch (error) { this.pendingRetry.add(consumer); try { consumer.reportError?.(error); } catch { /* diagnostic only */ } }
      }
    } finally { this.publishing = false; }
  }

  private plan() {
    const instances = new Set<string>(), negotiations = new Set<string>();
    this.subscribers.forEach((c) => c.followedSessions.forEach((s) => {
      if (isInterestedIn(s, "inbox.envelope_arrived")) instances.add(s.instance);
      if (isInterestedIn(s, "negotiation.event_appended")) s.interests.negotiations.forEach((id) => negotiations.add(id));
    }));
    return { instances, negotiations };
  }
}

const sharedPollers = new WeakMap<object, NotificationSnapshotPoller>();

/** The central's ONE poller per shared store (central-owned presence, independent of attachments). */
export function sharedNotificationPoller(store: LocalStore,
  intervalMs = H2A_SESSION_DEFAULT_HEARTBEAT_INTERVAL_MS, root = store.paths.root): NotificationSnapshotPoller {
  const existing = sharedPollers.get(store);
  if (existing) return existing;
  const parsed = Number.parseInt(process.env.H2A_SESSION_EXPIRY_MS ?? "", 10);
  const expiryMs = Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  const created = new NotificationSnapshotPoller({
    store, root, scanFreshPeers: (now) => listPresence(root, { now, sweep: false, ...(expiryMs ? { expiryMs } : {}) })
  }, intervalMs);
  sharedPollers.set(store, created);
  return created;
}

/** CB01-05 (Q1): delivered payloads evicted to tombstones, 24h / 4096 cap. */
const DELIVERED_TOMBSTONE_LIMIT = 4096;
const DELIVERED_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;
const TRUNCATION_LIMIT = 4096;

interface DeliveredTombstone {
  key: string;
  sequence: number;
  deliveredAt: number;
}

/**
 * Owns the per-session diff snapshots and the periodic scan that turns
 * filesystem changes into pushed JSON-RPC notifications. One dispatcher per
 * `mcp-serve` process; the SessionRegistry tells it which sessions to follow
 * and the LocalStore provides the read side.
 */
export class NotificationDispatcher {
  private readonly snapshots = new Map<string, SessionDiffState>();
  private readonly produced = new Map<string, { key: string; sequence: number; notification: McpPushNotification; delivered: boolean; applicationAcknowledged: false }>();
  private producedSequence = 0;
  private deliveredSequence = 0;
  private readonly producedBySequence = new Map<number, string>();
  private readonly tombstones = new Map<string, DeliveredTombstone>();
  private readonly tombstoneBySequence = new Map<number, string>();
  private readonly truncations: Array<{
    negotiationId: string; previousCount: number; count: number; lastHash: string; recordedAt: number;
  }> = [];
  private timer?: ReturnType<typeof setInterval>;
  private shared?: NotificationSnapshotPoller;
  private detachShared?: () => void;

  constructor(
    private readonly registry: SessionRegistry,
    private readonly store: LocalStore,
    private readonly root: string,
    private sink: NotificationSink | undefined,
    private readonly intervalMs: number,
    private readonly onError?: (error: unknown) => void,
    private readonly identity?: () => McpIdentityStatus
  ) {}

  private observed?: { key: string; at: number; pending: number };
  private bindingKey(status: McpIdentityStatus) {
    if (status.state !== "identity_ready") return;
    const { instance, sessionId, attemptId } = status;
    const session = this.registry.list().find(s => s.sessionId === sessionId && s.instance === instance);
    if (session?.state === "live" && isInterestedIn(session, "inbox.envelope_arrived"))
      return JSON.stringify([this.root, instance, sessionId, attemptId, this.store.inboxRevision(instance)]);
  }

  observeInbox(snapshot?: Pick<NotificationSnapshot, "inboxIds" | "observedAt">): void {
    this.observed = undefined;
    const status = this.identity?.();
    if (!snapshot || status?.state !== "identity_ready") return;
    const key = this.bindingKey(status), ids = snapshot.inboxIds.get(status.instance);
    if (key && ids) this.observed = { key, at: snapshot.observedAt, pending: ids.length };
  }

  inbox(status: McpIdentityStatus) {
    const cached = this.observed;
    const age = cached ? Date.now() - cached.at : Infinity;
    if (cached && age >= 0 && age <= 2 * this.intervalMs && cached.key === this.bindingKey(status))
      return { pending: cached.pending, asOf: new Date(cached.at).toISOString() };
    this.observed = undefined;
    return { pending: null, asOf: null };
  }

  setSink(sink: NotificationSink | undefined): void {
    this.sink = sink;
  }

  onInboxPoll?: (id: string, ids: readonly string[], failed: boolean) => void;

  /**
   * EVO-1 wake hook (bug #3): invoked once per tick, per own session that saw
   * new inbox envelopes. mcp-serve wires this to the inbox-wake handler so an
   * idle host is woken on arrival. Non-breaking (optional).
   */
  private onInboxArrival?: (instance: string) => void;
  setOnInboxArrival(cb: ((instance: string) => void) | undefined): void {
    this.onInboxArrival = cb;
  }

  /** NOTIFY-POLL-01: consume the central's ONE shared scan, not a per-attachment one. */
  useSharedPoller(poller: NotificationSnapshotPoller): void { this.shared = poller; this.detachShared ??= poller.subscribe(this); }
  get followedSessions(): readonly H2ASession[] { return this.registry.list(); }
  reportError(error: unknown): void { this.onError?.(error); }

  start(): void {
    if (this.timer) return;
    // R2-04 / #922: never capture an ambient lockOwnership or requestLockBudget ALS context in the interval timer.
    withoutLockOwnership(() => withRequestLockBudget(undefined, () => {
      this.timer = setInterval(() => {
        try {
          this.tick();
        } catch (error) {
          // A scan or sink failure must not kill the MCP or its heartbeats.
          // Unadvanced snapshots are retried on the next scheduled tick.
          try { this.onError?.(error); } catch { /* diagnostic only */ }
        }
      }, this.intervalMs);
      this.timer.unref?.();
    }));
    this.detachShared ??= this.shared?.subscribe(this);
  }

  stop(): void {
    this.observed = undefined;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined; this.detachShared?.(); this.detachShared = undefined;
  }

  /** CB01-05: drop expired/over-cap tombstones and truncations, oldest first. */
  private pruneRetention(now: number = Date.now()): void {
    while (this.tombstones.size > 0) {
      const oldest = this.tombstones.values().next().value as DeliveredTombstone;
      if (this.tombstones.size <= DELIVERED_TOMBSTONE_LIMIT) {
        if (now - oldest.deliveredAt <= DELIVERED_TOMBSTONE_TTL_MS) break;
      }
      this.tombstones.delete(oldest.key);
      this.tombstoneBySequence.delete(oldest.sequence);
    }
    const excess = Math.max(0, this.truncations.length - TRUNCATION_LIMIT);
    let expired = 0;
    while (expired < this.truncations.length
      && now - this.truncations[expired].recordedAt > DELIVERED_TOMBSTONE_TTL_MS) {
      expired++;
    }
    const dropCount = Math.max(excess, expired);
    if (dropCount > 0) this.truncations.splice(0, dropCount);
  }

  /** Transport delivery never asserts that the host CLI consumed the event. */
  markDelivered(sequence: number): void {
    if (this.tombstoneBySequence.has(sequence)) return;
    const key = this.producedBySequence.get(sequence);
    if (key === undefined) {
      if (Number.isInteger(sequence) && sequence >= 1 && sequence <= this.producedSequence) return;
      throw new Error('notification_sequence_unknown');
    }
    this.produced.delete(key);
    this.producedBySequence.delete(sequence);
    const tombstone: DeliveredTombstone = { key, sequence, deliveredAt: Date.now() };
    this.tombstones.set(key, tombstone);
    this.tombstoneBySequence.set(sequence, key);
    while (this.deliveredSequence < this.producedSequence
      && !this.producedBySequence.has(this.deliveredSequence + 1)) {
      this.deliveredSequence++;
    }
    this.pruneRetention();
  }

  checkpointState() {
    this.pruneRetention();
    const outstanding = [...this.produced.values()].map((v) => ({ ...v }));
    const delivered = [...this.tombstones.values()].map((t) => ({
      key: t.key, sequence: t.sequence, delivered: true, applicationAcknowledged: false, deliveredAt: t.deliveredAt
    }));
    const notifications = [...outstanding, ...delivered].sort((a, b) => a.sequence - b.sequence);
    return {
      producedSequence: this.producedSequence, deliveredSequence: this.deliveredSequence,
      notifications, truncation: [...this.truncations],
      snapshots: [...this.snapshots].map(([sessionId, state]) => ({ sessionId,
        observedPeers: [...state.peers], observedInbox: [...state.inbox.envelopeIds],
        negotiations: [...state.negotiations].map(([negotiationId, v]) => ({ negotiationId, ...v })), blockages: [...state.blocked] }))
    };
  }

  /**
   * Compute and emit one round of diffs. Pulled into a public method so
   * tests can drive the dispatch deterministically without a timer.
   */
  tick(cadenceMs?: number): void {
    // Ask for the central's one shared scan; the poller drives this tick back.
    if (this.shared && !this.shared.publishing) { this.shared.poll(cadenceMs ?? this.intervalMs); return; }
    const snapshot = this.shared?.publishing ? this.shared.current : undefined;
    const retained = !this.shared && this.registry.retainedInbox?.();
    const ownSessions = this.registry.list();
    const standalone = new Map<string, string[] | undefined>();
    const inboxes = snapshot?.inboxIds ?? standalone;
    if (!snapshot) {
      const observedAt = Date.now();
      const instances = new Set(ownSessions.filter(s => isInterestedIn(s, "inbox.envelope_arrived")).map(s => s.instance));
      for (const instance of instances) standalone.set(instance, readInboxIds(this.store, instance));
      this.observeInbox({ inboxIds: inboxes, observedAt });
      if (this.sink && retained && (inboxes.has(retained) ? inboxes.get(retained) : readInboxIds(this.store, retained, true))?.length)
        this.onInboxArrival?.(retained);
    }
    if (!this.sink || ownSessions.length === 0) return;

    // Peer set: everyone in presence files, fresh according to the
    // registry's TTL (so test configurations with short expiry behave
    // correctly), regardless of which process wrote the file.
    const freshPeers = snapshot?.peers ?? this.registry.scanFresh(Date.now(), { sweep: false });
    const peerIds = new Set(freshPeers.map((s) => s.sessionId));

    // Active blockages, computed once per tick (EVO-3, DEC-092). Per session we
    // filter to its scopes and exclude its own blockage.
    const activeBlockages = snapshot?.blockages ?? listBlockages(this.root).filter(isActiveBlockage);

    for (const session of ownSessions) {
      const prev = this.snapshots.get(session.sessionId) ?? emptyDiffState();
      // Include unadvanced baselines in a checkpoint after a failed delivery.
      if (!this.snapshots.has(session.sessionId)) this.snapshots.set(session.sessionId, prev);
      // L1: a session's snapshot advances only if EVERY emitted diff was accepted
      // (bounded/persisted). One unaccepted push holds the whole session snapshot
      // so the diffs are retried next tick — an at-least-once guarantee that never
      // fabricates an ACK for a dropped ephemeral notification.
      let accepted = true;

      // 1. Presence join/leave (excluding self)
      const others = new Set(
        [...peerIds].filter((sid) => sid !== session.sessionId)
      );
      if (isInterestedIn(session, "presence.peer_joined")) {
        for (const sid of others) {
          if (!prev.peers.has(sid)) {
            const peer = freshPeers.find((p) => p.sessionId === sid);
            if (peer) {
              accepted = this.push(session.sessionId, "presence.peer_joined", {
                peer: {
                  sessionId: peer.sessionId,
                  instance: peer.instance,
                  host: peer.host,
                  interests: deepFreeze(structuredClone(peer.interests ?? { scopes: [], negotiations: [] }))
                }
              }) && accepted;
            }
          }
        }
      }
      if (isInterestedIn(session, "presence.peer_left")) {
        for (const sid of prev.peers) {
          if (!others.has(sid)) {
            accepted = this.push(session.sessionId, "presence.peer_left", {
              peer: { sessionId: sid }
            }) && accepted;
          }
        }
      }

      // 2. Inbox arrivals
      const interested = isInterestedIn(session, "inbox.envelope_arrived");
      const inboxIds = interested ? inboxes.get(session.instance) : [];
      if (interested) this.onInboxPoll?.(session.sessionId, inboxIds ?? [], inboxIds === undefined);
      if (inboxIds?.length) {
        for (const envelopeId of inboxIds) {
          if (!prev.inbox.envelopeIds.has(envelopeId)) {
            accepted = this.push(session.sessionId, "inbox.envelope_arrived", {
              instance: session.instance,
              envelopeId
            }) && accepted;
          }
        }
        // EVO-1 wake (bug #3): nudge the host every tick while the inbox is
        // NON-EMPTY (not just on a fresh arrival). The inbox-wake handler dedups
        // via its own `seen`, so this is a no-op once a wake has landed — but it
        // is what RETRIES a wake that was DEFERRED (driver returned false because
        // a human was typing in the pane) until it can land without clobbering.
        this.onInboxArrival?.(session.instance);
      }

      // 3. Negotiation event arrivals (only on negotiations the session follows)
      const negotiationSnap = new Map<string, NegotiationSnapshot>();
      if (isInterestedIn(session, "negotiation.event_appended")) {
        for (const negotiationId of session.interests.negotiations) {
          const tail = snapshot?.journals.get(negotiationId) ?? readJournalTail(this.store, negotiationId);
          if ("error" in tail) {
            const prevEntry = prev.negotiations.get(negotiationId);
            if (prevEntry) negotiationSnap.set(negotiationId, prevEntry);
            try { this.onError?.(tail.error); } catch { /* diagnostic only */ }
            continue;
          }
          const count = tail.count;
          const lastHash = tail.lastHash ?? digest(null);
          const prevCount =
            prev.negotiations.get(negotiationId)?.count ?? 0;
          const previousHash = prev.negotiations.get(negotiationId)?.lastHash;
          const truncated = count < prevCount || (count === prevCount && previousHash !== undefined && lastHash !== previousHash);
          if (truncated) this.pruneRetention();
          if (truncated && !this.truncations.some(v => v.negotiationId === negotiationId && v.count === count && v.lastHash === lastHash)) {
            this.truncations.push({ negotiationId, previousCount: prevCount, count, lastHash, recordedAt: Date.now() });
            this.pruneRetention();
          }
          if (count > prevCount || truncated) {
            accepted = this.push(session.sessionId, "negotiation.event_appended", {
              negotiationId,
              newEntries: truncated ? count : count - prevCount,
              totalEntries: count, lastHash, ...(truncated ? { truncated: true } : {})
            }) && accepted;
          }
          negotiationSnap.set(negotiationId, { count, lastHash });
        }
      }

      // 4. Peer blockages in this session's scope (EVO-3). Notify of a peer's
      // active blockage (peer.blocked) and of its clearing (peer.unblocked).
      const inScope = activeBlockages.filter(
        (b) =>
          b.instance !== session.instance &&
          session.interests.scopes.includes(b.scope)
      );
      const blockedNow = new Set(inScope.map((b) => b.instance));
      if (isInterestedIn(session, "peer.blocked")) {
        for (const b of inScope) {
          if (!prev.blocked.has(b.instance)) {
            accepted = this.push(session.sessionId, "peer.blocked", {
              instance: b.instance,
              scope: b.scope,
              reason: b.reason,
              ...(b.needs ? { needs: b.needs } : {})
            }) && accepted;
          }
        }
      }
      if (isInterestedIn(session, "peer.unblocked")) {
        for (const instance of prev.blocked) {
          if (!blockedNow.has(instance)) {
            accepted = this.push(session.sessionId, "peer.unblocked", { instance }) && accepted;
          }
        }
      }

      if (accepted) {
        this.snapshots.set(session.sessionId, {
          peers: others,
          inbox: inboxIds ? { envelopeIds: new Set(inboxIds) } : prev.inbox,
          negotiations: negotiationSnap,
          blocked: blockedNow
        });
      }
      // else: keep the previous snapshot so the unaccepted diffs are retried.
    }
  }

  /** Emit one notification; returns whether the sink accepted it (see NotificationReceipt). */
  private push(
    sessionId: string,
    topic: H2ASessionNotificationTopic,
    data: Record<string, unknown>
  ): boolean {
    if (!this.sink) return true;
    if (!H2A_SESSION_NOTIFICATION_TOPICS.includes(topic)) return true;
    const notification: McpPushNotification = {
      jsonrpc: "2.0",
      method: "notifications/h2a",
      params: { topic, sessionId, data }
    };
    // Canonicalize the JSON-RPC wire form; optional presence fields may be undefined.
    const key = digest(JSON.parse(JSON.stringify(notification)));
    this.pruneRetention();
    let produced = this.produced.get(key);
    let sequence: number;
    if (produced) {
      sequence = produced.sequence;
    } else {
      const tombstone = this.tombstones.get(key);
      if (tombstone && Date.now() - tombstone.deliveredAt <= DELIVERED_TOMBSTONE_TTL_MS) {
        sequence = tombstone.sequence;
      } else {
        if (tombstone) {
          this.tombstones.delete(tombstone.key);
          this.tombstoneBySequence.delete(tombstone.sequence);
        }
        sequence = ++this.producedSequence;
        produced = { key, sequence, notification, delivered: false, applicationAcknowledged: false };
        this.produced.set(key, produced);
        this.producedBySequence.set(sequence, key);
      }
    }
    const receipt = this.sink(notification, sequence);
    if (receipt && receipt.delivered === true) this.markDelivered(sequence);
    // Accepted unless the sink explicitly returns `{ accepted: false }`. A sink
    // that returns void, or any other value (e.g. a legacy `array.push` count),
    // is treated as accepted so existing sinks keep advancing the snapshot.
    return !(
      receipt !== null &&
      typeof receipt === "object" &&
      "accepted" in receipt &&
      (receipt as { accepted?: unknown }).accepted === false
    );
  }
}
