// Row 17 (S3) — Durable SQLite schema migrations, bootstrap, upgrade, drift
// detection and interrupted-migration reconciliation (SPEC_L3A §14.1, §16.1).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { StorageInvalidCommandError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteEngine } from './engine.js';

export interface SqliteAsset {
  readonly id: string;
  readonly file: string;
  readonly order: number;
  readonly dialect: 'sqlite';
  readonly mode: 'transactional';
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly requires: readonly string[];
  readonly checksum: string;
  readonly sql: string;
}

export interface SqliteMigrationReceipt {
  readonly id: string;
  readonly order: number;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly checksum: string;
  readonly appliedChecksum: string;
  readonly schemaFingerprint: string;
  readonly status: 'complete';
  readonly appliedAt: string;
}

export class SqliteSchemaDriftError extends Error {
  readonly code = 'schema-drift' as const;
  constructor(
    readonly expectedFingerprint: string,
    readonly actualFingerprint: string,
  ) {
    super(`SQLite schema drift detected: expected ${expectedFingerprint}, actual ${actualFingerprint}`);
    this.name = 'SqliteSchemaDriftError';
  }
}

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const validateAssetChain = (assets: readonly SqliteAsset[]): void => {
  const seen = new Set<string>();
  let previousId: string | undefined;
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i]!;
    if (
      seen.has(asset.id) ||
      asset.order !== i + 1 ||
      asset.fromVersion !== i ||
      asset.toVersion !== i + 1 ||
      asset.dialect !== 'sqlite' ||
      asset.mode !== 'transactional' ||
      digest(asset.sql) !== asset.checksum ||
      asset.requires.some((req) => !seen.has(req))
    ) {
      throw new StorageInvalidCommandError(`invalid SQLite migration asset chain at ${asset.id}`);
    }
    const expectedReq = previousId ? [previousId] : [];
    if (JSON.stringify(asset.requires) !== JSON.stringify(expectedReq)) {
      throw new StorageInvalidCommandError(`invalid SQLite migration prerequisites at ${asset.id}`);
    }
    seen.add(asset.id);
    previousId = asset.id;
  }
};

export const loadSqliteAssets = (): readonly SqliteAsset[] => {
  const dir = new URL('../../../assets/storage/sqlite/', import.meta.url);
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')) as {
    version: number;
    assets: Omit<SqliteAsset, 'sql'>[];
  };
  if (manifest.version !== 1 || !Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    throw new StorageInvalidCommandError('invalid SQLite migration manifest');
  }
  const assets: SqliteAsset[] = [];
  for (const entry of manifest.assets) {
    if (!/^\d{3}-[a-z-]+\.sql$/.test(entry.file)) {
      throw new StorageInvalidCommandError(`invalid SQLite migration filename: ${entry.file}`);
    }
    const sql = readFileSync(new URL(entry.file, dir), 'utf8');
    if (digest(sql) !== entry.checksum) {
      throw new StorageInvalidCommandError(`SQLite migration checksum mismatch: ${entry.id}`);
    }
    assets.push(Object.freeze({ ...entry, requires: Object.freeze([...entry.requires]), sql }));
  }
  validateAssetChain(assets);
  return Object.freeze(assets);
};

