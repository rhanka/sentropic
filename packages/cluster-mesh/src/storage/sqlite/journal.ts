// S1b durable journal lanes on SQLite (plan/09, L3b-S lot S1b).
// The scope outbox lane: committed journal segments, per-consumer fenced
// checkpoints, fence lanes and journal-lane ownership persist inside the
// scope's cm_scopes row (no sidecar table), in the same SQLite transaction
// as the ordinary state, with ownership re-verified before COMMIT. Reopen
// rehydrates the lanes, so replay stays contiguous across close and reopen.

import { StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { RootJournalEvent } from '../staged-state.js';
import { assertLaneIntegrity, type DurableLaneFence } from './fences.js';

export const JOURNAL_LANE_VERSION = '1';

/** Durable per-consumer checkpoint state of the scope outbox. */
export interface DurableConsumerState {
  readonly cursor: number;
  readonly status: 'running' | 'stalled' | 'paused';
  readonly failedEvent: string | null;
  readonly failedReason: string | null;
  readonly failedSeq: number | null;
  readonly scanned: number;
  readonly retryAuthorized: boolean;
  readonly deliveredPoison: boolean;
  readonly actions: readonly { readonly by: string; readonly eventId: string | null; readonly at: string }[];
}

/** The durable lane envelope persisted beside a scope's ordinary state. */
export interface DurableLanes {
  readonly version: string;
  readonly incarnation: string;
  readonly journal: readonly RootJournalEvent[];
  readonly consumers: Readonly<Record<string, DurableConsumerState>>;
  readonly fences: readonly DurableLaneFence[];
  readonly journalLanes: Readonly<Record<string, string>>;
}

const parseSnapshot = (json: string): { lanes?: unknown } => {
  try {
    return JSON.parse(json) as { lanes?: unknown };
  } catch {
    throw new CanonicalOwnershipError('open-refused', 'SQLite scope snapshot is not valid JSON');
  }
};

/** Extract the durable lanes from an encoded scope row; null when the row
 * carries none. An unknown lane version fails closed at load. */
export const decodeDurableLanes = (json: string): DurableLanes | null => {
  const snapshot = parseSnapshot(json);
  if (snapshot?.lanes === undefined) return null;
  const lanes = snapshot.lanes as DurableLanes | null;
  if (
    lanes === null ||
    typeof lanes !== 'object' ||
    lanes.version !== JOURNAL_LANE_VERSION ||
    typeof lanes.incarnation !== 'string' ||
    !Array.isArray(lanes.journal) ||
    !Array.isArray(lanes.fences) ||
    typeof lanes.consumers !== 'object' ||
    lanes.consumers === null ||
    typeof lanes.journalLanes !== 'object' ||
    lanes.journalLanes === null
  ) {
    throw new CanonicalOwnershipError('open-refused', 'SQLite durable lanes have an unknown version');
  }
  return lanes;
};

/** Deep copy of a lane envelope (JSON-safe by construction). */
export const cloneDurableLanes = (lanes: DurableLanes): DurableLanes =>
  JSON.parse(JSON.stringify(lanes)) as DurableLanes;

/** Contiguous replay of a durable journal lane: seq must be dense 1..N, and
 * the window is bounded. */
export const replayDurableJournal = (
  lanes: DurableLanes,
  after: number,
  limit: number,
): { readonly events: readonly RootJournalEvent[]; readonly watermark: number } => {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    throw new StorageInvalidCommandError('durable journal replay requires a bounded window');
  }
  assertLaneIntegrity(lanes);
  const journal = lanes.journal;
  for (let index = 0; index < journal.length; index += 1) {
    if (journal[index]!.seq !== index + 1) throw new StorageInvalidCommandError('durable journal lane is not contiguous');
  }
  if (after > journal.length) throw new StorageInvalidCommandError('durable journal position exceeds watermark');
  return {
    events: journal.slice(after, after + limit).map((event) => ({ ...event })),
    watermark: journal.length,
  };
};