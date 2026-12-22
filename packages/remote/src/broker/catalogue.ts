import type { CatalogueRecord, CatalogueSlice } from '../catalogue/read-model.ts';
import { CreditLedger } from './flow.ts';

const maxRecordBytes = 8192;

interface Snapshot {
  nodeId: string;
  revision: number;
  slice: CatalogueSlice;
  offset: number;
  part: number;
}

export class BrowserCatalogue {
  readonly credit = new CreditLedger();
  readonly #published = new Map<string, number>();
  #snapshot?: Snapshot;

  publish(
    entries: Iterable<{ nodeId: string; revision: number; slice: CatalogueSlice }>,
    write: (record: CatalogueRecord) => boolean,
    nextSequence: () => number,
  ): boolean {
    if (!this.#sendSnapshot(write, nextSequence)) return false;
    for (const entry of entries) {
      if (this.#snapshot || this.#published.get(entry.nodeId) === entry.revision) continue;
      if (!this.credit.canSend(1)) break;
      this.#snapshot = { ...entry, offset: 0, part: 0 };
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
      let rows = slice.rows.slice(snapshot.offset, snapshot.offset + 16);
      if (rows.length) {
        record = { ...envelope, t: 'cat.snapshot.part', part: snapshot.part, rows };
        while (rows.length > 1 && Buffer.byteLength(JSON.stringify(record)) > maxRecordBytes) {
          rows = rows.slice(0, -1);
          record = { ...record, rows };
        }
      } else {
        record = {
          ...envelope, t: 'cat.snapshot.end', partCount: snapshot.part,
          totalRows: slice.rows.length, truncatedRows: slice.truncatedRows,
          ...(slice.offline ? { offline: true } : {}),
        };
      }
      const bytes = Buffer.byteLength(JSON.stringify(record));
      if (bytes > maxRecordBytes) return false;
      if (!this.credit.canSend(bytes)) break;
      if (!write(record)) return false;
      this.credit.sent(bytes);
      if (record.t === 'cat.snapshot.end') {
        this.#published.set(nodeId, revision);
        this.#snapshot = undefined;
        break;
      }
      snapshot.offset += rows.length;
      snapshot.part++;
    }
    return true;
  }
}
