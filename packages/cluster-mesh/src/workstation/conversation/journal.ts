import { randomBytes } from 'node:crypto';
import {
  acceptsSxWatch, isSxRecord, type SxPermission, type SxQualification, type SxWatch,
  TRUNK_DAY1_RECORD_MAX_BYTES, trunkRecordJcsBytes,
} from '../../trunk/index.js';
import type { RestoreSlice, TurnEvent } from './claude-turns.js';
import type { CaptureSource, Current, Handoff } from './handoff.js';
import { SEND_ANSWERS } from './approval.js';
import { screenedEvent } from './wire-screen.js';
import type { Binding, Cli, Root } from './adapters/contract.js';
import type { ClaudeStationPort } from './claude-change.js';

export interface ConversationChannel {
  readonly ch: number;
  readonly sid: string;
  readonly pid: number;
  /** Session, generation, incarnation and revision. */
  readonly identity: string;
  readonly cliHost?: Cli | null;
  readonly root?: Root | null;
  bindingAllowed?(binding: Binding): boolean;
  captureInstalled?(binding: Binding): Promise<boolean>;
  allowed(source: CaptureSource | null): boolean | Promise<boolean>;
  /** Absent when the agreement of this share does not cover answers. */
  withLease?(record: SxPermission, publish: (remainingMs: number) => void): Promise<boolean>;
  readonly claudeChange?: ClaudeStationPort;
  /** Revalidate inside the withdrawal barrier and dispatch at most once. */
  handoff: Handoff;
  /** Return actual encoded body size, or zero on a retired channel. */
  send(record: Record<string, unknown>, current: Current): number;
}

interface Entry {
  cliSeq: number;
  bytes: number;
  missing?: [number, number];
  record: Record<string, unknown> & {
    kind: TurnEvent['kind'];
    payload: { turnId: string; sequence: number; data: TurnEvent['data'] };
  };
}

export function bounded(watch: SxWatch): boolean {
  return watch.sendLimitSeq - watch.receivedThroughSeq <= 8 &&
    watch.sendLimitBytes - watch.receivedThroughBytes <= 131_072;
}