const ownedObjectsOf = (assets: readonly SqliteAsset[]): readonly { readonly type: 'table' | 'index'; readonly name: string }[] => {
  const objects: { type: 'table' | 'index'; name: string }[] = [];
  const seen = new Set<string>();
  for (const asset of assets) {
    for (const match of asset.sql.matchAll(/CREATE\s+(TABLE|INDEX)\s+IF\s+NOT\s+EXISTS\s+([a-zA-Z0-9_]+)/gi)) {
      const type = match[1]!.toLowerCase() as 'table' | 'index';
      const name = match[2]!;
      const key = `${type}:${name}`;
      if (!seen.has(key)) {
        seen.add(key);
        objects.push({ type, name });
      }
    }
  }
  objects.sort((a, b) => (a.type < b.type ? -1 : a.type > b.type ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return objects;
};

const computeDbSchemaFingerprint = (
  db: { prepare(sql: string): Pick<StatementSync, 'get'> },
  assets: readonly SqliteAsset[],
): string => {
  const owned = ownedObjectsOf(assets);
  const rows: [string, string, string | null, string | null][] = [];
  const stmt = db.prepare('SELECT type, name, tbl_name AS tblName, sql FROM sqlite_master WHERE type = ? AND name = ?');
  for (const obj of owned) {
    const found = stmt.get(obj.type, obj.name) as
      | { type: string; name: string; tblName: string; sql: string | null }
      | undefined;
    if (found) {
      const normalizedSql = found.sql ? found.sql.replace(/\s+/g, ' ').trim() : null;
      rows.push([found.type, found.name, found.tblName, normalizedSql]);
    } else {
      rows.push([obj.type, obj.name, null, null]);
    }
  }
  return digest(JSON.stringify(rows));
};

export const computeCanonicalSqliteSchemaFingerprint = (assets: readonly SqliteAsset[]): string => {
  const mem = new DatabaseSync(':memory:');
  try {
    for (const asset of assets) {
      mem.exec(asset.sql);
    }
    return computeDbSchemaFingerprint(mem, assets);
  } finally {
    mem.close();
  }
};

export const computeSqliteSchemaFingerprint = (engine: SqliteEngine, assets: readonly SqliteAsset[]): string => {
  engine.assertOwnership();
  return computeDbSchemaFingerprint(engine.db, assets);
};

const ensureMigrationTable = (engine: SqliteEngine): void => {
  engine.db.exec(`
    CREATE TABLE IF NOT EXISTS cm_sqlite_migrations (
      id TEXT PRIMARY KEY,
      asset_order INTEGER NOT NULL,
      from_version INTEGER NOT NULL,
      to_version INTEGER NOT NULL,
      checksum TEXT NOT NULL,
      applied_checksum TEXT NOT NULL,
      schema_fingerprint TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'complete')),
      applied_at TEXT NOT NULL
    );
  `);
};

interface MigrationDbRow {
  id: string;
  asset_order: number;
  from_version: number;
  to_version: number;
  checksum: string;
  applied_checksum: string;
  schema_fingerprint: string;
  status: 'pending' | 'complete';
  applied_at: string;
}

const readMigrationRows = (engine: SqliteEngine): readonly MigrationDbRow[] =>
  engine.db
    .prepare(
      `SELECT id, asset_order, from_version, to_version, checksum, applied_checksum,
              schema_fingerprint, status, applied_at
       FROM cm_sqlite_migrations
       ORDER BY asset_order ASC`,
    )
    .all() as unknown as readonly MigrationDbRow[];

export const verifySqliteInstallation = (engine: SqliteEngine, assets: readonly SqliteAsset[] = loadSqliteAssets()): void => {
  engine.assertOwnership();
  validateAssetChain(assets);
  ensureMigrationTable(engine);
  const rows = readMigrationRows(engine);
  if (rows.length !== assets.length) {
    throw new StorageInvalidCommandError(
      `SQLite migration count mismatch: expected ${assets.length}, found ${rows.length}`,
    );
  }
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i]!;
    const row = rows[i]!;
    if (
      row.id !== asset.id ||
      Number(row.asset_order) !== asset.order ||
      Number(row.from_version) !== asset.fromVersion ||
      Number(row.to_version) !== asset.toVersion ||
      row.checksum !== asset.checksum ||
      row.applied_checksum !== asset.checksum ||
      row.status !== 'complete'
    ) {
      throw new StorageInvalidCommandError(`SQLite migration receipt invalid or incomplete for ${asset.id}`);
    }
  }
  const expected = rows.at(-1)?.schema_fingerprint ?? '';
  const canonical = computeCanonicalSqliteSchemaFingerprint(assets);
  const actual = computeSqliteSchemaFingerprint(engine, assets);
  if (actual !== canonical) {
    throw new SqliteSchemaDriftError(canonical, actual);
  }
  if (expected !== actual) {
    throw new SqliteSchemaDriftError(expected, actual);
  }
};

/** Applies pending SQLite assets transactionally, verifying any already-complete
 * prefix against actual schema and reconciling interrupted ('pending') entries. */
