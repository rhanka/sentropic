import { randomBytes } from 'node:crypto';
import { isSxRecord } from '#cluster-mesh/trunk';
import type { BrokerClock, OlderRecord, OlderRequest } from '../broker/protocol.ts';
import { project } from './projection.ts';
import type { ChatEvent, Fields, SourceEvent } from './projection.ts';

/** One event of an older turn as the page reads it: no `sequence` and no date, which the workstation does not give. */
export type OlderEvent = Pick<ChatEvent, 'streamId' | 'eventType' | 'data'>;
export interface OlderPage {
  readonly events: readonly OlderEvent[];
  /** Where the next older page starts, as the workstation gave it. Null at the beginning of the conversation. */
  readonly before: string | null;
  readonly partial: boolean;
}
export type OlderRefusal = 'stale-cursor' | 'replaced' | 'not-live' | 'timeout' | 'invalid-reply' | 'limit' | 'busy' | 'forbidden';

/** The opaque place of a page: 16 lowercase hexadecimal digits. */
export const isPlace = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);

const EVENTS = 48;
const EVENT_BYTES = 48 * 1024;
const RECORD_BYTES = 8192;
const KEPT_BYTES = 1024 * 1024;
/** What a kept page costs besides its text: its place and its entry. An empty page is paid for too. */
const PAGE_BYTES = 256;
const PAGES = 256;
const WAIT_MS = 8_000;
/** Calls that may wait for one place: another one is told to come back. */
const WAITING = 4;
const KEYS = new Set(['v', 't', 'ch', 's', 'sid', 'producer', 'requestId', 'index', 'last', 'partial', 'before', 'event']);
const EVENT_KEYS = 'data,kind,turnId';
// Nothing of the past asks for an approval, answers a sending, or says what the conversation can do now.
const STATUSES: readonly unknown[] = ['started', 'user_message'];

const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The rules of one frame, wherever it comes in its page: exact keys, the fields and the place of the last one only. */
function wellFormed(record: OlderRecord, bytes: number): boolean {
  const { index, last, partial, before, event } = record;
  return bytes <= RECORD_BYTES && Number.isSafeInteger(index) && (index as number) >= 0 && typeof last === 'boolean' &&
    typeof partial === 'boolean' && Object.keys(record).every((key) => KEYS.has(key)) &&
    (last ? before === null || isPlace(before) : before === undefined) &&
    (event === undefined ? last && index === 0 : isObject(event) && Object.keys(event).sort().join() === EVENT_KEYS);
}

type Answer = (answer: OlderPage | OlderRefusal) => void;
type Over = 'invalid-reply' | 'limit';
interface Asked {
  readonly requestId: string;
  events: OlderEvent[];
  /** Each frame received, to tell the same frame again from another one in its place. */
  frames: string[];
  bytes: number;
  partial?: boolean;
  /** When the request last went to the workstation. It goes again after a silence, whoever waits. */
  sentAt: number;
  /** Sent again: only then may the workstation start the page again from its first frame. */
  again?: boolean;
  readonly waiting: Set<Answer>;
}

/**
 * The older turns of one view, held by its feed: they live and end with the feed of the single watch of its mapping
 * (`ChatFeed.close`, review r2 M10). The workstation gives each place once, forward only, and the page starts again
 * from the live conversation whenever it comes back: what was read is kept here and served again while the feed
 * lives. One request at a time, which belongs to the view and not to the HTTP call that sent it. No credit, journal
 * or log.
 */
export class OlderTurns {
  readonly #pages = new Map<string, OlderPage>();
  #producer?: string;
  /** The only place the workstation still answers: '' for the first page, undefined once everything was read. */
  #next: string | undefined = '';
  #kept = 0;
  #over?: Over;
  #asked?: Asked;

