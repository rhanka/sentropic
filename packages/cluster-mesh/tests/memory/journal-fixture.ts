// Synthetic journal for the recall specs: the stored shape of a session-front
// event, without a database. No real conversation is ever used here.
import { createHash } from 'node:crypto';
import type { SessionFrontJournal, StoredSessionFrontEvent } from '../../src/engram-memory/session-front.js';
import { journalEntryId, type JournalMoment } from '../../src/memory/journal-reader.js';

export const NOW = Date.parse('2026-12-22T14:00:00.000Z');
export const DAY = 86_400_000;
export const WORKTREE = `wt:${'1'.repeat(64)}`;
export const OTHER_WORKTREE = `wt:${'2'.repeat(64)}`;
export const pseudo = (name: string): string => `sess_pseudo:${createHash('sha256').update(name).digest('hex').slice(0, 32)}`;

export interface FakeTurn {
  readonly moment: JournalMoment; readonly text?: string; readonly at?: number; readonly cli?: string; readonly session?: string;
  readonly role?: string | null; readonly worktree?: string; readonly speakerRole?: string; readonly truncated?: boolean;
}

export const storedTurn = (turn: FakeTurn, ordinal: number): StoredSessionFrontEvent => {
  const cli = turn.cli ?? 'claude';
  return {
    event: {
      sessionRef: pseudo(turn.session ?? cli), worktreeId: turn.worktree ?? WORKTREE, occurredAt: new Date(turn.at ?? NOW).toISOString(),
      payload: { kind: 'speech_turn', hostId: cli, deliveryPath: 'push-hook', triggerTurnSweep: false,
        speakerRole: turn.speakerRole ?? (turn.moment === 'final-answer' ? 'assistant' : 'owner'),
        sessionCitation: { sessionId: 's', entryId: journalEntryId(turn.moment, String(ordinal)), ordinal, contentDigest: `sha256:${'0'.repeat(64)}` } },
    },
    ...(turn.text === undefined ? {} : { turnText: { text: turn.text, truncatedInProjection: turn.truncated ?? false } }),
    ...(turn.role === null ? {} : { origin: { roleRef: turn.role ?? 'CONDUCTOR' } }),
  };
};

/** An append-only journal that counts what a reader asks of it. */
export const fakeJournal = (turns: readonly FakeTurn[] = []) => {
  const stored: StoredSessionFrontEvent[] = turns.map((turn, index) => storedTurn(turn, index + 1));
  const calls = { units: 0, events: 0 };
  let down = false;
  const up = () => { if (down) throw new Error('the journal is down'); };
  const journal: SessionFrontJournal = {
    eventUnits: async () => { up(); calls.units += 1; return stored.map((_, index) => ({ cursor: String(index + 1), idempotencyKey: `key-${index + 1}` })); },
    eventIdOf: async (idempotencyKey) => { up(); return idempotencyKey.replace('key-', 'raw_'); },
    readEvent: async (eventRecordId) => { up(); calls.events += 1; return stored[Number(eventRecordId.slice(4)) - 1]; },
  };
  return { journal, calls, setDown: (next: boolean) => { down = next; },
    append: (turn: FakeTurn) => { stored.push(storedTurn(turn, stored.length + 1)); return { eventRecordId: `raw_${stored.length}`, cursor: String(stored.length) }; } };
};
