// Canonical schema for SQLite-owned tables created outside the migration
// assets (engine, state backend, fences, journal, migration ledger). Every
// such table is created from the single canonical DDL below, and a
// pre-existing table is validated against its canonical columns, indexes
// and normalized DDL (CHECKs, STRICT/WITHOUT ROWID flags included) before
// use, so a malformed CREATE TABLE IF NOT EXISTS survivor is refused as
// schema drift instead of being trusted as the baseline.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class SqliteSchemaDriftError extends Error {
  readonly code = 'schema-drift' as const;
  readonly expectedFingerprint: string;
  readonly actualFingerprint: string;
  constructor(expectedFingerprint: string, actualFingerprint: string) {
    super(`SQLite schema drift detected: expected ${expectedFingerprint}, actual ${actualFingerprint}`);
    this.expectedFingerprint = expectedFingerprint;
    this.actualFingerprint = actualFingerprint;
    this.name = 'SqliteSchemaDriftError';
  }
}

interface SchemaDb {
  exec(sql: string): unknown;
  prepare(sql: string): { get(...args: unknown[]): unknown; all(...args: unknown[]): readonly unknown[] };
}

export const SQLITE_OWNED_TABLE_DDL: Readonly<Record<string, string>> = Object.freeze({
  cm_meta: 'CREATE TABLE IF NOT EXISTS cm_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  cm_ownership:
    'CREATE TABLE IF NOT EXISTS cm_ownership(id INTEGER PRIMARY KEY CHECK(id = 1), instance_id TEXT NOT NULL, epoch TEXT NOT NULL)',
  cm_scopes: 'CREATE TABLE IF NOT EXISTS cm_scopes(key TEXT PRIMARY KEY, state TEXT NOT NULL)',
  cm_scope_rows:
    'CREATE TABLE IF NOT EXISTS cm_scope_rows(scope_key TEXT NOT NULL, kind TEXT NOT NULL, entry_key TEXT NOT NULL, seq INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope_key, kind, entry_key, seq))',
  cm_writer_fences:
    'CREATE TABLE IF NOT EXISTS cm_writer_fences(scope_key TEXT NOT NULL, fence_id TEXT NOT NULL, owner_id TEXT NOT NULL, epoch TEXT NOT NULL, incarnation TEXT NOT NULL, expires_at TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(scope_key, fence_id))',
  cm_journal_lanes:
    'CREATE TABLE IF NOT EXISTS cm_journal_lanes(scope_key TEXT NOT NULL, owner_id TEXT NOT NULL, fence_id TEXT NOT NULL, PRIMARY KEY(scope_key, owner_id))',
  cm_journal_watermarks:
    'CREATE TABLE IF NOT EXISTS cm_journal_watermarks(scope_key TEXT PRIMARY KEY, incarnation TEXT NOT NULL, stream_incarnation TEXT NOT NULL, watermark INTEGER NOT NULL, retained_after INTEGER NOT NULL DEFAULT 0)',
  cm_journal_events:
    'CREATE TABLE IF NOT EXISTS cm_journal_events(scope_key TEXT NOT NULL, seq INTEGER NOT NULL, event_id TEXT NOT NULL, commit_id TEXT NOT NULL, operation_key TEXT, segment_from INTEGER, segment_to INTEGER, payload_json TEXT NOT NULL, committed_at TEXT NOT NULL, PRIMARY KEY(scope_key, seq))',
  cm_journal_consumers:
    'CREATE TABLE IF NOT EXISTS cm_journal_consumers(scope_key TEXT NOT NULL, consumer TEXT NOT NULL, cursor INTEGER NOT NULL, scanned INTEGER NOT NULL, status TEXT NOT NULL, failed_event TEXT, failed_reason TEXT, failed_seq INTEGER, retry_authorized INTEGER NOT NULL, delivered_poison INTEGER NOT NULL, resync_required INTEGER NOT NULL DEFAULT 0, actions_json TEXT NOT NULL, PRIMARY KEY(scope_key, consumer))',
  cm_journal_snapshots:
    "CREATE TABLE IF NOT EXISTS cm_journal_snapshots(scope_key TEXT NOT NULL, snapshot_root TEXT NOT NULL, consumer TEXT NOT NULL, owner_id TEXT NOT NULL, incarnation TEXT NOT NULL DEFAULT '', journal_seq INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0, rows_json TEXT NOT NULL, PRIMARY KEY(scope_key, snapshot_root))",
  cm_sqlite_migrations:
    "CREATE TABLE IF NOT EXISTS cm_sqlite_migrations(id TEXT PRIMARY KEY, asset_order INTEGER NOT NULL, from_version INTEGER NOT NULL, to_version INTEGER NOT NULL, checksum TEXT NOT NULL, applied_checksum TEXT NOT NULL, schema_fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending', 'complete')), applied_at TEXT NOT NULL)",
});

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const canonicalDdlOf = (table: string): string => {
  const ddl = SQLITE_OWNED_TABLE_DDL[table];
  if (!ddl || !/^[a-z_]+$/.test(table)) throw new Error(`unknown owned SQLite table: ${table}`);
  return ddl;
};

