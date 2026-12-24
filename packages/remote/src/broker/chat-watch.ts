import { isSxRecord, isSxWatch, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { SxEvent, SxWatch } from '#cluster-mesh/trunk';
import { CreditLedger, windowBytes, windowRecords } from './flow.ts';
import type { BrokerClock, OlderRecord } from './protocol.ts';

export interface ChatSink {
  /** HTTP authority may expire before the terminal connection does. */
  authorized?(): boolean;
  /** Resolve only after the bounded projection has room for more records. */
  onEvent(event: SxEvent): void | Promise<void>;
  onUnavailable(): void;
  /** One frame of the older turns that the view asked for, outside the window of the watch. */
  onPage?(record: OlderRecord, bytes: number): void;
  onClose(reason: 'parked' | 'closed'): void;
}

export interface ChatCheckpoint {
  producer: string;
  afterCliSeq: number;
}

type Grant = Omit<SxWatch, 'v' | 's'>;

/** One journal and one independent receive window for the lifetime of a mapping. */
export class ChatWatch {
  readonly #credit = new CreditLedger();
  readonly #start: Pick<Grant, 'ch' | 'sid' | 'producer' | 'afterCliSeq'>;
  readonly #sink: ChatSink;
  readonly #live: () => boolean;
  readonly #send: (grant: Grant) => boolean;
  #cancel?: () => void;
  #closed = false;
  #pending = 0;

  constructor(ch: number, sid: string, sink: ChatSink, live: () => boolean,
              send: (grant: Grant) => boolean, checkpoint?: ChatCheckpoint) {
    this.#start = { ch, sid, producer: checkpoint ? checkpoint.producer : null,
      afterCliSeq: checkpoint ? checkpoint.afterCliSeq : 0 };
    this.#sink = sink;
    this.#live = () => live() && (sink.authorized?.() ?? true);
    this.#send = send;
  }

  get closed() { return this.#closed; }

  start(clock: BrokerClock, discoveryMs: number): boolean {
    this.#cancel = clock.schedule(discoveryMs, () => {
      if (this.#closed) return;
      if (!this.#live()) return this.close('closed');
      try { this.#sink.onUnavailable(); } catch { this.close('closed'); }
    });
    return this.#grant();
  }

  receive(event: SxEvent, bytes?: number): boolean {
    if (this.#closed) return true; // in flight at retirement
    if (!this.#live()) {
      this.close('closed');
      return true;
    }
    if (event.ch !== this.#start.ch || event.sid !== this.#start.sid || !isSxRecord(event) ||
        bytes !== trunkRecordJcsBytes(event).length || !this.#credit.canSend(bytes)) return false;
    if (this.#credit.seq === 0 && this.#start.producer === null &&
        (event.kind !== 'status' || event.payload.data.status !== 'capabilities')) return false;
    this.#cancel?.();
    this.#cancel = undefined;
    this.#credit.sent(bytes);
    this.#pending++;
    try {
      const drained = this.#sink.onEvent(event);
      if (drained) void drained.then(() => this.#drain(), () => this.close('closed'));
      else this.#drain();
    } catch {
      this.close('closed');
    }
    return true;
  }

  /** Late, double or unasked, a frame of older turns ends nothing: the view that asked judges it. */
  page(record: OlderRecord, bytes = Infinity): void {
    if (this.#closed || record.ch !== this.#start.ch || record.sid !== this.#start.sid || !this.#live()) return;
    try { this.#sink.onPage?.(record, bytes); } catch { /* never interrupt the live conversation */ }
  }

  #drain(): void {
    // ACK only a contiguous prefix, even if asynchronous drains complete out of order.
    if (--this.#pending === 0 && !this.#closed) this.#grant();
  }

  #grant(): boolean {
    const credit = this.#credit.grant(this.#start.ch, windowRecords, windowBytes);
    if (credit && this.#live()) {
      const frame = { ...credit, ...this.#start, t: 'x-sx-watch' as const };
      if (isSxWatch({ ...frame, v: 1, s: 1 }) && this.#send(frame)) return true;
    }
    this.close('closed');
    return false;
  }

  close(reason: 'parked' | 'closed'): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#cancel?.();
    try { this.#sink.onClose(reason); } catch { /* never interrupt terminal teardown */ }
  }
}
