import { randomBytes } from 'node:crypto';
import type { OlderTurns } from './history.ts';
import type { Entry, ProjectionStore } from './journal.ts';
import type { ChatEvent, Fields, SourceEvent } from './projection.ts';

export interface Pending {
  entry: Entry;
  approvalId?: string;
  requestId?: string;
  epoch?: number;
}

export class ChatFeed {
  readonly store: ProjectionStore;
  readonly sid: string;
  /** The older turns of its view, which live and end with this feed: one watch a mapping gives them. */
  older?: OlderTurns;
  #replayThrough: number;
  readonly #pending = new Map<string, Pending>();
  #capabilities?: Entry;
  #fencedEpoch?: number;
  #closed = false;
  #reason = 'connecting';
  #reader?: { wake(): void; close(): void };
  readonly #drains = new Map<number, () => void>();
  controllerEpoch?: () => number | undefined;
  onDelivery?: (metadata: Fields) => Fields | undefined;
  onDisconnect?: () => void;
  notice?: ChatEvent;

  notify(receipt: Fields) {
    this.notice = { eventType: 'status', streamId: 'view:' + randomBytes(12).toString('hex'),
      sequence: 1, data: { state: 'delivery', ...receipt } };
    this.#reader?.wake();
  }

  constructor(sid: string, store: ProjectionStore, replayThrough = 0) {
    this.#replayThrough = replayThrough;
    this.sid = sid;
    this.store = store;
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

  pending(now: number): Pending[] {
    const rows = this.store.entries(now);
    const epoch = this.controllerEpoch?.();
    for (const [id, pending] of this.#pending) {
      if (this.controllerEpoch && (epoch === undefined || epoch !== pending.epoch || this.needsFreshControl(epoch))) {
        delete pending.approvalId;
        delete pending.requestId;
      }
      if (!rows.includes(pending.entry) || Number(pending.entry.event.data.expiresAt) <= now) this.#pending.delete(id);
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

  invalidate() {
    for (const pending of this.#pending.values()) {
      delete pending.requestId;
      delete pending.approvalId;
    }
  }

  unavailable(reason: string) {
    if (reason === 'gap') this.#fencedEpoch = this.controllerEpoch?.();
    this.onDisconnect?.();
    // Who waits for older turns is answered now; what was read stays while this feed lives (a gap keeps it).
    this.older?.stop();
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
    this.#closed = true;
    this.unavailable('closed');
    // Its older turns end with it: nothing that comes later is kept.
    this.older = undefined;
    this.#reader = undefined;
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
      this.older?.follow(source.producer);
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
      if (revision !== this.capabilities?.revision || event.data.structuredDeltas !== 'installed-qualified' ||
          event.data.permissionResponse !== 'installed-qualified' ||
          event.data.completePermissionContext !== 'installed-qualified') this.invalidate();
      this.#capabilities = row;
      this.#reason = event.data.structuredDeltas === 'installed-qualified' ? 'live' : 'unavailable';
    }
    if (state === 'delivery' || (state === 'user_message' && metadata.inputId)) {
      const match = this.onDelivery?.(state === 'delivery' ? metadata :
        { disposition: 'applied', inputId: metadata.inputId });
      if (match) {
        this.notice = undefined;
        Object.assign(event.data, match);
      }
    }
    // The running CLI fixes the choices of each request. The structured v1
    // profile carries no ordered CLI choice list, so a phone reply could only
    // shrink or guess it. Track the request read-only and issue no handle; the
    // owner answers on the workstation (permissions design §1, "all and only").
    if (state === 'approval_required') this.#pending.set(String(displayId), { entry: row });
    if (state === 'approval_resolved') this.#pending.delete(String(displayId));
    if (event.eventType === 'done') {
      for (const [id, item] of this.#pending) if (item.entry.event.streamId === event.streamId) this.#pending.delete(id);
    }
    this.pending(now);
    this.#reader?.wake();
  }
}