/** The stream sequence survives detach. Hop counters and ACKs never do. */
export class ConversationJournal {
  #producer = randomBytes(8).toString('hex');
  get producer(): string { return this.#producer; }
  get revision() { return this.#revision; }
  #watch: SxWatch | null = null;
  #records = 0;
  readonly #reserved = new Map<string, { bytes: number; requestId: string }>();
  #bytes = 0;
  #acks = new Map<number, number>();
  #last = 0;
  #sent = 0;
  #replayThrough = 0;
  #revision = 0;
  #profile?: { partial: boolean; qualification: SxQualification; reason?: string };
  readonly #positions = new Map<string, number>();
  readonly #pending: Entry[] = [];
  readonly #journal: Entry[] = [];
  #journalBytes = 0;

  constructor(readonly sid: string, private readonly canAnswer: () => boolean = () => false) {}

  get pending() { return this.#pending.length > 0; }

  get needsSource() { return !this.pending || !!this.#pending[0]?.missing; }

  /** Keep offsets for a page that applied part of the preview. An earlier
   * cursor must reopen from the file. Drop every provisional word now. */
  parkPreview(end: number): boolean {
    const entries = [...this.#journal, ...this.#pending];
    for (let i = entries.length - 1; i >= 0 && end; i--) {
      const entry = entries[i]!;
      if (entry.missing) break; // another cut before the previous replay
      const { record } = entry;
      if (record.kind !== 'content_delta' || !('delta' in record.payload.data)) continue;
      const start = end - record.payload.data.delta.length;
      if (start <= 0) {
        if (i >= this.#journal.length) return false; // even the first piece never left
        for (const old of this.#journal.splice(0, i + 1)) this.#journalBytes -= old.bytes;
        break;
      }
      entry.missing = [start, end];
      entry.record = { ...record, payload: { ...record.payload, data: { delta: '' } } };
      end = start;
    }
    return true;
  }

  /** Only a fresh, screened prefix with the same digest can fill these
   * records. Preserve their sequence numbers and charge the new hop in full. */
  restorePreview(slice: RestoreSlice): void {
    for (const entries of [this.#journal, this.#pending]) {
      for (const entry of entries) {
        if (!entry.missing) continue;
        const { payload } = entry.record;
        payload.data = slice(payload.turnId, ...entry.missing);
        delete entry.missing;
      }
    }
  }

  get withdrawing() {
    const record = this.#pending[0]?.record;
    if (!record) return false;
    const { turnId, data } = record.payload;
    return ('status' in data && data.status === 'approval_resolved') || (record.kind === 'done' && turnId.startsWith('ask:'));
  }

  /** A new verified snapshot supersedes even unsent records from a replaced
   * file. It never replenishes hop credit. */
  restart(): void {
    this.cancelReservations();
    this.#producer = randomBytes(8).toString('hex');
    this.#pending.length = 0;
    this.#journal.length = this.#journalBytes = 0;
    this.#last = this.#sent = this.#replayThrough = 0;
    this.#positions.clear();
  }

  attach(watch: SxWatch, resume: boolean): boolean {
    if (!bounded(watch)) return false;
    if (resume) {
      const first = this.#journal[0]?.cliSeq ?? this.#sent + 1;
      if (watch.producer !== this.producer || watch.afterCliSeq > this.#sent || watch.afterCliSeq < first - 1) return false;
      const replay = this.#journal.splice(watch.afterCliSeq - first + 1);
      for (const entry of replay) this.#journalBytes -= entry.bytes;
      this.#pending.unshift(...replay);
      // Another resume may interrupt this replay before it drains.
      this.#replayThrough = Math.max(this.#replayThrough, this.#sent);
      this.#sent = watch.afterCliSeq;
      const { partial, qualification, reason } = this.#profile ?? { partial: false };
      this.capabilities(0, partial, qualification, reason);
    }
    this.cancelReservations();
    this.#records = this.#bytes = 0;
    this.#acks = new Map([[0, 0]]);
    this.#watch = watch;
    return true;
  }

  grant(watch: SxWatch): boolean {
    if (!this.#watch || !bounded(watch) ||
        !acceptsSxWatch(watch, { ...this.#watch, producer: this.#watch.producer ?? undefined }, this.#watch) ||
        this.#acks.get(watch.receivedThroughSeq) !== watch.receivedThroughBytes) return false;
    for (const seq of this.#acks.keys()) if (seq < watch.receivedThroughSeq) this.#acks.delete(seq);
    this.#watch = watch;
    return true;
  }

  capabilities(count: number, partial: boolean, qualification: SxQualification = 'installed-qualified', reason?: string): void {
    this.#profile = { partial, qualification, reason };
    this.#revision++;
    const answers = SEND_ANSWERS && this.canAnswer() ? 'installed-qualified' : 'unavailable';
    this.append([screenedEvent(`view:${this.#revision}`, 'status', { status: 'capabilities', metadata: {
      revision: this.#revision, readyForInput: false, liveBoundary: this.#last + 1 + count,
      ...(reason || partial ? { reason: reason ?? 'partial-history' } : {}),
      ptyBytes: 'unavailable', structuredDeltas: qualification, completePermissionContext: answers,
      literalInput: 'unavailable', permissionResponse: answers,
    } })]);
  }

  append(events: readonly TurnEvent[]): void {
    for (const event of events) {
      const entry = this.#entry(event);
      this.#advance(entry);
      this.#pending.push(entry);
    }
  }

  #advance(entry: Entry) {
    const { kind, payload: { turnId, sequence } } = entry.record;
    if (kind === 'done' || turnId.startsWith('view:')) this.#positions.delete(turnId);
    else this.#positions.set(turnId, sequence);
    this.#last = entry.cliSeq;
  }

  #entry({ turnId, kind, data }: TurnEvent, cliSeq = this.#last + 1): Entry {
    const sequence = (this.#positions.get(turnId) ?? 0) + 1;
    const record = { v: 1, t: 'sx.event', sid: this.sid, producer: this.producer,
      cliSeq, kind, payload: { turnId, sequence, data } };
    const wire = { ...record, ch: Number.MAX_SAFE_INTEGER, s: Number.MAX_SAFE_INTEGER };
    if (!isSxRecord(wire)) throw new Error('invalid conversation record');
    const bytes = trunkRecordJcsBytes(wire).byteLength;
    if (bytes > TRUNK_DAY1_RECORD_MAX_BYTES) throw new Error('conversation record too large');
    return { cliSeq, bytes, record };
  }

  /** Lack of hop credit only delays a card. An invalid or oversize card
   * must instead fall back to its bounded notice before reaching the link. */
  encodable(event: TurnEvent): boolean {
    try { this.#entry(event); return true; } catch { return false; }
  }

  /** A provisional delta must fit now. Otherwise the next poll takes the
   * latest cumulative text, without numbering or queuing this version. */
  fits(event: TurnEvent): boolean {
    return !this.pending && this.#credit(this.#entry(event).bytes);
  }

  // A grant can wake a reader with an empty queue. fits still checks
  // the actual size of each delta before it can be numbered.
  get canSample() { return !this.pending && this.#credit(1); }

  reserve(turnId: string, requestId: string): boolean {
    if (this.#sent < this.#replayThrough || this.#reserved.has(turnId)) return false;
    // Longest possible publication result, including growth of the stream cursor.
    const event = screenedEvent(turnId, 'status', { status: 'delivery',
      metadata: { requestId, disposition: 'refused', reason: 'already-answered' } });
    const bytes = this.#entry(event, Number.MAX_SAFE_INTEGER).bytes;
    // All held receipts may pass the queue before its first record leaves.
    const shift = this.#reserved.size + 1;
    let required = bytes;
    for (const entry of this.#pending) {
      required += entry.bytes + String(entry.cliSeq + shift).length - String(entry.cliSeq).length;
    }
    if (!this.#credit(required, this.#pending.length + 1)) return false;
    this.#reserved.set(turnId, { bytes, requestId });
    return true;
  }

  get reserved() { return this.#reserved.size > 0; }
  cancelReservations() { this.#reserved.clear(); }

  #credit(bytes: number, records = 1): boolean {
    for (const held of this.#reserved.values()) bytes += held.bytes;
    return !!this.#watch && this.#records + this.#reserved.size + records <= this.#watch.sendLimitSeq &&
      this.#bytes + bytes <= this.#watch.sendLimitBytes;
  }

  get writable(): boolean {
    return !this.needsSource && this.#credit(this.#pending[0]!.bytes);
  }

  /** Synchronous dispatch immediately after the last consent check. */
  send(channel: ConversationChannel, current: Current, immediate?: TurnEvent): boolean {
    // A wait can end before the next grant. Number it only if delivered now.
    const held = immediate && this.#reserved.get(immediate.turnId);
    const entry = immediate ? this.#entry(immediate, held ? this.#sent + 1 : undefined) : this.#pending[0]!;
    if (held && immediate) {
      if (immediate.kind !== 'status' || immediate.data.status !== 'delivery' ||
          immediate.data.metadata.requestId !== held.requestId || entry.bytes > held.bytes) return false;
    } else if (entry.missing || (immediate && this.pending) || !this.#credit(entry.bytes)) return false;
    const bytes = channel.send(entry.record, current);
    if (bytes === 0) return false;
    this.#bytes += bytes;
    this.#acks.set(++this.#records, this.#bytes);
    if (held && immediate) {
      this.#reserved.delete(immediate.turnId);
      this.#last++;
      // A receipt can pass only newly queued records, never a replay. Keep
      // their order and account for any extra digit in their wire size.
      for (const next of this.#pending) {
        if (String(next.cliSeq + 1).length > String(next.cliSeq).length) next.bytes++;
        next.record.cliSeq = ++next.cliSeq;
      }
    } else if (immediate) this.#advance(entry);
    else this.#pending.shift();
    this.#sent = entry.cliSeq;
    this.#journal.push(entry);
    this.#journalBytes += entry.bytes;
    while (this.#journal.length > 512 || this.#journalBytes > 1024 * 1024) {
      this.#journalBytes -= this.#journal.shift()!.bytes;
    }
    return true;
  }
}
