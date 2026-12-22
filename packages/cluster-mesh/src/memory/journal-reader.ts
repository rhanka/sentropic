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

export interface JournalReader {
  /** Resolves once the index is built; rejects when the journal cannot be read. */
  ready(): Promise<void>;
  /** Follow one event the journal just recorded. It never throws. */
  note(event: { readonly eventRecordId: string; readonly cursor: string }): void;
  latest(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  latestPerSession(key: JournalKey, moment: JournalMoment, limit: number): Promise<readonly JournalEntry[]>;
  /** The recorded text; undefined when the event carried none. */
  read(entry: JournalEntry): Promise<{ readonly text: string; readonly truncated: boolean } | undefined>;
}

export const DEFAULT_RETENTION_DAYS = 365;
const DEFAULT_MAX_EVENTS = 10_000;
/** Events are committed in order but dated by their source: one late delivery does not end the scan, a run of them does. */
const EXPIRED_RUN = 50;
const DAY_MS = 86_400_000;

type Indexed = JournalEntry & JournalKey & { readonly cursor: bigint };

const momentOf = (payload: Readonly<Record<string, unknown>>): JournalMoment | undefined => {
  if (payload.kind !== 'speech_turn') return undefined;
  if (payload.speakerRole === 'assistant') return 'final-answer';
  if (payload.speakerRole !== 'owner') return undefined;
  const { entryId } = payload.sessionCitation as { readonly entryId: string };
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

  /** `undefined` when the event is not a turn the recall uses. */
  const load = async (eventRecordId: string, cursor: bigint): Promise<{ readonly occurredAt: number; readonly entry?: Indexed } | undefined> => {
    const stored = await journal.readEvent(eventRecordId);
    if (stored === undefined) return undefined;
    const { event, origin } = stored;
    const occurredAt = Date.parse(event.occurredAt);
    const moment = momentOf(event.payload);
    if (moment === undefined || origin === undefined) return { occurredAt };
    return { occurredAt, entry: { eventRecordId, moment, cursor, occurredAt, cli: String(event.payload.hostId), sessionRef: event.sessionRef,
      worktreeId: event.worktreeId, roleRef: origin.roleRef } };
  };

  const build = async (): Promise<Indexed[]> => {
    const units = await journal.eventUnits();
    const entries: Indexed[] = [];
    let expired = 0;
    for (let index = units.length - 1; index >= Math.max(0, units.length - maxEvents) && expired < EXPIRED_RUN; index -= 1) {
      const { cursor, idempotencyKey } = units[index]!;
      const eventRecordId = await journal.eventIdOf(idempotencyKey);
      const loaded = eventRecordId === undefined ? undefined : await load(eventRecordId, BigInt(cursor));
      if (loaded === undefined) continue;
      expired = loaded.occurredAt < cutoff() ? expired + 1 : 0;
      if (expired === 0 && loaded.entry !== undefined) entries.push(loaded.entry);
    }
    return entries;
  };

  // One queue: the build, then each noted event. After a failure the next
  // question builds the index again from the journal, which has every event.
  let index = build();
  index.catch(() => undefined);
  const current = async (): Promise<readonly Indexed[]> => {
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
    return (await current()).filter((entry) => entry.moment === moment && entry.worktreeId === key.worktreeId
      && entry.roleRef === key.roleRef && entry.occurredAt >= oldest);
  };

  return Object.freeze({
    ready: async () => { await current(); },
    note: ({ eventRecordId, cursor }: { readonly eventRecordId: string; readonly cursor: string }) => {
      const at = BigInt(cursor);
      index = index.then(async (entries) => {
        if (entries.some((entry) => entry.cursor === at)) return entries;
        const entry = (await load(eventRecordId, at))?.entry;
        if (entry === undefined) return entries;
        const place = entries.findIndex((other) => other.cursor < at);
        const older = place === -1 ? entries.length : place;
        return [...entries.slice(0, older), entry, ...entries.slice(older)].slice(0, maxEvents);
      });
      index.catch(() => undefined);
    },
    latest: async (key: JournalKey, moment: JournalMoment, limit: number) => (await select(key, moment)).slice(0, limit),
    latestPerSession: async (key: JournalKey, moment: JournalMoment, limit: number) => {
      const sessions = new Map<string, JournalEntry>();
      for (const entry of await select(key, moment)) if (!sessions.has(entry.sessionRef)) sessions.set(entry.sessionRef, entry);
      return [...sessions.values()].slice(0, limit);
    },
    read: async (entry: JournalEntry) => {
      const turnText = (await journal.readEvent(entry.eventRecordId))?.turnText;
      return turnText === undefined ? undefined : { text: turnText.text, truncated: turnText.truncatedInProjection };
    },
  });
};
