// A session journal the size of a real one, for the SQLite volume and
// scope-row suites. One event is the three transactions of the memory
// service: the repeated session note, the sealed turn and the event itself.
// It leaves five rows behind: turn, event, receipt, disposition, outbox unit.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import { backendScopeKey, createIndexedBackendScopeState, type BackendScopeState } from '../../src/storage/backend.js';
import { IndexedHistory } from '../../src/storage/indexed-history.js';
import type { RootScopedRuntime } from '../../src/storage/root-facade.js';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import { grantFor } from './authority-corpus.js';

export const JOURNAL_SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };
export const JOURNAL_KEY = backendScopeKey(JOURNAL_SCOPE);
export const JOURNAL_CHAIN = 'session-front-outbox';
const CURSOR = 'cursor/session-front';
const sha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const id = (n: number): string => String(n).padStart(6, '0');
/** About 1,100 characters, different for each event. */
export const eventText = (n: number): string =>
  `event ${id(n)} "décision" ${sha(`event-${n}`).repeat(17)}`.slice(0, 1100);

const utf8 = (data: string) => ({ bytes: { format: 'utf8' as const, data }, contentHash: `sha256:${sha(data)}` });
const outboxUnit = (n: number) => {
  const bytes = JSON.stringify({ cursor: n, kind: 'event', idempotencyKey: `event-${id(n)}` });
  return { id: `session-front-${n}`, bytes, hash: sha(bytes) };
};
const turnOf = (n: number) => ({ key: `turn/${id(n)}`, ...utf8(JSON.stringify({ entryId: id(n), text: eventText(n) })) });
const eventRecordsOf = (n: number) => [
  { key: `event/${id(n)}`, ...utf8(JSON.stringify({ eventId: id(n), sessionRef: 's1', digest: sha(eventText(n)) })) },
  { key: `receipt/${id(n)}`, ...utf8(JSON.stringify({ eventId: id(n), cursor: n })) },
];
const NOTE = { key: 'session/s1', ...utf8('{"sessionId":"s1"}') };

export const bindJournal = (kernel: SqliteKernel): RootScopedRuntime =>
  kernel.bindNew(grantFor({ moduleId: 'session-db', token: 'journal', scope: JOURNAL_SCOPE, operations: ['read', 'write', 'maintain'] })) as RootScopedRuntime;
export const openJournal = (path: string): SqliteKernel =>
  createSqliteKernel({ path, moduleId: 'session-db', cursorSecret: 'journal-secret', incarnation: 'journal' });

const unit = (effects: Partial<AtomicUnit>): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [], ...effects,
});
const apply = (bound: RootScopedRuntime, effects: Partial<AtomicUnit>) =>
  bound.transact({}, async (tx) => { await tx.apply(unit(effects)); });

/** Write event `n` as the service does, on a journal holding events 0 to n-1. */
export const writeEvent = async (bound: RootScopedRuntime, n: number): Promise<void> => {
  await apply(bound, { records: [NOTE] });
  await apply(bound, { records: [turnOf(n)] });
  await apply(bound, {
    records: eventRecordsOf(n),
    updates: [
      { key: `disposition/${id(n)}`, version: 1, value: { format: 'utf8', data: 'pending' } },
      { key: CURSOR, version: n + 1, value: { format: 'utf8', data: String(n) } },
    ],
    appends: [{ chainId: JOURNAL_CHAIN, record: outboxUnit(n),
      expectation: n === 0 ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: outboxUnit(n - 1).hash } }],
  });
};

/** The state `count` calls of writeEvent leave, built without the store. */
export const journalState = (count: number): BackendScopeState => {
  const state = createIndexedBackendScopeState();
  const records = new IndexedHistory<{ id: string; seq: number; hash: string; bytes: string }>();
  if (count === 0) return state;
  state.records.set(NOTE.key, { bytes: NOTE.bytes, contentHash: NOTE.contentHash });
  for (let n = 0; n < count; n += 1) {
    for (const { key, bytes, contentHash } of [turnOf(n), ...eventRecordsOf(n)]) state.records.set(key, { bytes, contentHash });
    state.aggregates.set(`disposition/${id(n)}`, { version: 1, value: { format: 'utf8', data: 'pending' } });
    const { id: unitId, hash, bytes } = outboxUnit(n);
    records.push({ id: unitId, seq: n, hash, bytes });
  }
  state.aggregates.set(CURSOR, { version: count, value: { format: 'utf8', data: String(count - 1) } });
  state.chains.set(JOURNAL_CHAIN, { allocation: String(count), head: records.at(-1)!.hash, disposed: false, records });
  return state;
};

/** Create the store file, close it, then fill it without the store. */
export const seedJournalFile = (path: string, fill: (db: DatabaseSync) => void): void => {
  openJournal(path).close();
  const db = new DatabaseSync(path);
  try { db.exec('BEGIN'); fill(db); db.exec('COMMIT'); } finally { db.close(); }
};

/** The version 1 writer of 0.45.0, kept to make files in the old form. */
export const encodeV1Scope = (state: BackendScopeState): string => JSON.stringify({
  version: '1',
  chains: [...state.chains].map(([key, chain]) => [
    key, { allocation: chain.allocation, head: chain.head, disposed: chain.disposed, records: [...chain.records] },
  ]),
  genesis: [...state.genesis], index: [...state.index], records: [...state.records],
  aggregates: [...state.aggregates], commits: [...state.commits],
});
export const seedV1Journal = (path: string, state: BackendScopeState): string => {
  const header = encodeV1Scope(state);
  seedJournalFile(path, (db) => { db.prepare('INSERT INTO cm_scopes(key, state) VALUES(?, ?)').run(JOURNAL_KEY, header); });
  return header;
};

/** Deterministic pseudo-random integers. */
export const randomFrom = (seed: number) => (limit: number): number => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return Math.floor((seed / 2 ** 32) * limit);
};
