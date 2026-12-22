// Row representation of one scope: one row per ordinary record, so a flush
// writes what changed instead of the whole scope. Keys and values are JSON
// text: a NUL or a lone surrogate comes back unchanged.

import type { BackendChainRecord, BackendChainState, BackendScopeState } from '../backend.js';
import { createIndexedBackendScopeState } from '../backend.js';
import { StorageInvalidCommandError, StorageUnavailableError } from '../errors.js';
import { IndexedHistory } from '../indexed-history.js';
import { IndexedMap } from '../indexed-map.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteConnection } from './connection.js';

/** `cm_scopes.state` of a scope held in rows. The version 1 reader refuses it. */
export const SQLITE_SCOPE_ROWS_HEADER = JSON.stringify({ version: '2' });
export const SCOPE_ROWS_PER_STATEMENT = 500;
export const SCOPE_BYTES_PER_STATEMENT = 1_048_576;

type ScopeRowId = readonly [kind: string, entryKey: string, seq: number];
type ScopeRow = readonly [...ScopeRowId, value: string];
export interface ScopeChanges {
  readonly upserts: readonly ScopeRow[];
  readonly deletes: readonly ScopeRowId[];
}

const MAP_KINDS = Object.freeze({
  genesis: 'genesis', index: 'index', record: 'records', aggregate: 'aggregates', commit: 'commits',
} as const);
type MapKind = keyof typeof MAP_KINDS;

const indexedMap = <V>(map: Map<string, V>): IndexedMap<V> => {
  if (!(map instanceof IndexedMap)) throw new StorageInvalidCommandError('SQLite scope state requires indexed maps');
  return map;
};
const indexedHistory = (chain: BackendChainState): IndexedHistory<BackendChainRecord> => {
  if (!(chain.records instanceof IndexedHistory)) throw new StorageInvalidCommandError('SQLite scope state requires indexed histories');
  return chain.records;
};
/** The record count makes a missing tail as visible as a hole. */
const chainRow = (chain: BackendChainState): unknown =>
  ({ allocation: chain.allocation, head: chain.head, disposed: chain.disposed, length: chain.records.length });

/** Rows to write and to remove between two roots; `before` null: every row. */
export const scopeChanges = (before: BackendScopeState | null, after: BackendScopeState): ScopeChanges => {
  const upserts: ScopeRow[] = [];
  const deletes: ScopeRowId[] = [];
  const compare = (kind: string, entryKey: string, seq: number, previous: unknown, next: unknown): void => {
    if (next === undefined) { deletes.push([kind, entryKey, seq]); return; }
    const value = JSON.stringify(next);
    if (previous === undefined || JSON.stringify(previous) !== value) upserts.push([kind, entryKey, seq, value]);
  };
  for (const [key, was, now] of indexedMap(after.chains).changesSince(before && indexedMap(before.chains))) {
    const entryKey = JSON.stringify(key);
    compare('chain', entryKey, 0, was ? chainRow(was.value) : undefined, now ? chainRow(now.value) : undefined);
    const records = now ? indexedHistory(now.value) : new IndexedHistory<BackendChainRecord>();
    for (const [seq, previous, next] of records.changesSince(was ? indexedHistory(was.value) : null)) {
      compare('chain-record', entryKey, seq, previous, next);
    }
  }
  for (const [kind, field] of Object.entries(MAP_KINDS)) {
    const previous = before && indexedMap<unknown>(before[field]);
    for (const [key, was, now] of indexedMap<unknown>(after[field]).changesSince(previous)) {
      compare(kind, JSON.stringify(key), 0, was?.value, now?.value);
    }
  }
  return { upserts, deletes };
};

// Every statement is a round trip to the SQLite process: many rows travel in
// one JSON parameter, bounded in rows and in size.
const UPSERT_ROWS = `INSERT INTO cm_scope_rows(scope_key, kind, entry_key, seq, value)
  SELECT ?, value ->> 0, value ->> 1, value ->> 2, value ->> 3 FROM json_each(?) WHERE true
  ON CONFLICT(scope_key, kind, entry_key, seq) DO UPDATE SET value = excluded.value`;
const DELETE_ROWS = `DELETE FROM cm_scope_rows WHERE (scope_key, kind, entry_key, seq) IN
  (SELECT ?, value ->> 0, value ->> 1, value ->> 2 FROM json_each(?))`;

