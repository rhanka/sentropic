import { createHmac, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { claimsFile } from '../local/h2a/runtime/governance/claims.js';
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
  readonly repository: string;
  readonly conducts: boolean;
}

export interface SeatPlacement {
  readonly repoId?: string;
  readonly conducts: boolean;
}

type Reading = Map<string, SeatReading>;
type ReadSeats = (rows: readonly SeatRow[], signal: AbortSignal) => Promise<Reading>;
const REFRESH_MS = 30_000;
const keyOf = (row: SeatRow) => JSON.stringify([row.nativeId, row.pid, row.identity, row.folder, row.repoFolder, row.labelled]);

function workerReader(root: string, env: NodeJS.ProcessEnv): ReadSeats {
  return (rows, signal) => new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./seats-worker.js', import.meta.url), { env, workerData: { root, rows }, execArgv: [] });
    worker.unref();
    const stop = () => {
      void worker.terminate();
      reject(signal.reason);
    };
    signal.addEventListener('abort', stop, { once: true });
    const deadline = setTimeout(() => { void worker.terminate(); }, REFRESH_MS).unref();
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      reject(new Error('Seat worker exited before replying'));
    });
  });
}

function journalStamp(path: string): string {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return '';
  if (!stat.isFile()) throw new Error('Seat journal is unavailable');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

/** Supplies the last completed snapshot without waiting for Git or the election. */
export class SeatReader {
  private readonly key = randomBytes(32);
  private readonly journal: string;
  private pending?: AbortController;
  private snapshot = new Map<string, { key: string; placement: SeatPlacement }>();
  private request = '';
  private at = -Infinity;
  private snapshotAt = -Infinity;

  constructor(root: string, env: NodeJS.ProcessEnv, private readonly now = () => performance.now(),
    private readonly read = workerReader(root, env)) {
    this.journal = claimsFile(root);
  }

  clear(): void {
    this.pending?.abort();
    this.pending = undefined;
    this.snapshot.clear();
    this.request = '';
  }

  collect(rows: readonly SeatRow[]): ReadonlyMap<string, SeatPlacement> {
    if (rows.length === 0) {
      this.clear();
      return new Map();
    }
    let stamp: string;
    try { stamp = journalStamp(this.journal); } catch {
      this.clear();
      return new Map();
    }
    const keys = new Map(rows.map(row => [row.sid, keyOf(row)]));
    const request = JSON.stringify([stamp, [...keys].sort(([left], [right]) => left.localeCompare(right))]);
    const now = this.now();
    if (!this.pending && (this.request !== request || now - this.at >= REFRESH_MS)) {
      this.request = request;
      this.at = now;
      const pending = this.pending = new AbortController();
      void this.read(rows, pending.signal).then(reading => {
        if (pending.signal.aborted) return;
        if (journalStamp(this.journal) !== stamp) {
          this.request = '';
          return;
        }
        this.snapshotAt = now;
        this.snapshot = new Map(rows.flatMap(({ sid, labelled }) => {
          const seat = reading.get(sid);
          if (!seat) return [];
          const repo = labelled ? { repoId: digestUlid(createHmac('sha256', this.key).update(seat.repository).digest()) } : {};
          return [[sid, { key: keys.get(sid)!, placement: { ...repo, conducts: seat.conducts } }]];
        }));
      }).catch(() => {
        if (!pending.signal.aborted) this.snapshot.clear();
      }).finally(() => {
        if (this.pending === pending) this.pending = undefined;
      });
    }
    return new Map([...keys].flatMap(([sid, key]) => {
      const seat = this.snapshot.get(sid);
      if (seat?.key !== key || now - this.snapshotAt >= 2 * REFRESH_MS) return [];
      return [[sid, { ...seat.placement, conducts: stamp !== '' && seat.placement.conducts }]];
    }));
  }
}
