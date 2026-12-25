import { createHash, randomBytes } from 'node:crypto';
import { advance, CursorSeal, type Frontier } from './cursor.ts';
import { project, type ChatEvent, type SourceEvent } from './projection.ts';

export interface Checkpoint {
  producer: string | null;
  cliSeq: number;
  frontier: Frontier;
  cursor: string;
}

export interface Entry extends Checkpoint {
  at: number;
  fingerprint: string;
  event: ChatEvent;
  bytes: number;
}

export interface ProjectionStore {
  readonly head: Checkpoint;
  readonly truncated: boolean;
  /**
   * The cards that still wait. From the first row of a waiting card's turn on, nothing leaves by
   * age: a request can wait longer than the age bound. The count and byte bounds still apply.
   */
  waiting?: (now: number) => Iterable<Entry>;
  entries(now: number): readonly Entry[];
  lookup(cursor: string, now: number): Checkpoint | undefined;
  append(record: SourceEvent, now: number): Entry | 'duplicate' | 'gap';
  checkpoints(now: number): (cursor: string) => Checkpoint | undefined;
  clear(): void;
}

export class VolatileJournal implements ProjectionStore {
  readonly #seal: CursorSeal;
  readonly #scope: string;
  #nonce = randomBytes(12).toString('base64url');
  #rows: Entry[] = [];
  #bytes = 0;
  #start: Checkpoint;
  truncated = false;

  constructor(seal: CursorSeal, scope: string, resume?: Checkpoint) {
    this.#seal = seal;
    this.#scope = scope;
    this.#start = this.#point(resume?.producer ?? null, resume?.cliSeq ?? 0,
      resume?.frontier ?? { ordinal: 0, open: new Map() });
  }

  get head(): Checkpoint { return this.#rows.at(-1) ?? this.#start; }

  #point(producer: string | null, cliSeq: number, frontier: Frontier): Checkpoint {
    const cursor = this.#seal.seal(this.#scope, this.#nonce, cliSeq, frontier);
    return { cursor, producer, cliSeq, frontier };
  }

  // Park only positions. The old projection can be wiped before the browser
  // presents its last applied ID, which can be earlier than the journal head.
  checkpoints(now: number) {
    const rows = this.entries(now);
    const points = new Map<string, Checkpoint>();
    for (const { cursor, producer, cliSeq, frontier } of [this.#start, ...rows]) {
      if (producer) points.set(cursor, { cursor, producer, cliSeq, frontier });
    }
    return (cursor: string) => this.#seal.authentic(this.#scope, cursor) ? points.get(cursor) : undefined;
  }

  clear(): void {
    this.#bytes = 0;
    this.#rows.length = 0;
    this.#nonce = randomBytes(12).toString('base64url');
    this.#start = this.#point(null, 0, { ordinal: 0, open: new Map() });
    this.truncated = true;
  }

  waiting?: (now: number) => Iterable<Entry>;

  /** The turns of the waiting cards that are still in the journal. */
  #held(now: number): Set<string> {
    const turns = new Set<string>();
    for (const card of this.waiting?.(now) ?? []) if (this.#rows.includes(card)) turns.add(card.event.streamId);
    return turns;
  }

  entries(now: number): readonly Entry[] {
    let held: Set<string> | undefined;
    while (this.#rows.length) {
      const first = this.#rows[0];
      if (this.#rows.length <= 512 && this.#bytes <= 1_048_576) {
        if (now - first.at < 120_000) break;
        held ??= this.#held(now);
        if (held.has(first.event.streamId)) break;
      }
      const { bytes, cursor, producer, cliSeq, frontier } = this.#rows.shift()!;
      this.#bytes -= bytes;
      this.#start = { cursor, producer, cliSeq, frontier };
      this.truncated = true;
      // A card pushed out by count or size holds its turn no more.
      held = undefined;
    }
    return this.#rows;
  }

  lookup(cursor: string, now: number): Checkpoint | undefined {
    if (!this.#seal.authentic(this.#scope, cursor)) return;
    const rows = this.entries(now);
    return this.#start.cursor === cursor ? this.#start : rows.find(row => row.cursor === cursor);
  }

  append(record: SourceEvent, now: number): Entry | 'duplicate' | 'gap' {
    const rows = this.entries(now);
    const { producer, cliSeq, payload, kind } = record;
    const prior = this.head;
    if (prior.producer !== null && producer !== prior.producer) return 'gap';
    const fingerprint = createHash('sha256').update(JSON.stringify([kind, payload])).digest('base64url');
    if (cliSeq <= prior.cliSeq) {
      return rows.find(row => row.cliSeq === cliSeq)?.fingerprint === fingerprint ? 'duplicate' : 'gap';
    }
    const restart = this.truncated && prior.producer === null && kind === 'status' &&
      payload.data.status === 'capabilities';
    if (cliSeq !== prior.cliSeq + 1 && !restart) return 'gap';
    const event = project(record, now);
    if (!event || (event.sequence === 1 && rows.some(row => row.event.streamId === event.streamId))) return 'gap';
    const frontier = advance(prior.frontier, event, event.eventType === 'done' || event.streamId.startsWith('view:'));
    if (!frontier) return 'gap';
    const point = this.#point(producer, cliSeq, frontier);
    const bytes = Buffer.byteLength(JSON.stringify(event)) + point.cursor.length + 128;
    if (bytes > 65_536) return 'gap';
    const entry = { ...point, fingerprint, event, bytes, at: now };
    this.#rows.push(entry);
    this.#bytes += bytes;
    this.entries(now);
    return entry;
  }
}
