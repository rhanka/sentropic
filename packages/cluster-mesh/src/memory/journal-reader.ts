// Recall, part 1: which journal turns may be recalled for one worktree and role.
// The index holds references only; a text is read from the journal when a block
// needs it. The journal is read once, newest first, then followed event by
// event: reading the whole chain at each session start would not scale.
import type { SessionFrontJournal } from '../engram-memory/session-front.js';

/** The turns a CLI hook records, as the recall tells them apart. */
export type JournalMoment = 'owner-text' | 'owner-answer' | 'final-answer';

/** The cited entry id of a recorded turn. Engram's envelope has no field for
 * the moment, and "owner" speaks both typed requests and dialog answers. */
export const journalEntryId = (moment: JournalMoment, id: string): string => `${moment}/${id}`;

export interface JournalEntry {
  readonly eventRecordId: string;
  readonly moment: JournalMoment;
  /** The host id the event names. Any id: the set of CLIs is open. */
  readonly cli: string;
  readonly sessionRef: string;
  /** Milliseconds since the epoch. */
  readonly occurredAt: number;
}

/** A recall never crosses a worktree or a role (engram ruling D5). */
export interface JournalKey {
  readonly worktreeId: string;
  readonly roleRef: string;
}

export interface JournalCoverage {
  /** Older events exist: beyond the retention, or beyond the newest events the index holds. */
  readonly older: boolean;
  /** The date of the oldest turn in the index. */
  readonly since?: number;
  /** Events that are malformed or gone. Each is skipped alone. */
  readonly unreadable: number;
}

