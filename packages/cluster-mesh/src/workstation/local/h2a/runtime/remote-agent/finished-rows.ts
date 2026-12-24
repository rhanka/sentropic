import { CATALOGUE_MAX_ROWS, type CatalogueSessionRow } from './types.js';
import { projectBoundedCatalogue } from './catalogue.js';
import type { SummaryCache } from '../../../../conversation/summary.js';

type Entry = { row: CatalogueSessionRow; aliases: readonly string[]; until: number };

/** In memory across watches, never added to the private open index. */
export class FinishedRows {
  readonly cache: SummaryCache = new Map();
  private live = new Map<string, Entry>();
  private kept = new Map<string, Entry>();

  observe(rows: readonly CatalogueSessionRow[], aliases: ReadonlyMap<string, readonly string[]>) {
    this.live.clear();
    for (const row of rows) {
      const sid = row.sessionId;
      if (!row.shareRevision || row.instanceStatus === 'revoked') continue;
      if (this.matches(row)) continue;
      this.live.set(sid, { row, aliases: aliases.get(sid) ?? [], until: 0 });
    }
    for (const [sid, record] of this.cache) {
      const row = (this.live.get(sid) ?? this.kept.get(sid))?.row;
      if (row?.shareRevision !== record.shareRevision) this.cache.delete(sid);
    }
  }

  exit(sid: string, generation: string, incarnation: string, now: number) {
    const entry = this.live.get(sid);
    if (!entry || entry.row.generation !== generation || entry.row.incarnation !== incarnation) return;
    const row = { ...entry.row, operable: false, workStatus: 'done' };
    this.kept.delete(sid);
    this.kept.set(sid, { ...entry, row, until: now + 30 * 60_000 });
    if (this.kept.size > 16) this.kept.delete(this.kept.keys().next().value!);
  }

  matches(row: CatalogueSessionRow) {
    const kept = this.kept.get(row.sessionId)?.row;
    return !!kept && kept.shareRevision === row.shareRevision && kept.generation === row.generation &&
      kept.incarnation === row.incarnation;
  }

  aliases(sid: string) { return this.kept.get(sid)?.aliases ?? []; }

  candidates(now: number, drop: (sid: string, row: CatalogueSessionRow) => boolean | 'hide') {
    const result: CatalogueSessionRow[] = [];
    for (const [sid, { row, until }] of this.kept) {
      const decision = now >= until || drop(sid, row);
      if (decision === true) {
        this.kept.delete(sid);
        this.cache.delete(sid);
      } else if (!decision) result.push(row);
    }
    return result;
  }

  bound(rows: CatalogueSessionRow[]) {
    const live = rows.filter(row => !this.matches(row));
    const done = rows.filter(row => this.matches(row)).reverse();
    const count = Math.max(0, CATALOGUE_MAX_ROWS - live.length);
    const projection = projectBoundedCatalogue([...live, ...done.slice(0, count)]);
    return { ...projection, truncatedRows: projection.truncatedRows + Math.max(0, done.length - count) };
  }
}
