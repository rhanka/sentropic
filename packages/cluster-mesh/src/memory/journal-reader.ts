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

/** What the turns of one worktree and role lack. Nothing here tells about the turns of another one. */
export interface JournalCoverage {
  /** Some of its turns are older than the retention, or left the index. */
  readonly older: boolean;
  /** The date of its oldest turn that can be recalled. */
  readonly since?: number;
  /** Its events that are malformed. */
  readonly unreadable: number;
  /** Events that are malformed or gone, and do not say whose they are. */
  readonly unattributed: number;
  /** The scan ended before the first event of the journal: what is beyond may be anyone's. */
  readonly unread: boolean;
}

export interface JournalReader {
  /** Resolves once the index is built; rejects when the journal cannot be read. */
  ready(): Promise<void>;
  /** Follow one event the journal just recorded. It never throws. */
  note(event: { readonly eventRecordId: string; readonly cursor: string }): void;
  latest(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  latestPerSession(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  /** What the index leaves out, so that a recall can say it. */
  coverage(key: JournalKey): Promise<JournalCoverage>;
  /** The recorded text; undefined when the event carried none. */
  read(entry: JournalEntry): Promise<{ readonly text: string; readonly truncated: boolean } | undefined>;
}

export const DEFAULT_RETENTION_DAYS = 365;
const DEFAULT_MAX_EVENTS = 10_000;
/** Events are committed in order but dated by their source: one late delivery does not end the scan, a run of them does. */
const EXPIRED_RUN = 50;
const DAY_MS = 86_400_000;

type Indexed = JournalEntry & JournalKey & { readonly cursor: bigint };
/** `occurredAt` is absent when the event cannot be used; `key` says whose it is, when it tells. */
interface Loaded { readonly occurredAt?: number; readonly entry?: Indexed; readonly key?: string }
interface Index {
  readonly entries: readonly Indexed[];
  /** The keys that have turns outside `entries`. */
  readonly older: Set<string>;
  /** Each unreadable event once, with its key when it tells. */
  readonly unreadable: Map<string, string | undefined>;
  readonly unread: boolean;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null;
const keyOf = ({ worktreeId, roleRef }: JournalKey): string => JSON.stringify([worktreeId, roleRef]);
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

  const load = async (eventRecordId: string, cursor: bigint | undefined): Promise<Loaded> => {
    const stored = await journal.readEvent(eventRecordId);
    if (!isRecord(stored?.event)) return {};
    const { event, origin } = stored;
    const owned = origin === undefined || typeof event.worktreeId !== 'string' ? {} : { key: keyOf({ worktreeId: event.worktreeId, roleRef: origin.roleRef }) };
    const occurredAt = Date.parse(event.occurredAt);
    const moment = isRecord(event.payload) ? momentOf(event.payload) : 'malformed';
    if (moment === 'malformed' || Number.isNaN(occurredAt) || cursor === undefined) return owned;
    if (moment === undefined || origin === undefined) return { occurredAt };
    return { occurredAt, entry: { eventRecordId, moment, cursor, occurredAt, cli: String(event.payload.hostId), sessionRef: event.sessionRef,
      worktreeId: event.worktreeId, roleRef: origin.roleRef } };
  };

  const build = async (): Promise<Index> => {
    const units = [...await journal.eventUnits()].reverse();
    const entries: Indexed[] = [];
    const older = new Set<string>();
    const unreadable = new Map<string, string | undefined>();
    const failures: unknown[] = [];
    let [expired, scanned] = [0, 0];
    for (const { cursor, idempotencyKey } of units.slice(0, maxEvents)) {
      scanned += 1;
      let id = idempotencyKey;
      let loaded: Loaded = {};
      try {
        const eventRecordId = await journal.eventIdOf(idempotencyKey);
        if (eventRecordId !== undefined) {
          id = eventRecordId;
          loaded = await load(eventRecordId, positionOf(cursor));
        }
      } catch (error) {
        failures.push(error);
      }
      if (loaded.occurredAt === undefined) {
        unreadable.set(id, loaded.key);
        continue;
      }
      expired = loaded.occurredAt < cutoff() ? expired + 1 : 0;
      if (loaded.entry !== undefined) {
        if (expired === 0) entries.push(loaded.entry);
        else older.add(keyOf(loaded.entry));
      }
      if (expired >= EXPIRED_RUN) break;
    }
    // One bad event must not hide the others; a journal where every read fails is down, not empty.
    if (scanned > 0 && failures.length === scanned) throw failures[0];
    return { entries, older, unreadable, unread: scanned < units.length };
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
      index = index.then(async (known) => {
        const { entries, older, unreadable } = known;
        if (entries.some((entry) => entry.eventRecordId === eventRecordId)) return known;
        const { occurredAt, entry, key } = await load(eventRecordId, positionOf(cursor));
        if (occurredAt === undefined) unreadable.set(eventRecordId, key);
        else unreadable.delete(eventRecordId);
        if (entry === undefined) return known;
        const place = entries.findIndex((other) => other.cursor < entry.cursor);
        const next = place === -1 ? entries.length : place;
        const all = [...entries.slice(0, next), entry, ...entries.slice(next)];
        for (const left of all.slice(maxEvents)) older.add(keyOf(left));
        return { ...known, entries: all.slice(0, maxEvents) };
      });
      index.catch(() => undefined);
    },
    latest: async (key: JournalKey, moment: JournalMoment, limit: number) => (await select(key, moment)).slice(0, limit),
    latestPerSession: async (key: JournalKey, moment: JournalMoment, limit: number) => {
      const sessions = new Map<string, JournalEntry>();
      for (const entry of await select(key, moment)) if (!sessions.has(entry.sessionRef)) sessions.set(entry.sessionRef, entry);
      return [...sessions.values()].slice(0, limit);
    },
    coverage: async (key: JournalKey) => {
      const { entries, older, unreadable, unread } = await current();
      const name = keyOf(key);
      const oldest = cutoff();
      const dates = entries.filter((entry) => keyOf(entry) === name).map((entry) => entry.occurredAt);
      const kept = dates.filter((date) => date >= oldest);
      const bad = [...unreadable.values()];
      return { older: older.has(name) || kept.length < dates.length, unread, unreadable: bad.filter((owner) => owner === name).length,
        unattributed: bad.filter((owner) => owner === undefined).length, ...(kept.length === 0 ? {} : { since: Math.min(...kept) }) };
    },
    read: async (entry: JournalEntry) => {
      const turnText = (await journal.readEvent(entry.eventRecordId))?.turnText;
      return turnText === undefined ? undefined : { text: turnText.text, truncated: turnText.truncatedInProjection };
    },
  });
};
