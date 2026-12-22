import { describe, expect, it } from 'vitest';
import type { SessionFrontJournal } from '../../src/engram-memory/session-front.js';
import { createJournalReader } from '../../src/memory/journal-reader.js';
import { DAY, fakeJournal, NOW, OTHER_WORKTREE, pseudo, WORKTREE, type FakeTurn } from './journal-fixture.js';

const KEY = { worktreeId: WORKTREE, roleRef: 'CONDUCTOR' };
const readerOf = (turns: readonly FakeTurn[], options: { retentionDays?: number; maxEvents?: number } = {}) => {
  const fake = fakeJournal(turns);
  return { ...fake, reader: createJournalReader({ journal: fake.journal, now: () => NOW, ...options }) };
};
const owner = (text: string, extra: Partial<FakeTurn> = {}): FakeTurn => ({ moment: 'owner-text', text, ...extra });

describe('journal reader', () => {
  it('should list the turns of one moment newest first and read their exact text', async () => {
    const { reader } = readerOf([owner('first'), { moment: 'owner-answer', text: '"Merge?" -> "Oui"' }, owner('second\nligne é'),
      { moment: 'final-answer', text: 'done' }]);
    const requests = await reader.latest(KEY, 'owner-text', 10);
    expect(requests.map((entry) => entry.eventRecordId)).toEqual(['raw_3', 'raw_1']);
    expect(await reader.read(requests[0]!)).toEqual({ text: 'second\nligne é', truncated: false });
    expect((await reader.latest(KEY, 'owner-answer', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_2']);
    expect(requests[0]).toMatchObject({ cli: 'claude', sessionRef: pseudo('claude'), occurredAt: NOW });
  });

  it('should serve only the same worktree and role, and nothing when the role was not recorded', async () => {
    const { reader } = readerOf([owner('mine'), owner('lane', { worktree: OTHER_WORKTREE }), owner('agent', { role: 'AGENTS' }), owner('unknown', { role: null })]);
    expect((await reader.latest(KEY, 'owner-text', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_1']);
    expect(await reader.latest({ ...KEY, roleRef: 'REVIEWER' }, 'owner-text', 10)).toEqual([]);
    expect((await reader.latest({ ...KEY, worktreeId: OTHER_WORKTREE }, 'owner-text', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_2']);
  });

  it('should index a CLI it has never heard of', async () => {
    const { reader } = readerOf([owner('hello', { cli: 'opencode' }), owner('again', { cli: 'owner-next-cli' })]);
    expect((await reader.latest(KEY, 'owner-text', 10)).map((entry) => entry.cli)).toEqual(['owner-next-cli', 'opencode']);
  });

  it('should keep other speakers out of the owner turns', async () => {
    const { reader } = readerOf([owner('peer', { speakerRole: 'user' }), owner('system', { speakerRole: 'system' })]);
    expect(await reader.latest(KEY, 'owner-text', 10)).toEqual([]);
    expect(await reader.latest(KEY, 'final-answer', 10)).toEqual([]);
  });

  it('should give the last final answer of each session', async () => {
    const { reader } = readerOf([{ moment: 'final-answer', session: 'a' }, { moment: 'final-answer', session: 'b', cli: 'muse' }, { moment: 'final-answer', session: 'a' }]);
    expect((await reader.latestPerSession(KEY, 'final-answer', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_3', 'raw_2']);
    expect(await reader.latestPerSession(KEY, 'final-answer', 1)).toHaveLength(1);
  });

  it('should read the journal once, then follow each recorded event', async () => {
    const { reader, calls, append } = readerOf([owner('first')]);
    await reader.latest(KEY, 'owner-text', 10);
    const next = append(owner('second'));
    reader.note(next);
    reader.note(next);
    expect((await reader.latest(KEY, 'owner-text', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_2', 'raw_1']);
    await reader.latest(KEY, 'owner-answer', 10);
    expect(calls).toEqual({ units: 1, events: 2 });
  });

  it('should be ready once the index is built, and not when the journal cannot be read', async () => {
    const { reader, calls, setDown } = readerOf([owner('first'), owner('second')]);
    await reader.ready();
    expect(calls.events).toBe(2);
    const other = readerOf([owner('first')]);
    setDown(true);
    other.setDown(true);
    await reader.ready();
    await expect(other.reader.ready()).rejects.toThrow('down');
  });

  it('should neither serve nor keep scanning turns older than the retention', async () => {
    const old = Array.from({ length: 500 }, (_, index) => owner(`old ${index}`, { at: NOW - 366 * DAY }));
    const { reader, calls } = readerOf([...old, owner('kept', { at: NOW - 364 * DAY })]);
    expect((await reader.latest(KEY, 'owner-text', 1_000)).map((entry) => entry.eventRecordId)).toEqual(['raw_501']);
    expect(calls.events).toBeLessThan(100);
    const short = readerOf([owner('two days old', { at: NOW - 2 * DAY })], { retentionDays: 1 });
    expect(await short.reader.latest(KEY, 'owner-text', 10)).toEqual([]);
  });

  it('should bound the index by count', async () => {
    const { reader, calls, append } = readerOf(Array.from({ length: 50 }, (_, index) => owner(`turn ${index}`)), { maxEvents: 10 });
    expect(await reader.latest(KEY, 'owner-text', 100)).toHaveLength(10);
    expect(calls.events).toBe(10);
    reader.note(append(owner('new')));
    const latest = await reader.latest(KEY, 'owner-text', 100);
    expect(latest).toHaveLength(10);
    expect(latest[0]!.eventRecordId).toBe('raw_51');
  });

  it('should fail while the journal is down and recover afterwards without losing an event', async () => {
    const { reader, setDown, append } = readerOf([owner('first')]);
    setDown(true);
    await expect(reader.latest(KEY, 'owner-text', 10)).rejects.toThrow('down');
    setDown(false);
    expect(await reader.latest(KEY, 'owner-text', 10)).toHaveLength(1);
    setDown(true);
    reader.note(append(owner('noted while down')));
    await expect(reader.latest(KEY, 'owner-text', 10)).rejects.toThrow('down');
    setDown(false);
    expect((await reader.latest(KEY, 'owner-text', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_2', 'raw_1']);
  });

  it('should skip a malformed event and count it, never lose the others', async () => {
    const fake = fakeJournal([owner('good'), owner('no citation'), owner('no payload'), owner('good too')]);
    const journal: SessionFrontJournal = { ...fake.journal,
      eventUnits: async () => [...await fake.journal.eventUnits(), { cursor: 'not a number', idempotencyKey: 'key-1' }],
      readEvent: async (id) => {
        const stored = await fake.journal.readEvent(id);
        if (id === 'raw_2') return { ...stored!, event: { ...stored!.event, payload: { kind: 'speech_turn', speakerRole: 'owner' } } };
        return id === 'raw_3' ? {} as never : stored;
      } };
    const reader = createJournalReader({ journal, now: () => NOW });
    expect((await reader.latest(KEY, 'owner-text', 10)).map((entry) => entry.eventRecordId)).toEqual(['raw_4', 'raw_1']);
    expect(() => reader.note({ eventRecordId: 'raw_1', cursor: 'x' })).not.toThrow();
    expect(await reader.latest(KEY, 'owner-text', 10)).toHaveLength(2);
    expect(await reader.coverage()).toEqual({ older: false, since: NOW, unreadable: 3 });
  });

  it('should say when older turns exist outside the index', async () => {
    const at = (day: number) => ({ at: NOW - day * DAY });
    expect(await readerOf([owner('a', at(2)), owner('b', at(1))]).reader.coverage()).toEqual({ older: false, since: NOW - 2 * DAY, unreadable: 0 });
    expect(await readerOf([owner('a', at(2)), owner('b', at(1))], { maxEvents: 1 }).reader.coverage()).toEqual({ older: true, since: NOW - DAY, unreadable: 0 });
    expect(await readerOf([owner('a', at(400)), owner('b', at(1))]).reader.coverage()).toEqual({ older: true, since: NOW - DAY, unreadable: 0 });
    const full = readerOf([owner('a', at(2))], { maxEvents: 1 });
    full.reader.note(full.append(owner('b', at(1))));
    expect(await full.reader.coverage()).toEqual({ older: true, since: NOW - DAY, unreadable: 0 });
  });
});
