import { isClaudeFrame, isSxRecord, isSxWatch, trunkRecordJcsBytes } from '#cluster-mesh/trunk';
import type { ClaudeOutbound, ClaudeQuery, SxEvent, SxWatch } from '#cluster-mesh/trunk';
import { CreditLedger, windowBytes, windowRecords } from './flow.ts';
import type { BrokerClock } from './protocol.ts';

export interface ChatSink {
  /** HTTP authority may expire before the terminal connection does. */
  authorized?(): boolean;
  /** Resolve only after the bounded projection has room for more records. */
  onEvent(event: SxEvent): void | Promise<void>;
  onClaude?(frame: ClaudeOutbound): void;
  onControl?(): void;
  onClaudeLost?(): void;
  onUnavailable(): void;
  onClose(reason: 'parked' | 'closed'): void;
}

export interface ChatCheckpoint {
  producer: string;
  afterCliSeq: number;
}

type Grant = Omit<SxWatch, 'v' | 's'>;

/** The largest record of this link: the receipt of a command must still fit in what the site lets through. */
const RECEIPT_BYTES = 8192;

/** One journal and one independent receive window for the lifetime of a mapping. */
export class ChatWatch {
  readonly #credit = new CreditLedger();
  readonly #start: Pick<Grant, 'ch' | 'sid' | 'producer' | 'afterCliSeq'>;
  readonly #sink: ChatSink;
  readonly #live: () => boolean;
  readonly #send: (grant: Grant | Omit<ClaudeQuery, 'v' | 's'>) => boolean;
  #queried = false;
  #cancel?: () => void;
  #closed = false;
  #pending = 0;

  constructor(ch: number, sid: string, sink: ChatSink, live: () => boolean,
              send: (grant: Grant | Omit<ClaudeQuery, 'v' | 's'>) => boolean, checkpoint?: ChatCheckpoint) {
    this.#start = { ch, sid, producer: checkpoint ? checkpoint.producer : null,
      afterCliSeq: checkpoint ? checkpoint.afterCliSeq : 0 };
    this.#sink = sink;
    this.#live = () => live() && (sink.authorized?.() ?? true);
    this.#send = send;
  }

  get queried() { return this.#queried && !this.#closed && this.#live(); }

  query(): boolean {
    if (this.#queried || this.#closed || !this.#live()) return false;
    const { ch, sid } = this.#start;
    const frame = { t: 'x-sx-claude', kind: 'query', ch, sid } as const;
    if (!isClaudeFrame({ ...frame, v: 1, s: 1 }, 'site-to-station')) return false;
    this.#queried = this.#send(frame);
    return this.#queried;
  }

  invalidateClaude() { this.#queried = false; }

  loseClaude(): void {
    if (!this.#queried) return;
    this.invalidateClaude();
    this.#sink.onClaudeLost?.();
  }

  claude(frame: ClaudeOutbound): void {
    if (this.queried && frame.sid === this.#start.sid && frame.ch === this.#start.ch) this.#sink.onClaude?.(frame);
  }

  controlChanged(): void { this.#sink.onControl?.(); }

  get closed() { return this.#closed; }

  /**
   * The workstation may still send one record of any size, a receipt included, without new credit,
   * and the page keeps up: fewer records wait for it than slots stay free. The workstation reserves
   * the receipt's record before it writes an answer and refuses `not-taken` without room, so a
   * record that crosses the write cannot strand the receipt. The site only keeps a stalled page,
   * whose unread records fill the window, from spending an answer on that refusal. One record that
   * arrives between a page's pulls does not refuse its tap.
   */
  canDeliver(): boolean {
    return !this.#closed && this.#live() && this.#credit.canSend(RECEIPT_BYTES) &&
      this.#pending < this.#credit.limitSeq - this.#credit.seq;
  }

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