const columnInfoOf = (db: SchemaDb, table: string): readonly (readonly unknown[])[] => {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as readonly {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }[];
  return rows
    .map((row) => [row.name, (row.type ?? '').toUpperCase(), Number(row.notnull), row.dflt_value, Number(row.pk)] as const)
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
};

export const createOwnedTableIfAbsent = (db: SchemaDb, table: string): void => {
  db.exec(canonicalDdlOf(table));
};

const normalizeTableSql = (sql: string): string =>
  sql
    .replace(/["`]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),])\s*/g, '$1')
    .trim();

interface OwnedTableSchemaInfo {
  readonly columns: ReturnType<typeof columnInfoOf>;
  readonly indexes: readonly (readonly unknown[])[];
  readonly sql: string | null;
}

const indexInfoOf = (db: SchemaDb, table: string): readonly (readonly unknown[])[] => {
  const indexes = db.prepare(`PRAGMA index_list(${table})`).all() as readonly {
    name: string;
    unique: number;
    origin: string;
    partial: number;
  }[];
  return indexes
    .map((index) => {
      const cols = db.prepare(`PRAGMA index_xinfo("${index.name.replace(/"/g, '""')}")`).all() as readonly {
        seqno: number;
        cid: number;
        name: string | null;
        desc: number;
        coll: string;
        key: number;
      }[];
      return [
        index.name,
        Number(index.unique),
        index.origin,
        Number(index.partial ?? 0),
        cols.map((col) => [Number(col.seqno), col.cid, col.name, Number(col.desc), col.coll, Number(col.key)] as const),
      ] as const;
    })
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
};

const tableSqlOf = (db: SchemaDb, table: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { sql: string | null }
    | undefined;
  return row?.sql ? normalizeTableSql(row.sql) : null;
};

const schemaInfoOf = (db: SchemaDb, table: string): OwnedTableSchemaInfo => ({
  columns: columnInfoOf(db, table),
  indexes: indexInfoOf(db, table),
  sql: tableSqlOf(db, table),
});

interface ExpectedOwnedTableSchema {
  readonly info: OwnedTableSchemaInfo;
  readonly fingerprint: string;
}

const expectedSchemaCache = new Map<string, ExpectedOwnedTableSchema>();

const expectedSchemaOf = (table: string): ExpectedOwnedTableSchema => {
  const cached = expectedSchemaCache.get(table);
  if (cached) return cached;
  const mem = new DatabaseSync(':memory:');
  try {
    mem.exec(canonicalDdlOf(table));
    const info = schemaInfoOf(mem as unknown as SchemaDb, table);
    const entry: ExpectedOwnedTableSchema = Object.freeze({ info, fingerprint: digest(JSON.stringify(info)) });
    expectedSchemaCache.set(table, entry);
    return entry;
  } finally {
    mem.close();
  }
};

export const assertCanonicalOwnedTable = (db: SchemaDb, table: string): void => {
  const expected = expectedSchemaOf(table);
  const actual = schemaInfoOf(db, table);
  if (JSON.stringify(actual) !== JSON.stringify(expected.info)) {
    throw new SqliteSchemaDriftError(expected.fingerprint, digest(JSON.stringify(actual)));
  }
};

export const ensureCanonicalOwnedTable = (db: SchemaDb, table: string): void => {
  createOwnedTableIfAbsent(db, table);
  assertCanonicalOwnedTable(db, table);
};
