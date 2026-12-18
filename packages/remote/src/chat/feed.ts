import { randomBytes } from 'node:crypto';
import type { Entry, ProjectionStore } from './journal.ts';
import type { ChatEvent, Fields, SourceEvent } from './projection.ts';

export interface Pending {
  entry: Entry;
  approvalId?: string;
  requestId?: string;
}

export class ChatFeed {
  readonly store: ProjectionStore;
  readonly sid: string;
  readonly #pending = new Map<string, Pending>();
  #capabilities?: Entry;
  #closed = false;
  #reason = 'connecting';
  #wake?: () => void;
  onDelivery?: (metadata: Fields) => void;

  constructor(sid: string, store: ProjectionStore) {
    this.sid = sid;
    this.store = store;
  }

  get closed() { return this.#closed; }
  get reason() { return this.#reason; }
  get capabilities() { return this.#capabilities?.event.data; }

  listen(wake?: () => void) {
    if (wake && this.#wake) return false;
    this.#wake = wake;
    return true;
  }

  pending(now: number): Pending[] {
    const rows = this.store.entries(now);
    for (const [id, pending] of this.#pending) {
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

  invalidate() {
    for (const pending of this.#pending.values()) {
      delete pending.requestId;
      delete pending.approvalId;
    }
  }

  unavailable(reason: string) {
    this.#reason = reason;
    this.#pending.clear();
    this.#capabilities = undefined;
    this.store.clear();
    this.#wake?.();
  }

  close() {
    this.#closed = true;
    this.unavailable('closed');
    this.#wake = undefined;
  }

  receive(source: SourceEvent, now: number) {
    if (this.closed || source.sid !== this.sid) return;
    const row = this.store.append(source, now);
    if (row === 'duplicate') return;
    if (row === 'gap') return this.unavailable('gap');
    const { event } = row;
    const { state, displayId, revision } = event.data;
    const metadata = source.payload.data.metadata as Fields;
    if (state === 'gap') return this.unavailable('gap');
    if (state === 'capabilities') {
      if (revision !== this.capabilities?.revision || event.data.structuredDeltas !== 'installed-qualified' || event.data.permissionResponse !== 'installed-qualified' ||
          event.data.completePermissionContext !== 'installed-qualified') this.invalidate();
      this.#capabilities = row;
      this.#reason = event.data.structuredDeltas === 'installed-qualified' ? 'live' : 'unavailable';
    }
    if (state === 'delivery') this.onDelivery?.(metadata);
    if (state === 'approval_required') {
      const item: Pending = { entry: row };
      if (typeof metadata.requestId === 'string' && this.reason === 'live' &&
          this.capabilities?.completePermissionContext === 'installed-qualified' &&
          this.capabilities.permissionResponse === 'installed-qualified') {
        item.requestId = metadata.requestId;
        item.approvalId = randomBytes(24).toString('base64url');
      }
      this.#pending.set(String(displayId), item);
    }
    if (state === 'approval_resolved') this.#pending.delete(String(displayId));
    if (event.eventType === 'done') {
      for (const [id, item] of this.#pending) if (item.entry.event.streamId === event.streamId) this.#pending.delete(id);
    }
    this.pending(now);
    this.#wake?.();
  }
}