const runBatched = (db: SqliteConnection, sql: string, scopeKey: string, rows: readonly (ScopeRow | ScopeRowId)[]): void => {
  for (let start = 0; start < rows.length;) {
    let end = start;
    for (let bytes = 0; end < rows.length && end - start < SCOPE_ROWS_PER_STATEMENT; end += 1) {
      // As sent: the rows are JSON text inside a JSON request.
      bytes += Buffer.byteLength(JSON.stringify(JSON.stringify(rows[end])));
      if (end > start && bytes > SCOPE_BYTES_PER_STATEMENT) break;
    }
    const { changes } = db.prepare(sql).run(scopeKey, JSON.stringify(rows.slice(start, end)));
    if (Number(changes) !== end - start) {
      throw Object.assign(new StorageUnavailableError('SQLite scope rows diverged from the committed state'), { condition: 'corruption' });
    }
    start = end;
  }
};

/** Runs inside the caller's transaction. */
export const writeScopeChanges = (db: SqliteConnection, scopeKey: string, changes: ScopeChanges): void => {
  runBatched(db, DELETE_ROWS, scopeKey, changes.deletes);
  runBatched(db, UPSERT_ROWS, scopeKey, changes.upserts);
};

// Pages follow the storage order: in key order each row is a random read. A
// page ends at 500 rows, or with the row that reaches the size bound: the
// connection rescans its whole buffer per 64 KiB, so one large reply is slow.
const READ_PAGE = `SELECT position, kind, entry_key AS entryKey, seq, value FROM (
    SELECT *, SUM(length(CAST(value AS BLOB))) OVER (ORDER BY position) AS bytes FROM (
      SELECT rowid AS position, kind, entry_key, seq, value FROM cm_scope_rows
      WHERE rowid > ? AND +scope_key = ? ORDER BY rowid LIMIT ${SCOPE_ROWS_PER_STATEMENT}))
  WHERE bytes - length(CAST(value AS BLOB)) < ${SCOPE_BYTES_PER_STATEMENT} ORDER BY position`;

const refuse = (reason: string): never => {
  throw new CanonicalOwnershipError('open-refused', `SQLite scope rows are malformed: ${reason}`);
};

export const hasScopeRows = (db: SqliteConnection, scopeKey: string): boolean =>
  db.prepare('SELECT 1 AS present FROM cm_scope_rows WHERE scope_key = ? LIMIT 1').get(scopeKey) !== undefined;

interface StoredRow { readonly position: number; readonly kind: string; readonly entryKey: string; readonly seq: number; readonly value: string; }

export const readScopeRows = (db: SqliteConnection, scopeKey: string): BackendScopeState => {
  const state = createIndexedBackendScopeState();
  // Records can come before their chain and out of order: build chains last.
  const chains = new Map<string, Omit<BackendChainState, 'records'> & { readonly length: number }>();
  const records = new Map<string, Map<number, BackendChainRecord>>();
  const parse = (text: string): unknown => {
    try { return JSON.parse(text); } catch { return refuse('a key or a value is not JSON'); }
  };
  const page = db.prepare(READ_PAGE);
  for (let last = Number.MIN_SAFE_INTEGER;;) {
    const rows = page.all(last, scopeKey) as unknown as readonly StoredRow[];
    if (rows.length === 0) break;
    last = rows.at(-1)!.position;
    for (const { kind, entryKey, seq, value } of rows) {
      // The kind comes from the file: check it before a message quotes it.
      if (kind !== 'chain' && kind !== 'chain-record' && !Object.hasOwn(MAP_KINDS, kind)) return refuse('unknown kind');
      const key = parse(entryKey);
      const entry = parse(value);
      if (typeof key !== 'string' || typeof entry !== 'object' || entry === null || Array.isArray(entry)) return refuse(`a ${kind} row has the wrong shape`);
      if (kind === 'chain-record') {
        if (!records.has(key)) records.set(key, new Map());
        records.get(key)!.set(seq, entry as BackendChainRecord);
      } else if (seq !== 0) refuse(`a ${kind} row has a position`);
      else if (kind === 'chain') chains.set(key, entry as BackendChainState & { length: number });
      else (state[MAP_KINDS[kind as MapKind]] as Map<string, unknown>).set(key, entry);
    }
  }
  for (const key of records.keys()) if (!chains.has(key)) refuse('a chain record has no chain');
  for (const [key, { allocation, head, disposed, length }] of chains) {
    const stored = records.get(key) ?? new Map<number, BackendChainRecord>();
    if (stored.size !== length) refuse('chain records do not match their chain');
    const history = new IndexedHistory<BackendChainRecord>();
    for (let seq = 0; seq < length; seq += 1) {
      const record = stored.get(seq);
      if (record?.seq !== seq) return refuse('chain records are not dense');
      history.push(record);
    }
    state.chains.set(key, { allocation, head, disposed, records: history });
  }
  return state;
};
