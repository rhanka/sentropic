import type { CatalogueAttachment, CatalogueRow, CatalogueSlice } from '../catalogue/read-model.ts';
import type { BrokerClock, Notice } from './protocol.ts';

/** What the page reads on a row (`src/ui/catalogue/naming.ts`): its name, its state and its last line. */
interface Summary { readonly name: string; readonly state: string; readonly lastLine: string }

const STATES: readonly unknown[] = ['idle', 'busy', 'waiting', 'shell', 'unknown'];
/** When the page cannot read every summary, a session that waits for its owner is said first. */
const FIRST: Readonly<Record<string, number>> = { waiting: 0, busy: 1 };
const SESSIONS = 512;
/** The page reads 32 parts of a list (`src/ui/catalogue/view.ts`); `BrowserCatalogue` packs 16 rows and 8,192 bytes a part. */
const PARTS = 32;
const PART_ROWS = 16;
const RECORD_BYTES = 8192;
const LARGEST = Number.MAX_SAFE_INTEGER;
/** Each notice sends the whole list again to every page: a session that writes must not do it at each line. */
const EVERY_MS = 1_000;
// A control, a hidden sign, a broken letter or a line end: none comes from a conforming workstation.
const UNFIT = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const isLine = (value: unknown, longest: number): value is string =>
  typeof value === 'string' && value.length <= 2 * longest && [...value].length <= longest && !UNFIT.test(value);
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,64}$/.test(value);
/** A share revision as the workstation makes it: 128 bits in base64url, and a string, never a value that coerces to one. */
export const isShareRevision = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);

/**
 * What a workstation says beside its list, for one link and one watch: the state of its sessions and its own
 * name. Shown, never trusted: no right depends on it, and a record that breaks the rules is ignored.
 */
export class Notices {
  readonly #summaries = new Map<string, { readonly shareRevision: string; readonly summary: Summary }>();
  readonly #attachment: CatalogueAttachment;
  readonly #clock: BrokerClock;
  readonly #changed: () => void;
  #name?: string;
  #next = 0;
  #planned = false;
  #beside?: { readonly slice: CatalogueSlice; readonly token?: object; readonly result: CatalogueSlice };
  /** A part without its rows, with the largest sequence, list and part numbers it can carry. */
  readonly #envelope: number;

  constructor(attachment: CatalogueAttachment, clock: BrokerClock, changed: () => void) {
    this.#attachment = attachment;
    this.#clock = clock;
    this.#changed = changed;
    this.#envelope = Buffer.byteLength(JSON.stringify({ v: 1, ch: 1, s: LARGEST, catSeq: LARGEST, nodeId: attachment.nodeId,
      snapId: String(LARGEST), t: 'cat.snapshot.part', part: PARTS, rows: [] }));
  }

  get name(): string | undefined { return this.#name; }

  receive(record: Notice): void {
    if (record.t === 'x-workstation-name') {
      const { name } = record;
      if (!isLine(name, 64) || !name.trim() || Buffer.byteLength(name) > 64 || name === this.#name) return;
      const { nodeId, tenantId, meshId, enrolmentRef } = this.#attachment;
      const told = name.trim().toLowerCase();
      if ([nodeId, tenantId, meshId, enrolmentRef].some((id) => id.toLowerCase() === told)) return;
      this.#name = name;
    } else {
      const { sid, shareRevision, name, state, lastLine } = record;
      if (!isKey(sid) || !isShareRevision(shareRevision) || !isLine(name, 80) || !name.trim() || !isLine(lastLine, 160) ||
          !STATES.includes(state)) return;
      // It can come before its row: it waits here, and only a row of the same share takes it.
      this.#summaries.delete(sid);
      if (this.#summaries.size >= SESSIONS) this.#summaries.delete(this.#summaries.keys().next().value!);
      this.#summaries.set(sid, { shareRevision, summary: { name, state: state as string, lastLine } });
    }
    this.#plan();
  }

  /** What is kept now of the session of this share. A list that waits for room says nothing else (review r2 M11). */
  said(sid: string, shareRevision: unknown): object | undefined {
    const said = this.#summaries.get(sid);
    return said && said.shareRevision === shareRevision ? said.summary : undefined;
  }

  /** The row went: what was said of its session goes with it. True if something was said of it. */
  forget(sid: string): boolean {
    if (!this.#summaries.delete(sid)) return false;
    this.#beside = undefined;
    return true;
  }

  /** The list says that these sessions may not be read any more: what was said of them goes. */
  retire(rows: readonly CatalogueRow[]): void {
    for (const row of rows) if (!row.operable || row.excluded || row.instanceStatus === 'revoked') this.forget(row.sid);
  }

  /**
   * The rows, with what was said of each session that may be read. Every row goes; the summaries that the page
   * could not read in its 32 parts stay out, those of the sessions that wait for their owner last.
   * `token` names what `readable` reads besides the slice.
   */
  beside(slice: CatalogueSlice, readable: (row: CatalogueRow) => boolean, token?: object): CatalogueSlice {
    if (!this.#summaries.size) return slice;
    if (this.#beside?.slice === slice && this.#beside.token === token) return this.#beside.result;
    const rows: CatalogueRow[] = [...slice.rows];
    const bytes = rows.map((row) => Buffer.byteLength(JSON.stringify(row)));
    const told = rows.flatMap((row, at) => {
      const said = this.#summaries.get(row.sid);
      if (!said || said.shareRevision !== row.shareRevision || !readable(row)) return [];
      const full = { ...row, summary: said.summary };
      return [{ at, full, bytes: Buffer.byteLength(JSON.stringify(full)), first: FIRST[said.summary.state] ?? 2 }];
    }).sort((one, other) => one.first - other.first);
    // All of them most often; else one at a time, while the page can still read the whole list.
    const all = [...bytes];
    for (const { at, bytes: size } of told) all[at] = size;
    const fits = this.#parts(all) <= PARTS;
    for (const { at, full, bytes: size } of told) {
      const without = bytes[at]!;
      bytes[at] = size;
      if (fits || this.#parts(bytes) <= PARTS) rows[at] = full;
      else bytes[at] = without;
    }
    const result = { ...slice, rows };
    this.#beside = { slice, token, result };
    return result;
  }

  /** The parts that `BrowserCatalogue` makes of rows of these sizes, at most; Infinity if a row fits in none. */
  #parts(bytes: readonly number[]): number {
    let parts = 0;
    for (let at = 0; at < bytes.length; parts++) {
      let rows = 0;
      // The envelope holds the brackets of the rows; a comma comes before each row after the first.
      for (let size = this.#envelope; rows < PART_ROWS && at + rows < bytes.length; rows++) {
        size += bytes[at + rows]! + (rows ? 1 : 0);
        if (size > RECORD_BYTES) break;
      }
      if (!rows) return Infinity;
      at += rows;
    }
    return parts;
  }

  #plan(): void {
    this.#beside = undefined;
    if (this.#planned) return;
    this.#planned = true;
    this.#clock.schedule(Math.max(0, this.#next - this.#clock.now()), () => {
      this.#planned = false;
      this.#next = this.#clock.now() + EVERY_MS;
      this.#changed();
    });
  }
}