export interface JournalReader {
  /** Resolves once the index is built; rejects when the journal cannot be read. */
  ready(): Promise<void>;
  /** Follow one event the journal just recorded. It never throws. */
  note(event: { readonly eventRecordId: string; readonly cursor: string }): void;
  latest(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  latestPerSession(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  /** What the index leaves out, so that a recall can say it. */
  coverage(): Promise<JournalCoverage>;
  /** The recorded text; undefined when the event carried none. */
  read(entry: JournalEntry): Promise<{ readonly text: string; readonly truncated: boolean } | undefined>;
}

export const DEFAULT_RETENTION_DAYS = 365;
const DEFAULT_MAX_EVENTS = 10_000;
/** Events are committed in order but dated by their source: one late delivery does not end the scan, a run of them does. */
const EXPIRED_RUN = 50;
const DAY_MS = 86_400_000;

type Indexed = JournalEntry & JournalKey & { readonly cursor: bigint };
interface Index { readonly entries: readonly Indexed[]; readonly older: boolean; readonly unreadable: number }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;
const positionOf = (cursor: string): bigint | undefined => (/^\d+$/.test(cursor) ? BigInt(cursor) : undefined);

/** `undefined` for an event the recall does not use, `malformed` for an owner turn that names no entry. */
const momentOf = (payload: Readonly<Record<string, unknown>>): JournalMoment | 'malformed' | undefined => {
  if (payload.kind !== 'speech_turn') return undefined;
  if (payload.speakerRole === 'assistant') return 'final-answer';
  if (payload.speakerRole !== 'owner') return undefined;
  const entryId = isRecord(payload.sessionCitation) ? payload.sessionCitation.entryId : undefined;
  if (typeof entryId !== 'string') return 'malformed';
  return entryId.startsWith(journalEntryId('owner-answer', '')) ? 'owner-answer' : 'owner-text';
};

export const createJournalReader = (options: {
  readonly journal: SessionFrontJournal;
  readonly now: () => number;
  readonly retentionDays?: number;
  /** The newest events the index covers. Older turns stay in the journal; what is still open comes from Track, whatever its age. */
  readonly maxEvents?: number;
}): JournalReader => {
  const { journal, now } = options;
  const maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
  const cutoff = () => now() - (options.retentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;

  /** `undefined` when the event cannot be read: one bad event must not hide the others.
   * A journal that does not answer still rejects. */
  const load = async (eventRecordId: string, cursor: bigint): Promise<{ readonly occurredAt: number; readonly entry?: Indexed } | undefined> => {
    const stored = await journal.readEvent(eventRecordId);
    if (!isRecord(stored?.event) || !isRecord(stored.event.payload)) return undefined;
    const { event, origin } = stored;
    const occurredAt = Date.parse(event.occurredAt);
    const moment = momentOf(event.payload);
    if (moment === 'malformed' || Number.isNaN(occurredAt)) return undefined;
    if (moment === undefined || origin === undefined) return { occurredAt };
    return { occurredAt, entry: { eventRecordId, moment, cursor, occurredAt, cli: String(event.payload.hostId), sessionRef: event.sessionRef,
      worktreeId: event.worktreeId, roleRef: origin.roleRef } };
  };

  const build = async (): Promise<Index> => {
    const units = [...await journal.eventUnits()].reverse();
    const entries: Indexed[] = [];
    let [expired, unreadable, older] = [0, 0, units.length > maxEvents];
    for (const { cursor, idempotencyKey } of units.slice(0, maxEvents)) {
      const at = positionOf(cursor);
      const eventRecordId = at === undefined ? undefined : await journal.eventIdOf(idempotencyKey);
      const loaded = at === undefined || eventRecordId === undefined ? undefined : await load(eventRecordId, at);
      if (loaded === undefined) {
        unreadable += 1;
        continue;
      }
      expired = loaded.occurredAt < cutoff() ? expired + 1 : 0;
      if (expired === 0 && loaded.entry !== undefined) entries.push(loaded.entry);
      if (expired > 0) older = true;
      if (expired >= EXPIRED_RUN) break;
    }
    return { entries, older, unreadable };
  };

  // One queue: the build, then each noted event. After a failure the next
  // question builds the index again from the journal, which has every event.
  let index = build();
  index.catch(() => undefined);
  const current = async (): Promise<Index> => {
    const asked = index;
    try {
      return await asked;
    } catch {
      if (index === asked) index = build();
      return index;
    }
  };

  const select = async (key: JournalKey, moment: JournalMoment): Promise<readonly Indexed[]> => {
    const oldest = cutoff();
    return (await current()).entries.filter((entry) => entry.moment === moment && entry.worktreeId === key.worktreeId
      && entry.roleRef === key.roleRef && entry.occurredAt >= oldest);
  };

  return Object.freeze({
    ready: async () => { await current(); },
    note: ({ eventRecordId, cursor }: { readonly eventRecordId: string; readonly cursor: string }) => {
      const at = positionOf(cursor);
      index = index.then(async (known) => {
        const { entries } = known;
        if (entries.some((entry) => entry.eventRecordId === eventRecordId)) return known;
        const loaded = at === undefined ? undefined : await load(eventRecordId, at);
        if (at === undefined || loaded === undefined) return { ...known, unreadable: known.unreadable + 1 };
        if (loaded.entry === undefined) return known;
        const place = entries.findIndex((other) => other.cursor < at);
        const next = place === -1 ? entries.length : place;
        return { ...known, older: known.older || entries.length >= maxEvents,
          entries: [...entries.slice(0, next), loaded.entry, ...entries.slice(next)].slice(0, maxEvents) };
      });
      index.catch(() => undefined);
    },
    latest: async (key: JournalKey, moment: JournalMoment, limit: number) => (await select(key, moment)).slice(0, limit),
    latestPerSession: async (key: JournalKey, moment: JournalMoment, limit: number) => {
      const sessions = new Map<string, JournalEntry>();
      for (const entry of await select(key, moment)) if (!sessions.has(entry.sessionRef)) sessions.set(entry.sessionRef, entry);
      return [...sessions.values()].slice(0, limit);
    },
    coverage: async () => {
      const { entries, older, unreadable } = await current();
      const since = entries[entries.length - 1]?.occurredAt;
      return { older, unreadable, ...(since === undefined ? {} : { since }) };
    },
    read: async (entry: JournalEntry) => {
      const turnText = (await journal.readEvent(entry.eventRecordId))?.turnText;
      return turnText === undefined ? undefined : { text: turnText.text, truncated: turnText.truncatedInProjection };
    },
  });
};
