import { isDeepStrictEqual } from 'node:util';
import type { ClaudeDoubt, ClaudeFinal, ClaudeState } from '#cluster-mesh/trunk';
import { systemClock, type BrokerClock } from '../broker/protocol.ts';
import { randomBytes } from 'node:crypto';
import type { Entry, ProjectionStore } from './journal.ts';
import type { ChatEvent, Fields, SourceEvent } from './projection.ts';
import type { OfferChange, Peer, Told } from './reservations.ts';

export interface Pending {
  entry: Entry;
  /** The opaque handle of this view: 24 random bytes of its own, never the native ID. */
  approvalId?: string;
  requestId?: string;
  /** The handle this view showed, held back while another view's answer may leave. Never rendered. */
  held?: string;
  /** A refusal locked this handle on the page. The current claim still fences it. */
  used?: boolean;
  /** Last expiry announced by the workstation, even when the phone's deadline is earlier. */
  until: number;
  /** The display deadline of the first card of this display ID: a refresh cannot extend it. */
  deadline: number;
}

export type Match = (metadata: Fields, producer: string) => Fields | undefined;
const qualified = 'installed-qualified';
/** The deadlines of the cards of this feed, kept after a sweep so that a refresh cannot extend one. */
const DEADLINES = 512;

const inspect: ClaudeState = { availability: 'inspect', reason: null, revision: null, expiresAtMs: null,
  current: { model: null, level: null }, choices: [] };
type ClaudeReceipt = ClaudeFinal | { orderId: string; disposition: 'pending' };
type ClaudeResult = { streamId: 'view:claude-result'; sequence: number; data: ClaudeFinal };
type ClaudeReading = {
  streamId: 'view:claude'; sequence: number;
  data: ClaudeState & { change: { ready: boolean; reason: ClaudeState['reason'] | 'not-controller' | 'stale' } };
};

export interface ClaudeViewHistory {
  readingSequence: number;
  resultSequence: number;
  receipts: Map<string, ClaudeResult | { data: ClaudeReceipt }>;
  uncertain?: boolean;
}

export class ChatFeed implements Peer {
  readonly #claudeHistory: ClaudeViewHistory;
  #claudeClock: BrokerClock = systemClock;
  #claudeEnabled = false;
  #claudeUnavailable = false;
  #claudeReading: ClaudeReading | null = null;
  #claudeSource?: ClaudeState;
  #claudeExpiry?: () => void;
  #claudeSeen = new Set<string>();
  #claudeBound = false;
  onClaudeQuery?: (invalidate?: boolean) => boolean;
  onClaudeLost?: (reason: ClaudeDoubt) => void;
  onClaudeResult?: (receipt: ClaudeFinal) => void;
  claudeControl?: () => 'busy' | 'queued' | 'not-controller' | null;

