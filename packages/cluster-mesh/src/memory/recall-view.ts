// Recall, part 2: the block a CLI receives when a session starts and after a
// compaction. Newest first, no ranking, no model. Track stays the source of
// truth: its lines are read live and a source that cannot be read is "unknown".
// Whether a line carries text or a reference is engram's decision, asked for
// every line; a recalled text is one quoted line, attributed to its author.
import type { SessionContextBindingV1 } from '@sentropic/mcp-platform/memory';
import type { SessionFrontProvider } from '../engram-memory/session-front.js';
import type { JournalEntry, JournalReader } from './journal-reader.js';
import { bytes, plain, titleLine, token, turnLine, type Line, type Shown } from './recall-line.js';

/** What a source answered. `reason` is a stable code, never a text of the source. */
export type RecallSource<T> = { readonly state: 'read'; readonly value: T } | { readonly state: 'unknown'; readonly reason: string };
export const unknownSource = (reason: string): { readonly state: 'unknown'; readonly reason: string } => ({ state: 'unknown', reason });

export interface TrackLine { readonly id: string; readonly title: string; readonly state: string }
export interface TrackSlice {
  readonly objectives: RecallSource<readonly (TrackLine & { readonly awaited: boolean })[]>;
  readonly decisions: RecallSource<readonly TrackLine[]>;
}
export interface RecallLane {
  readonly runId: string; readonly name: string; readonly cli: string; readonly state: string; readonly startedAt?: string;
}
/** A period in which nothing was recorded; no end while it lasts. */
export interface RecallInterruption { readonly from: string; readonly to?: string; readonly reason: string }

/** What a host gives the recall. Every part is optional: an absent source is
 * "unknown", and an absent screen keeps the text of other sessions out. */
export interface RecallOptions {
  /** Mask a text for an external reader. `masked` counts the masked passages of
   * the returned text, those masked before recording included; undefined withholds it. */
  readonly screen?: (text: string) => { readonly text: string; readonly masked: number } | undefined;
  readonly track?: () => Promise<TrackSlice>;
  readonly lanes?: () => Promise<RecallSource<readonly RecallLane[]>>;
  readonly interruptions?: () => Promise<RecallSource<readonly RecallInterruption[]>>;
  readonly retentionDays?: number;
  readonly maxEvents?: number;
  /** At most RECALL_MAX_BYTES. */
  readonly maxBytes?: number;
  /** What each source may take; a CLI hook gives the whole call two seconds. */
  readonly sourceTimeoutMs?: number;
  readonly timeZone?: string;
}

export const RECALL_MAX_BYTES = 7_500;
const SOURCE_TIMEOUT_MS = 1_500;

const settle = async <T>(source: (() => Promise<RecallSource<T>>) | undefined, timeoutMs: number): Promise<RecallSource<T>> => {
  if (source === undefined) return unknownSource('not_configured');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([source(), new Promise<RecallSource<T>>((resolve) => {
      timer = setTimeout(() => resolve(unknownSource('timeout')), timeoutMs);
    })]);
  } catch {
    return unknownSource('failed');
  } finally {
    clearTimeout(timer);
  }
};

interface Turn { readonly entry: JournalEntry; readonly text?: string; readonly truncated: boolean }
interface Turns { readonly requests: readonly Turn[]; readonly answers: readonly Turn[]; readonly finals: readonly Turn[] }

const readTurns = async (reader: JournalReader, binding: SessionContextBindingV1): Promise<RecallSource<Turns>> => {
  if (binding.role_ref === undefined) return unknownSource('role_unknown');
  const key = { worktreeId: binding.derived_worktree_id, roleRef: binding.role_ref };
  const texts = async (entries: Promise<readonly JournalEntry[]>): Promise<Turn[]> => {
    const turns: Turn[] = [];
    for (const entry of await entries) turns.push({ entry, truncated: false, ...await reader.read(entry) });
    return turns;
  };
  return { state: 'read', value: {
    requests: await texts(reader.latest(key, 'owner-text', 30)), answers: await texts(reader.latest(key, 'owner-answer', 15)),
    finals: await texts(reader.latestPerSession(key, 'final-answer', 8)),
  } };
};