  async read(place: string, producer: string, ask: (request: OlderRequest) => boolean, clock: BrokerClock,
    signal?: AbortSignal): Promise<OlderPage | OlderRefusal> {
    if (producer !== this.#producer) this.#restart(producer);
    const kept = this.#pages.get(place);
    if (kept) return kept;
    if (place !== this.#next) return 'stale-cursor';
    if (this.#over) return this.#over;
    const asked = this.#asked ??=
      { requestId: randomBytes(12).toString('base64url'), events: [], frames: [], bytes: 0, sentAt: -Infinity, waiting: new Set() };
    // A second call for the same place joins the first one. After a silence, the same request goes again.
    if (clock.now() - asked.sentAt >= WAIT_MS) {
      if (!ask({ requestId: asked.requestId, producer, before: place || null })) return 'not-live';
      asked.again ||= asked.sentAt > -Infinity;
      asked.sentAt = clock.now();
    }
    if (asked.waiting.size >= WAITING) return 'busy';
    if (signal?.aborted) return 'timeout';
    return new Promise((resolve) => {
      const answer: Answer = (value) => {
        cancel();
        signal?.removeEventListener('abort', leave);
        asked.waiting.delete(answer);
        resolve(value);
      };
      // A call that stops leaves at once, and its place goes to another one.
      const leave = () => answer('timeout');
      const cancel = clock.schedule(WAIT_MS, leave);
      signal?.addEventListener('abort', leave, { once: true });
      asked.waiting.add(answer);
    });
  }

  /** One frame of a page. A frame of another request or producer is ignored: it ends nothing. */
  receive(record: OlderRecord, bytes: number): void {
    const asked = this.#asked;
    if (!asked || record.producer !== this.#producer || record.requestId !== asked.requestId) return;
    // Asked again, the workstation sends the page again from its first frame.
    if (record.index === 0 && asked.again) Object.assign(asked, { events: [], frames: [], bytes: 0, partial: undefined, again: false });
    // Judged as any frame first: one that breaks the rules is never taken for a frame already received (review r2 M7).
    if (!wellFormed(record, bytes)) return this.#settle('invalid-reply');
    // The whole frame but its hop sequence, every field and its presence: the same frame twice changes nothing and
    // is paid for once, another one in its place breaks the page.
    const { s: _, ...logical } = record as OlderRecord & { s?: unknown };
    const frame = JSON.stringify(logical);
    if ((record.index as number) < asked.frames.length) {
      if (asked.frames[record.index as number] !== frame) this.#settle('invalid-reply');
      return;
    }
    const event = this.#eventOf(record, asked);
    if (event === undefined) return this.#settle('invalid-reply');
    asked.frames.push(frame);
    if (event) asked.events.push(event);
    if (!record.last) return;
    const before = record.before as string | null;
    // A place already read, or the one being read, would give the same pages again and again.
    if (before !== null && (before === this.#next || this.#pages.has(before))) return this.#settle('invalid-reply');
    const page: OlderPage = { events: asked.events, before, partial: asked.partial! };
    // Paid for before it is kept: the first page above the bound of the view is refused, the others stay.
    const cost = Buffer.byteLength(JSON.stringify(page)) + this.#next!.length + PAGE_BYTES;
    if (this.#pages.size >= PAGES || this.#kept + cost > KEPT_BYTES) return this.#settle('limit');
    this.#pages.set(this.#next!, page);
    this.#kept += cost;
    this.#next = page.before ?? undefined;
    this.#settle(page);
  }

  /** Another conversation took over: nothing of the previous one stays, even before the next call. */
  follow(producer: string): void {
    if (producer !== this.#producer) this.#restart(producer);
  }

  /** Who waits is told now. The pages stay for the same producer while the feed lives; its end takes them along. */
  stop(): void {
    for (const answer of [...this.#asked?.waiting ?? []]) answer('replaced');
  }

  #restart(producer: string | undefined): void {
    this.stop();
    this.#pages.clear();
    this.#producer = producer;
    this.#next = '';
    this.#kept = 0;
    this.#over = this.#asked = undefined;
  }

  #settle(value: OlderPage | Over): void {
    const asked = this.#asked;
    this.#asked = undefined;
    // The workstation went on: this place will not be given again in this view.
    if (typeof value === 'string') this.#over = value;
    for (const answer of [...asked?.waiting ?? []]) answer(value);
  }

  /** The event of a well-formed frame: null for the frame of an empty page, undefined for one out of its place. */
  #eventOf(record: OlderRecord, asked: Asked): OlderEvent | null | undefined {
    const { index, event } = record;
    const partial = record.partial as boolean;
    if (index !== asked.frames.length || asked.events.length >= EVENTS || (asked.partial ??= partial) !== partial) return undefined;
    if (!isObject(event)) return null;
    asked.bytes += Buffer.byteLength(JSON.stringify(event));
    // Each event is checked as the live conversation checks it, then projected the same way.
    const source = { v: 1, t: 'sx.event', ch: record.ch, s: 1, sid: record.sid, producer: record.producer, cliSeq: 1,
      kind: event.kind, payload: { turnId: event.turnId, sequence: 1, data: event.data } };
    if (asked.bytes > EVENT_BYTES || !isSxRecord(source) ||
        (event.kind === 'status' && !STATUSES.includes((event.data as Fields).status))) return undefined;
    const projected = project(source as unknown as SourceEvent);
    if (!projected) return undefined;
    const { streamId, eventType, data } = projected;
    if (!isObject(data.message)) return { streamId, eventType, data };
    const { createdAt: _, sequence: __, ...message } = data.message;
    return { streamId, eventType, data: { ...data, message } };
  }
}
