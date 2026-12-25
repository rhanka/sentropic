import type { CatalogueRecord, CatalogueRow, CatalogueSlice } from '../catalogue/read-model.ts';
import { CreditLedger } from './flow.ts';
import type { PaneSummary } from './pane-summary.ts';

const maxRecordBytes = 8192;
const maxParts = 32;
const maxRows = 16;

interface Entry {
  nodeId: string;
  revision: number;
  slice: CatalogueSlice;
  summary?: (row: CatalogueRow, previous?: PaneSummary) => PaneSummary | undefined;
}

interface Snapshot extends Entry {
  selected?: Map<CatalogueRow, PaneSummary>;
  offset: number;
  part: number;
}

const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function priority(summary: PaneSummary): number {
  const state = summary.activity ?? summary.state;
  if (state === 'waiting_human' || state === 'stuck' || state === 'waiting') return 0;
  if (state === 'working' || state === 'busy') return 1;
  return 2;
}

/** The page accepts 32 parts. Keep every row and fit the most urgent
 * summaries first, allowing for the largest sequence numbers on this hop. */
function select(entry: Entry, shown: WeakMap<CatalogueRow, PaneSummary>) {
  const { nodeId, slice: { rows }, summary } = entry;
  if (!summary) return;
  const candidates = rows.flatMap((row, i) => {
    const value = summary(row, shown.get(row));
    return value ? [{ i, row, value, size: bytesOf({ ...row, summary: value }) }] : [];
  });
  if (!candidates.length) return;
  const max = Number.MAX_SAFE_INTEGER;
  const envelope = bytesOf({ v: 1, ch: 1, s: max, catSeq: max, nodeId, snapId: String(max),
    t: 'cat.snapshot.part', part: maxParts, rows: [] });
  const fits = (sizes: number[]) => {
    let parts = 1, count = 0, bytes = envelope;
    for (const size of sizes) {
      if (size + envelope > maxRecordBytes) return false;
      if (count === maxRows || bytes + size + 1 > maxRecordBytes) {
        if (++parts > maxParts) return false;
        count = 0;
        bytes = envelope;
      }
      bytes += size + (count++ ? 1 : 0);
    }
    return true;
  };
  const sizes = rows.map(bytesOf);
  const all = [...sizes];
  for (const { i, size } of candidates) all[i] = size;
  const selected = new Map<CatalogueRow, PaneSummary>();
  const whole = fits(all);
  if (!whole) candidates.sort((a, b) => priority(a.value) - priority(b.value));
  for (const { i, row, value, size } of candidates) {
    const bare = sizes[i]!;
    sizes[i] = size;
    if (whole || fits(sizes)) selected.set(row, value);
    else sizes[i] = bare;
  }
  return selected;
}

export class BrowserCatalogue {
  readonly credit = new CreditLedger();
  readonly #published = new Map<string, number>();
  readonly #shown = new WeakMap<CatalogueRow, PaneSummary>();
  #snapshot?: Snapshot;

  publish(
    entries: Iterable<Entry>,
    write: (record: CatalogueRecord) => boolean,
    nextSequence: () => number,
  ): boolean {
    if (!this.#sendSnapshot(write, nextSequence)) return false;
    for (const entry of entries) {
      if (this.#snapshot || this.#published.get(entry.nodeId) === entry.revision) continue;
      if (!this.credit.canSend(1)) break;
      this.#snapshot = { ...entry, selected: select(entry, this.#shown), offset: 0, part: 0 };
      if (!this.#sendSnapshot(write, nextSequence)) return false;
    }
    return true;
  }

  #sendSnapshot(write: (record: CatalogueRecord) => boolean, nextSequence: () => number): boolean {
    const snapshot = this.#snapshot;
    if (!snapshot) return true;
    const { nodeId, slice, revision } = snapshot;
    const snapId = String(revision);
    while (this.credit.canSend(1)) {
      const catSeq = this.credit.seq + 1;
      const envelope = { v: 1, ch: 1, s: nextSequence(), catSeq, nodeId, snapId } as const;
      let record: CatalogueRecord;
      // Credit may arrive after a withdrawal, a new reading or a new link.
      // Recheck at delivery and charge only the actual bytes sent.
      let rows = slice.rows.slice(snapshot.offset, snapshot.offset + maxRows).map(row => {
        const summary = snapshot.selected?.get(row);
        return summary && snapshot.summary?.(row, this.#shown.get(row)) === summary ? { ...row, summary } : row;
      });
      if (rows.length) {
        record = { ...envelope, t: 'cat.snapshot.part', part: snapshot.part, rows };
        while (rows.length > 1 && bytesOf(record) > maxRecordBytes) {
          rows = rows.slice(0, -1);
          record = { ...record, rows };
        }
      } else {
        record = {
          ...envelope, t: 'cat.snapshot.end', partCount: snapshot.part,
          totalRows: slice.rows.length, truncatedRows: slice.truncatedRows,
        };
      }
      const bytes = bytesOf(record);
      if (bytes > maxRecordBytes) return false;
      if (!this.credit.canSend(bytes)) break;
      if (!write(record)) return false;
      this.credit.sent(bytes);
      if (record.t === 'cat.snapshot.end') {
        this.#published.set(nodeId, revision);
        this.#snapshot = undefined;
        break;
      }
      for (let i = 0; i < rows.length; i++) {
        const row = slice.rows[snapshot.offset + i]!;
        const selected = snapshot.selected?.get(row);
        if (selected && rows[i] !== row) this.#shown.set(row, selected);
        else this.#shown.delete(row);
      }
      snapshot.offset += rows.length;
      snapshot.part++;
    }
    return true;
  }
}
