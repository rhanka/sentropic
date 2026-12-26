import type { CatalogueRow } from '../catalogue/read-model.ts';
import type { BrokerClock, SummaryNotice } from './protocol.ts';
import { readSummary, type PaneSummary } from './pane-summary.ts';

interface Slot {
  raw: CatalogueRow;
  checked?: CatalogueRow;
  frozen: boolean;
  current?: PaneSummary;
  pending?: PaneSummary;
}

// The workstation can retain a finished session for display. The exception
// belongs only here. Nothing writes back into the catalogue or opens a channel.
function eligible(row: CatalogueRow) {
  return (row.operable === true || (row.operable === false && row.workStatus === 'done')) &&
    (row.excluded === undefined || row.excluded === false) &&
    (row.instanceStatus === undefined || row.instanceStatus === 'live') &&
    typeof row.incarnation === 'string' && !!row.incarnation && typeof row.shareRevision === 'string';
}

// The retained row can precede its final notice. Discard the live readings
// immediately and leave the activity absent until the workstation confirms it.
function forRow(row: CatalogueRow, value?: PaneSummary): PaneSummary | undefined {
  if (!value || row.operable) return value;
  const { name, lastLine, activity, model, lastProgressAt } = value;
  return {
    name, lastLine, state: 'unknown',
    ...(activity === 'finished' && { activity }),
    ...(model && { model }),
    ...(lastProgressAt && { lastProgressAt }),
  };
}

/** One watch on one link. A new list freezes the last checked reading until
 * its workspace answers. An unanswered check cannot publish a new reading. */
export class SummaryWatch {
  #slots = new Map<string, Slot>();
  #listed = new Set<string>();
  // A summary can beat the snapshot that first lists it. Keep at most one
  // catalogue's worth, only until the next list, outside the readable slots.
  readonly #early = new Map<string, NonNullable<ReturnType<typeof readSummary>>>();
  readonly #clock: BrokerClock;
  readonly #publish: () => void;
  #next = 0;
  #scheduled = false;

  constructor(clock: BrokerClock, publish: () => void) {
    this.#clock = clock;
    this.#publish = publish;
  }

  receive(record: SummaryNotice, allowEarly = true): void {
    const notice = readSummary(record, this.#clock.now());
    if (!notice) return;
    const { sid, shareRevision, summary } = notice;
    const slot = this.#slots.get(sid);
    if (!slot || slot.raw.shareRevision !== shareRevision) {
      // A replacement revision may arrive before the list changes. It
      // cannot replace the current reading until its own row is checked.
      if (!allowEarly || (!slot && this.#listed.has(sid))) return;
      if (this.#early.size < 512 || this.#early.has(sid)) this.#early.set(sid, notice);
      return;
    }
    if (slot.frozen) {
      slot.pending = summary;
      return;
    }
    slot.current = forRow(slot.raw, summary);
    // Each update sends a whole catalogue. Coalesce across all sessions.
    if (this.#scheduled) return;
    this.#scheduled = true;
    this.#clock.schedule(Math.max(0, this.#next - this.#clock.now()), () => {
      this.#scheduled = false;
      this.#next = this.#clock.now() + 1_000;
      this.#publish();
    });
  }

  checking(rows: readonly CatalogueRow[]): void {
    const next = new Map<string, Slot>();
    this.#listed = new Set(rows.map(row => row.sid));
    for (const raw of rows) {
      if (!eligible(raw)) continue;
      const old = this.#slots.get(raw.sid);
      const early = this.#early.get(raw.sid);
      const same = old && old.raw.generation === raw.generation && old.raw.incarnation === raw.incarnation &&
        old.raw.shareRevision === raw.shareRevision && old.raw.workspaceId === raw.workspaceId;
      const pending = early && early.shareRevision === raw.shareRevision ? early.summary : undefined;
      next.set(raw.sid, same ? { ...old, raw, frozen: true } : { raw, frozen: true, pending });
    }
    this.#early.clear();
    this.#slots = next;
  }

  checked(rows: readonly CatalogueRow[], grace?: ReadonlyMap<string, number>): void {
    const verified = new Map(rows.map(row => [row.sid, row]));
    for (const [sid, slot] of this.#slots) {
      const row = verified.get(sid);
      if (!row) this.forget(sid);
      else if (!grace?.has(sid)) {
        slot.checked = row;
        slot.current = forRow(row, slot.pending ?? slot.current);
        slot.pending = undefined;
        slot.frozen = false;
      }
    }
  }

  forget(sid: string): boolean {
    const published = this.#slots.get(sid)?.current !== undefined;
    this.#early.delete(sid);
    this.#slots.delete(sid);
    return published;
  }

  /** Match the exact checked object. A disabled copy has no reading. */
  get(row: CatalogueRow): PaneSummary | undefined {
    const slot = this.#slots.get(row.sid);
    return slot?.checked === row ? slot.current : undefined;
  }
}