export const applySqliteMigrations = (
  engine: SqliteEngine,
  assets: readonly SqliteAsset[] = loadSqliteAssets(),
  clock: () => string = () => new Date().toISOString(),
): readonly SqliteMigrationReceipt[] => {
  engine.assertOwnership();
  validateAssetChain(assets);
  ensureMigrationTable(engine);

  const existing = readMigrationRows(engine);
  const completeRows = existing.filter((row) => row.status === 'complete');
  const pendingRows = existing.filter((row) => row.status === 'pending');

  if (completeRows.length > assets.length) {
    throw new StorageInvalidCommandError('SQLite database has newer migrations than installed assets');
  }

  // Verify already-completed prefix against actual schema before applying upgrades
  if (completeRows.length > 0) {
    const completedAssets = assets.slice(0, completeRows.length);
    for (let i = 0; i < completeRows.length; i++) {
      const row = completeRows[i]!;
      const asset = completedAssets[i]!;
      if (
        row.id !== asset.id ||
        Number(row.asset_order) !== asset.order ||
        row.checksum !== asset.checksum ||
        row.applied_checksum !== asset.checksum
      ) {
        throw new StorageInvalidCommandError(`SQLite migration history mismatch at ${asset.id}`);
      }
    }
    const expectedPrefixFp = completeRows.at(-1)!.schema_fingerprint;
    const canonicalPrefixFp = computeCanonicalSqliteSchemaFingerprint(completedAssets);
    const actualPrefixFp = computeSqliteSchemaFingerprint(engine, completedAssets);
    if (actualPrefixFp !== canonicalPrefixFp) {
      throw new SqliteSchemaDriftError(canonicalPrefixFp, actualPrefixFp);
    }
    if (expectedPrefixFp !== actualPrefixFp) {
      throw new SqliteSchemaDriftError(expectedPrefixFp, actualPrefixFp);
    }
  }

  // Reconcile any interrupted ('pending') migration records before continuing
  for (const p of pendingRows) {
    const target = assets.find((a) => a.id === p.id);
    if (!target || target.checksum !== p.checksum) {
      throw new StorageInvalidCommandError(`cannot reconcile unknown or tampered pending migration: ${p.id}`);
    }
  }

  const completedIds = new Set(completeRows.map((r) => r.id));
  const appliedReceipts: SqliteMigrationReceipt[] = [];
  const appliedAssetsSoFar: SqliteAsset[] = assets.filter((a) => completedIds.has(a.id));

  for (const asset of assets) {
    if (completedIds.has(asset.id)) continue;
    if (asset.requires.some((req) => !completedIds.has(req))) {
      throw new StorageInvalidCommandError(`missing SQLite migration prerequisite for ${asset.id}`);
    }

    const db = engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite migration tx could not start: ${(error as Error).message}`);
    }
    try {
      engine.assertOwnership();
      const nowIso = clock();
      db.prepare(
        `INSERT INTO cm_sqlite_migrations(
           id, asset_order, from_version, to_version, checksum, applied_checksum,
           schema_fingerprint, status, applied_at
         ) VALUES(?, ?, ?, ?, ?, ?, '', 'pending', ?)
         ON CONFLICT(id) DO UPDATE SET status = 'pending', applied_at = excluded.applied_at`,
      ).run(asset.id, asset.order, asset.fromVersion, asset.toVersion, asset.checksum, asset.checksum, nowIso);

      db.exec(asset.sql);

      const nextPrefix = [...appliedAssetsSoFar, asset];
      const canonicalFp = computeCanonicalSqliteSchemaFingerprint(nextPrefix);
      const actualFp = computeSqliteSchemaFingerprint(engine, nextPrefix);
      if (actualFp !== canonicalFp) {
        throw new SqliteSchemaDriftError(canonicalFp, actualFp);
      }

      db.prepare(
        `UPDATE cm_sqlite_migrations
         SET schema_fingerprint = ?, status = 'complete', applied_at = ?
         WHERE id = ?`,
      ).run(canonicalFp, nowIso, asset.id);

      db.prepare("INSERT INTO cm_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
        String(asset.toVersion),
      );

      engine.assertOwnership();
      db.exec('COMMIT');

      completedIds.add(asset.id);
      appliedAssetsSoFar.push(asset);
      appliedReceipts.push(
        Object.freeze({
          id: asset.id,
          order: asset.order,
          fromVersion: asset.fromVersion,
          toVersion: asset.toVersion,
          checksum: asset.checksum,
          appliedChecksum: asset.checksum,
          schemaFingerprint: canonicalFp,
          status: 'complete',
          appliedAt: nowIso,
        }),
      );
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  // GL4-FIX2 F1: pages freed by an upgrade (for example the raw-key table dropped by
  // 003) only reach the main database file on checkpoint, so checkpoint, compact and
  // truncate the WAL before returning while the upgraded store stays open.
  if (appliedReceipts.length > 0) {
    const db = engine.db;
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  return Object.freeze(appliedReceipts);
};
