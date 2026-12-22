// Row representation of one scope: one row per ordinary record, so a flush
// writes what changed instead of the whole scope. Keys and values are JSON
// text: a NUL or a lone surrogate comes back unchanged.

import type { BackendChainRecord, BackendChainState, BackendScopeState } from '../backend.js';
import { StorageInvalidCommandError, StorageUnavailableError } from '../errors.js';
import { IndexedHistory } from '../indexed-history.js';
import { IndexedMap } from '../indexed-map.js';
import type { SqliteConnection } from './connection.js';

/** `cm_scopes.state` of a scope held in rows. The version 1 reader refuses it. */
export const SQLITE_SCOPE_ROWS_HEADER = JSON.stringify({ version: '2' });
export const SCOPE_ROWS_PER_STATEMENT = 500;
export const SCOPE_CHARS_PER_STATEMENT = 1_048_576;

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
    for (let chars = 0; end < rows.length && end - start < SCOPE_ROWS_PER_STATEMENT; end += 1) {
      chars += rows[end]![1].length + (rows[end]![3]?.length ?? 0);
      if (end > start && chars > SCOPE_CHARS_PER_STATEMENT) break;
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
