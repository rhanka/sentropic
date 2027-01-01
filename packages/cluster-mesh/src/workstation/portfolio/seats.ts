import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { claimsFile } from '../local/h2a/runtime/governance/claims.js';
import { readProcFrame } from '../local/h2a/runtime/local-files/presence.js';
import { seatWorker } from './seats-worker-port.js';
import { digestUlid } from './ulid.js';

export interface SeatRow {
  readonly sid: string;
  readonly nativeId: string;
  readonly pid: number;
  readonly identity: string;
  readonly folder: string;
  readonly repoFolder?: string;
  readonly labelled: boolean;
}

export interface SeatReading {
  readonly repository?: string;
  readonly conducts: boolean;
  readonly live?: boolean;
  readonly unread?: boolean;
  readonly noFreshPresence?: boolean;
  readonly tool?: { readonly pid: number; readonly startTime: number; readonly ppid: number };
}

export interface SeatPlacement {
  readonly repoId?: string;
  readonly conducts: boolean;
  readonly unread?: boolean;
}

export type SeatBatch = Map<string, SeatReading>;
export type ReadSeats = (rows: readonly SeatRow[], signal: AbortSignal, receive: (batch: SeatBatch) => void) => Promise<SeatBatch>;

const REFRESH_MS = 30_000;
const RETAIN_MS = 5 * 60_000;
// Allow time for two catalogue polls and coalescing within the ten-second display limit.
const JOURNAL_GRACE_MS = 5_500;
const keyOf = (row: SeatRow) => JSON.stringify([row.nativeId, row.pid, row.identity, row.folder, row.repoFolder, row.labelled]);
const unread = { conducts: false, unread: true };
type Snapshot = { key: string; stamp: string; at: number; reading: SeatReading; repoId?: string; changedAt?: number };

function journalStamp(path: string): string {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile() || stat.nlink !== 1n || !lstatSync(dirname(path)).isDirectory())
    throw new Error('Seat journal is unavailable');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function sameTool({ tool }: SeatReading): boolean {
  if (!tool) return false;
  const frame = readProcFrame(tool.pid, true);
  return frame?.startTime === tool.startTime && frame.ppid === tool.ppid;
}

/** Supplies the last completed snapshot without waiting for Git or the election. */
export class SeatReader {
  private readonly key = randomBytes(32);
  private readonly journal: string;
  private readonly worker: ReturnType<typeof seatWorker>;
  private pending?: AbortController;
  private readonly snapshot = new Map<string, Snapshot>();
  private request = '';
  private at = -Infinity;
  private failed = false;
  private readStamp = '';
  private unavailableStamp = '';

  constructor(root: string, env: NodeJS.ProcessEnv, private readonly now = () => performance.now(),
    private readonly read?: ReadSeats, private readonly stillRuns = sameTool) {
    this.journal = claimsFile(root);
    this.worker = seatWorker(root, env);
  }

  clear(): void {
    this.pending?.abort();
    this.pending = undefined;
    this.worker.close();
    this.snapshot.clear();
    this.request = '';
    this.failed = false;
    this.readStamp = '';
    this.unavailableStamp = '';
  }

  private report(error: unknown): void {
    if (!this.failed) console.warn('Conductor seat reading failed:', error instanceof Error ? error.message : 'worker unavailable');
    this.failed = true;
  }

  private accept(batch: SeatBatch, rows: readonly SeatRow[], keys: Map<string, string>, stamp: string, at: number): void {
    for (const { sid, labelled } of rows) {
      const reading = batch.get(sid);
      if (!reading) continue;
      const key = keys.get(sid)!;
      const previous = this.snapshot.get(sid);
      if (reading.noFreshPresence && previous?.reading.conducts &&
          previous.key === key && previous.stamp === stamp && at - previous.at < RETAIN_MS &&
          this.stillRuns(previous.reading)) continue;
      const repoId = labelled && reading.repository && !reading.unread
        ? digestUlid(createHmac('sha256', this.key).update(reading.repository).digest()) : undefined;
      this.snapshot.set(sid, { stamp, at, reading, key, repoId });
    }
  }

  collect(rows: readonly SeatRow[], catalogueSids = rows.map(row => row.sid)): ReadonlyMap<string, SeatPlacement> {
    if (rows.length === 0) {
      this.snapshot.clear();
      this.request = '';
      if (catalogueSids.length === 0) return new Map();
    }
    let stamp = '';
    try { stamp = journalStamp(this.journal); } catch (error) { this.report(error); }
    if (!stamp) {
      this.snapshot.clear();
      this.request = '';
      return new Map(catalogueSids.map(sid => [sid, unread]));
    }
    const keys = new Map(rows.map(row => [row.sid, keyOf(row)]));
    for (const sid of this.snapshot.keys()) if (!keys.has(sid)) this.snapshot.delete(sid);
    const request = JSON.stringify([stamp, [...keys].sort(([left], [right]) => left.localeCompare(right))]);
    const now = this.now();
    if (rows.length > 0 && !this.pending && (this.request !== request || now - this.at >= REFRESH_MS)) {
      this.request = request;
      this.at = now;
      const pending = this.pending = new AbortController();
      const receive = (batch: SeatBatch) => {
        if (!pending.signal.aborted && journalStamp(this.journal) === stamp) {
          this.readStamp = stamp;
          this.accept(batch, rows, keys, stamp, now);
        }
      };
      void (this.read ?? this.worker.read)(rows, pending.signal, receive).then(batch => {
        receive(batch);
        if (!pending.signal.aborted) this.failed = false;
      }).catch(error => {
        if (!pending.signal.aborted) {
          this.unavailableStamp = stamp;
          this.report(error);
        }
      }).finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
    }
    if (this.unavailableStamp === stamp && this.readStamp !== stamp)
      return new Map(catalogueSids.map(sid => [sid, unread]));
    return new Map<string, SeatPlacement>([...keys].map(([sid, key]) => {
      const seat = this.snapshot.get(sid);
      if (seat?.key !== key || now - seat.at >= RETAIN_MS || seat.reading.unread ||
          (this.unavailableStamp === stamp && stamp !== seat.stamp))
        return [sid, unread];
      const current = stamp === seat.stamp;
      if (!current) seat.changedAt ??= now;
      const refreshing = this.pending && seat.changedAt !== undefined && now - seat.changedAt < JOURNAL_GRACE_MS;
      return [sid, { repoId: seat.repoId, conducts: (current || !!refreshing) && seat.reading.conducts && this.stillRuns(seat.reading) }];
    }));
  }
}
