import type { CatalogueAttachment, CatalogueRow, CatalogueSlice } from '../catalogue/read-model.ts';
import type { BrokerClock, Notice } from './protocol.ts';

/** What the page reads on a row (`src/ui/catalogue/naming.ts`): its name, its state and its last line. */
interface Summary { readonly name: string; readonly state: string; readonly lastLine: string }

const STATES: readonly unknown[] = ['idle', 'busy', 'waiting', 'shell', 'unknown'];
const SESSIONS = 512;
const ROW_BYTES = 7 * 1024;
/** Each notice sends the whole list again to every page: a session that writes must not do it at each line. */
const EVERY_MS = 1_000;
// A control, a hidden sign, a broken letter or a line end: none comes from a conforming workstation.
const UNFIT = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const isLine = (value: unknown, longest: number): value is string =>
  typeof value === 'string' && value.length <= 2 * longest && [...value].length <= longest && !UNFIT.test(value);
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,64}$/.test(value);
/** A share revision as the workstation makes it: 128 bits in base64url. */
const isShare = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);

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

  constructor(attachment: CatalogueAttachment, clock: BrokerClock, changed: () => void) {
    this.#attachment = attachment;
    this.#clock = clock;
    this.#changed = changed;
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
      if (!isKey(sid) || !isShare(shareRevision) || !isLine(name, 80) || !name.trim() || !isLine(lastLine, 160) ||
          !STATES.includes(state)) return;
      // It can come before its row: it waits here, and only a row of the same share takes it.
      this.#summaries.delete(sid);
      if (this.#summaries.size >= SESSIONS) this.#summaries.delete(this.#summaries.keys().next().value!);
      this.#summaries.set(sid, { shareRevision, summary: { name, state: state as string, lastLine } });
    }
    this.#plan();
  }

  /** The row went: what was said of its session goes with it. */
  forget(sid: string): void {
    if (this.#summaries.delete(sid)) this.#beside = undefined;
  }

  /** The list says that these sessions may not be read any more: what was said of them goes. */
  retire(rows: readonly CatalogueRow[]): void {
    for (const row of rows) if (!row.operable || row.excluded || row.instanceStatus === 'revoked') this.forget(row.sid);
  }

  /** The rows, with what was said of each session that may be read. `token` names what `readable` reads besides the slice. */
  beside(slice: CatalogueSlice, readable: (row: CatalogueRow) => boolean, token?: object): CatalogueSlice {
    if (!this.#summaries.size) return slice;
    if (this.#beside?.slice === slice && this.#beside.token === token) return this.#beside.result;
    const result = { ...slice, rows: slice.rows.map((row) => {
      const told = this.#summaries.get(row.sid);
      if (told === undefined || told.shareRevision !== row.shareRevision || !readable(row)) return row;
      const full = { ...row, summary: told.summary };
      // One row that no record can hold would close the connection of the page.
      return Buffer.byteLength(JSON.stringify(full)) <= ROW_BYTES ? full : row;
    }) };
    this.#beside = { slice, token, result };
    return result;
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