  configureClaude(clock: BrokerClock) { this.#claudeClock = clock; }

  optInClaude() {
    if (this.closed) return;
    this.#claudeEnabled = true;
    this.#queryClaude();
  }

  #queryClaude() {
    if (!this.#claudeEnabled || this.#claudeBound || this.reason !== 'live' || !this.store.head.producer) return;
    this.#claudeBound = this.onClaudeQuery?.() ?? false;
  }

  get claudeSource() { return this.#claudeSource; }

  get claudeChoice() {
    const value = this.#claudeSource;
    if (!value) return;
    if (value.availability !== 'ready') return value;
    if (value.expiresAtMs! <= this.#claudeClock.now()) return;
    return this.#claudeHistory.uncertain ? inspect : value;
  }

  claudeState(value: ClaudeState) {
    if (this.closed || !this.#claudeEnabled || !this.#claudeBound || this.reason !== 'live' ||
        !this.store.head.producer) return;
    if (isDeepStrictEqual(this.#claudeSource, value)) return;
    // A replay may neither reinstate an expired revision nor extend its lifetime.
    if (value.revision) {
      if (this.#claudeSeen.has(value.revision)) return;
      this.#claudeSeen.add(value.revision);
      if (this.#claudeSeen.size > 64) this.#claudeSeen.delete(this.#claudeSeen.values().next().value!);
    }
    this.#claudeSource = value;
    this.#claudeUnavailable = false;
    this.#claudeExpiry?.();
    this.#claudeExpiry = undefined;
    if (value.expiresAtMs && value.expiresAtMs > this.#claudeClock.now()) {
      this.#claudeExpiry = this.#claudeClock.schedule(value.expiresAtMs - this.#claudeClock.now(), () => this.refreshClaude());
    }
    this.refreshClaude();
  }

  get claudeBusy() { return !!this.onClaudeResult; }

  get claudeBlock() {
    const now = this.#claudeClock.now();
    for (const item of this.#pending.values()) if (item.deadline > now) return 'card';
    if (this.onDelivery || this.claudeBusy) return 'busy';
    return null;
  }

  refreshClaude() {
    const choice = this.claudeChoice;
    const stale = this.#claudeUnavailable || !!this.#claudeSource && !choice;
    const value = stale ? inspect : choice;
    if (!value) return;
    const epoch = this.controllerEpoch?.();
    const reason: ClaudeReading['data']['change']['reason'] = stale ? 'stale' : value.reason ?? this.claudeBlock ??
      (epoch !== undefined && this.needsFreshControl(epoch) ? 'not-controller' :
        this.claudeControl ? this.claudeControl() : epoch === undefined ? 'not-controller' : null);
    const data = { ...value, change: { ready: reason === null, reason } };
    if (isDeepStrictEqual(this.#claudeReading?.data, data)) return;
    this.#claudeReading = { streamId: 'view:claude', sequence: ++this.#claudeHistory.readingSequence, data };
    queueMicrotask(() => this.#reader?.wake());
  }

  claudeBootstrap() {
    this.refreshClaude();
    return { claude: this.#claudeReading, claudeReceipts: [...this.#claudeHistory.receipts.values()].map(row => row.data) };
  }

  claudeEvent(reading: number, result: number) {
    this.refreshClaude();
    if (this.#claudeReading && this.#claudeReading.sequence > reading) return this.#claudeReading;
    for (const row of this.#claudeHistory.receipts.values()) if ('sequence' in row && row.sequence > result) return row;
  }

  claudeResult(receipt: ClaudeFinal) { this.onClaudeResult?.(receipt); }

  claudeLost() {
    this.onClaudeLost?.('lost-link');
    this.#claudeExpiry?.();
    this.#claudeExpiry = undefined;
    this.#claudeUnavailable = !!this.#claudeReading;
    this.#claudeSource = undefined;
    this.#claudeBound = false;
    this.#claudeSeen.clear();
    this.onClaudeQuery?.(true);
    this.refreshClaude();
  }

  saveClaude(receipt: ClaudeReceipt) {
    this.#claudeHistory.receipts.delete(receipt.orderId);
    const value = receipt.disposition === 'pending' ? { data: receipt } :
      { streamId: 'view:claude-result' as const, sequence: ++this.#claudeHistory.resultSequence, data: receipt };
    this.#claudeHistory.receipts.set(receipt.orderId, value);
    if (this.#claudeHistory.receipts.size > 64) this.#claudeHistory.receipts.delete(this.#claudeHistory.receipts.keys().next().value!);
    this.refreshClaude();
    queueMicrotask(() => this.#reader?.wake());
  }

  trustClaude(trusted: boolean) {
    this.#claudeHistory.uncertain = !trusted;
    this.refreshClaude();
  }

  readonly store: ProjectionStore;
  readonly sid: string;
  #replayThrough: number;
  readonly #pending = new Map<string, Pending>();
  /** By turn and display ID, oldest first. */
  readonly #deadlines = new Map<string, { readonly deadline: number; readonly turn: string }>();
  #late: Match[] = [];
  #capabilities?: Entry;
  #peerRevision?: { producer: string; revision: number };
  #fencedEpoch?: number;
  #closed = false;
  #reason = 'connecting';
  #reader?: { wake(): void; close(): void };
  readonly #drains = new Map<number, () => void>();
  controllerEpoch?: () => number | undefined;
  /** The write in flight: it holds the next one until its receipt, its timeout or a lost link. */
  onDelivery?: Match;
  onDisconnect?: () => void;
  /**
   * Answers settled without proof. They hold no other write; only the receipt of their own
   * request can still settle them, while this feed lives or the view that resumes it.
   */
  readonly unproven = new Set<Match>();
  /** Whether a view holds a claim, optionally only one that has reached dispatch. */
  claimed?: (told: Told, now: number, dispatchedOnly?: boolean) => boolean;
  /** The request ended on the workstation: resolved, or with its turn. */
  retired?: (messageId: string, displayId?: string, requestIds?: readonly string[]) => void;
  /** Tell the other views of this session instance a newer card or capability revision. */
  told?: (change: OfferChange) => void;
  notice?: ChatEvent;
  #offerRevision = 0;

  get offerRevision() { return this.#offerRevision; }

  // Coalesce changes without queuing handles. A slow or returning reader gets the current set.
  #offersChanged() {
    this.#offerRevision++;
    queueMicrotask(() => this.#reader?.wake());
  }

  offers(now: number): ChatEvent {
    const approvalIds = this.pending(now).flatMap(item => item.approvalId ? [item.approvalId] : []);
    return { eventType: 'status', streamId: 'view:offers', sequence: 1,
      data: { state: 'approval_offers', approvalIds } };
  }

  notify(receipt: Fields) {
    this.notice = { eventType: 'status', streamId: 'view:' + randomBytes(12).toString('hex'),
      sequence: 1, data: { state: 'delivery', ...receipt } };
    this.#reader?.wake();
  }

  constructor(sid: string, store: ProjectionStore, replayThrough = 0,
    claudeHistory: ClaudeViewHistory = { readingSequence: 0, resultSequence: 0, receipts: new Map() }) {
    this.#claudeHistory = claudeHistory;
    this.#replayThrough = replayThrough;
    this.sid = sid;
    this.store = store;
    // Read the map itself: the journal asks while it trims, and `pending` trims through it.
    store.waiting = now => [...this.#pending.values()].filter(item => item.requestId && item.deadline > now).map(item => item.entry);
  }

  get closed() { return this.#closed; }
  get reason() { return this.#reason; }
  get capabilities() { return this.#capabilities?.event.data; }

  needsFreshControl(epoch: number) {
    return this.#fencedEpoch === epoch;
  }
  snapshot(now: number, approvals: boolean): ChatEvent[] {
    const rows = this.store.entries(now);
    const events = rows.map(row => this.render(row, now, approvals));
    if (this.#capabilities && !rows.includes(this.#capabilities)) {
      if (events.length === 512) events.shift();
      events.unshift(this.#capabilities.event);
    }
    return events;
  }

  listen(wake: () => void, close: () => void) {
    // A reconnect may arrive before the old HTTP request reports its abort.
    this.#reader?.close();
    const reader = { wake, close };
    this.#reader = reader;
    return () => {
      if (this.#reader === reader) this.#reader = undefined;
    };
  }

  // A handle does not depend on control: a card can be read before control is taken. Only the
  // current controller can answer, and the answer route checks that at each step.
  pending(now: number): Pending[] {
    const rows = this.store.entries(now);
    for (const [id, pending] of this.#pending) {
      if (!rows.includes(pending.entry) || pending.deadline <= now) {
        if (pending.approvalId) this.#offersChanged();
        this.#pending.delete(id);
      }
    }
    return [...this.#pending.values()];
  }

  // Never journal a usable alias. A replay of a resolved or replaced
  // permission must be inert, even when its original event is still retained.
  render(row: Entry, now: number, approvals: boolean): ChatEvent {
    const event = row.event;
    if (event.data.state !== 'approval_required' || !approvals) return event;
    const pending = this.pending(now).find(item => item.entry === row);
    return pending?.approvalId ? { ...event, data: { ...event.data, approvalId: pending.approvalId } } : event;
  }

  // R3 grants new structured credit only after downstream demand. A disconnected
  // reader can fill at most one watch window while its terminal keeps running.
  accept(source: SourceEvent, now: number): void | Promise<void> {
    const before = this.store.head;
    this.receive(source, now);
    if (this.closed || this.store.head === before || this.store.head.cliSeq !== source.cliSeq) return;
    return new Promise<void>(resolve => this.#drains.set(source.cliSeq, resolve));
  }

  drain(through: number) {
    for (const [seq, resolve] of this.#drains) {
      if (seq > through) continue;
      this.#drains.delete(seq);
      resolve();
    }
  }

  withdraw(item: Pending) {
    if (item.approvalId) this.#offersChanged();
    delete item.requestId;
    delete item.approvalId;
    delete item.held;
    delete item.used;
  }

  invalidate() {
    for (const pending of this.#pending.values()) this.withdraw(pending);
  }

  #canOffer() {
    const caps = this.capabilities;
    const peer = this.#peerRevision;
    return this.reason === 'live' && caps?.completePermissionContext === qualified &&
      caps.permissionResponse === qualified && typeof caps.revision === 'number' &&
      (!peer || peer.producer !== this.store.head.producer || caps.revision >= peer.revision);
  }

  /**
   * Another view of this session instance saw the request claimed, replaced, ended or a newer
   * capability revision. Its own closure may come later or never: withdraw the handle now. A
   * claim only suppresses the handle, so that a rollback before dispatch can offer it again.
   */
  hear(change: OfferChange) {
    if (this.closed) return;
    if (change.kind === 'revision') {
      if (this.store.head.producer && this.store.head.producer !== change.producer) return;
      if (this.#peerRevision?.producer !== change.producer || change.revision > this.#peerRevision.revision) {
        this.#peerRevision = change;
      }
      const revision = this.capabilities?.revision;
      if (typeof revision === 'number' && revision < change.revision) this.invalidate();
      return;
    }
    for (const item of this.#pending.values()) {
      const { streamId, sequence, data } = item.entry.event;
      if (change.kind === 'claimed') {
        if (item.requestId !== change.requestId || !item.approvalId) continue;
        item.held = item.approvalId;
        delete item.approvalId;
        this.#offersChanged();
      } else if (streamId === change.messageId && (change.kind === 'retired'
        ? change.displayId === undefined || String(data.displayId) === change.displayId
        : String(data.displayId) === change.displayId && sequence < change.sequence)) this.withdraw(item);
    }
  }

  noteUse(approvalId: string, now: number) {
    const item = this.pending(now).find(item => item.approvalId === approvalId || item.held === approvalId);
    if (item) item.used = true;
  }

  #claimOf(item: Pending, now: number, dispatchedOnly?: boolean) {
    const { streamId, data } = item.entry.event;
    return this.claimed?.({ messageId: streamId, displayId: String(data.displayId),
      requestId: item.requestId, expiresAt: item.until }, now, dispatchedOnly);
  }

  /** Reoffer requests after rollback, reusing handles the site never saw used. */
  restore(now: number) {
    if (this.closed || !this.#canOffer()) return;
    for (const item of this.pending(now)) {
      const { requestId, approvalId, used, held } = item;
      if (!requestId || (approvalId && !used) || this.#claimOf(item, now)) continue;
      item.approvalId = held && !used ? held : randomBytes(24).toString('base64url');
      delete item.held;
      delete item.used;
      this.#offersChanged();
    }
  }

  unavailable(reason: string) {
    if (reason !== 'unsupported' || this.#claudeSource) this.claudeLost();
    if (reason === 'gap') this.#fencedEpoch = this.controllerEpoch?.();
    this.onDisconnect?.();
    // Disconnect converts an in-flight answer to unknown and installs its late matcher.
    if (reason === 'closed') this.#late = [...this.unproven];
    this.unproven.clear();
    this.notice = undefined;
    this.drain(Infinity);
    this.#reason = reason;
    this.#replayThrough = 0;
    this.#pending.clear();
    this.#capabilities = undefined;
    if (reason !== 'unsupported' || this.store.head.producer) this.store.clear();
    this.#reader?.wake();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.unavailable('closed');
    this.#reader = undefined;
  }

  /** The answers this feed left without proof when it was cut, once, for the view that resumes it. */
  late(): Match[] {
    const late = this.#late;
    this.#late = [];
    return late;
  }

  /** Whether a request may still need an offer, including while another view suppresses it. */
  answerable(now: number): boolean {
    return this.pending(now).some(item => item.requestId !== undefined && !this.#claimOf(item, now, true));
  }

  receive(source: SourceEvent, now: number) {
    if (this.closed || source.sid !== this.sid) return;
    const snapshot = source.kind === 'status' && source.payload.data.status === 'capabilities';
    if (this.reason === 'gap' && !snapshot) return;
    const prior = this.store.head;
    if (snapshot && prior.producer && prior.producer !== source.producer) this.unavailable('gap');
    const row = this.store.append(source, now);
    if (row === 'duplicate') return;
    if (row === 'gap') return this.unavailable('gap');
    const { event } = row;
    const { state, displayId, revision } = event.data;
    const metadata = source.payload.data.metadata as Fields;
    if (state === 'gap') return this.unavailable('gap');
    if (state === 'capabilities') {
      // A remapped reader can replay a historical ready snapshot before the
      // workstation confirms catch-up. Keep that frame inert on both sides.
      if (row.cliSeq <= this.#replayThrough) {
        event.data.readyForInput = false;
        event.data.literalInput = event.data.permissionResponse = 'unavailable';
        this.#reader?.wake();
        return;
      }
      if (this.#capabilities && revision !== this.capabilities?.revision) {
        this.#fencedEpoch = this.controllerEpoch?.();
      }
      if (typeof revision === 'number') this.told?.({ kind: 'revision', producer: source.producer, revision });
      if (revision !== this.capabilities?.revision || event.data.structuredDeltas !== 'installed-qualified' ||
          event.data.permissionResponse !== 'installed-qualified' ||
          event.data.completePermissionContext !== 'installed-qualified') this.invalidate();
      this.#capabilities = row;
      this.#reason = event.data.structuredDeltas === 'installed-qualified' ? 'live' : 'unavailable';
      if (this.#reason !== 'live' && this.#claudeEnabled) this.claudeLost();
    }
    if (state === 'delivery' || (state === 'user_message' && metadata.inputId)) {
      let match = this.onDelivery?.(state === 'delivery' ? metadata :
        { disposition: 'applied', inputId: metadata.inputId }, source.producer);
      if (!match && state === 'delivery') {
        for (const late of this.unproven) {
          if (!(match = late(metadata, source.producer))) continue;
          if (metadata.disposition !== 'uncertain') this.unproven.delete(late);
          break;
        }
      }
      if (match) {
        this.notice = undefined;
        Object.assign(event.data, match);
      }
    }
    if (state === 'approval_required') {
      // The workstation sends a request ID only for an exact request whose choices it relays
      // (spec 7.6). The handle of this view needs both bits of a live, qualified snapshot.
      // Also after a sweep: the first deadline of a display ID stays until its request ends.
      const id = String(displayId);
      const place = event.streamId + ' ' + id;
      const expiresAt = Number(event.data.expiresAt);
      const kept = this.#deadlines.get(place)?.deadline ?? Infinity;
      const previous = this.#pending.get(place);
      const deadline = Math.min(kept, previous?.deadline ?? Infinity, expiresAt);
      this.#deadlines.delete(place);
      this.#deadlines.set(place, { deadline, turn: event.streamId });
      if (this.#deadlines.size > DEADLINES) this.#deadlines.delete(this.#deadlines.keys().next().value!);
      // Even a replay of this event must show the deadline the site actually enforces.
      event.data.expiresAt = deadline;
      const item: Pending = { entry: row, deadline, until: expiresAt };
      const requestId = typeof metadata.requestId === 'string' ? metadata.requestId : undefined;
      // A request already answered from a view of this session gets no handle again, and its
      // answer stays held while it is told open: a page that comes back after a cut, or another
      // phone, is never offered to answer it twice.
      const claimed = this.claimed?.({ messageId: event.streamId, displayId: id, requestId, expiresAt }, now);
      if (requestId !== undefined && this.#canOffer()) {
        item.requestId = requestId;
        if (!claimed) item.approvalId = randomBytes(24).toString('base64url');
      }
      if (previous) this.withdraw(previous);
      this.#pending.set(place, item);
      this.told?.({ kind: 'card', messageId: event.streamId, displayId: id, sequence: event.sequence });
    }
    if (state === 'approval_resolved') {
      const place = event.streamId + ' ' + String(displayId);
      const resolved = this.#pending.get(place);
      const ended = resolved?.requestId ? [resolved.requestId] : [];
      if (resolved) {
        this.withdraw(resolved);
        this.#pending.delete(place);
      }
      this.#deadlines.delete(place);
      this.retired?.(event.streamId, String(displayId), ended);
    }
    if (event.eventType === 'done') {
      const ended: string[] = [];
      for (const [id, item] of this.#pending) if (item.entry.event.streamId === event.streamId) {
        if (item.requestId) ended.push(item.requestId);
        this.withdraw(item);
        this.#pending.delete(id);
      }
      for (const [id, { turn }] of this.#deadlines) if (turn === event.streamId) this.#deadlines.delete(id);
      this.retired?.(event.streamId, undefined, ended);
    }
    this.pending(now);
    if (this.reason === 'live') this.#queryClaude();
    this.refreshClaude();
    this.#reader?.wake();
  }
}
