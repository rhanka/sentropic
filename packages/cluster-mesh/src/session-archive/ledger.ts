// SQLite ledger core for Lot 1 (DESIGN-r4-clean section 8.1): namespaces,
// archives, receipts, holds and known keys. WAL, synchronous FULL,
// foreign keys, bounded busy timeout, private 0700/0600 files.
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SessionArchiveConflictError, SessionArchiveLedgerError } from './errors.js';
import { decryptBlob, encryptBlob, loadOrCreateKey } from './ledger-crypto.js';
import type { ArchiveRow, ArchiveUpsert } from './ledger-types.js';

export { SESSION_ARCHIVE_LEDGER_KEY_FILE, SESSION_ARCHIVE_SCHEMA } from './ledger-crypto.js';
export * from './ledger-types.js';
export const SESSION_ARCHIVE_LEDGER_FILE = 'ledger.sqlite3';
/** Schema stamp; a ledger written by a later version is refused, not guessed. */
export const SESSION_ARCHIVE_LEDGER_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS namespaces (namespace_id TEXT PRIMARY KEY, bucket TEXT NOT NULL, prefix TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS known_keys (kid TEXT PRIMARY KEY, fingerprint TEXT);
CREATE TABLE IF NOT EXISTS archives (
  archive_id TEXT PRIMARY KEY, namespace_id TEXT NOT NULL REFERENCES namespaces(namespace_id),
  object_key TEXT NOT NULL, version_id TEXT, status TEXT NOT NULL, completeness TEXT NOT NULL,
  kid TEXT NOT NULL, ciphertext_size_bytes INTEGER, metadata_blob TEXT NOT NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS holds (
  archive_id TEXT PRIMARY KEY REFERENCES archives(archive_id) ON DELETE CASCADE,
  kind TEXT NOT NULL, deletion_eligible INTEGER NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS receipts (
  archive_id TEXT PRIMARY KEY REFERENCES archives(archive_id) ON DELETE CASCADE,
  version_id TEXT, etag TEXT, ciphertext_size_bytes INTEGER, ciphertext_sha256 TEXT,
  compressed_sha256 TEXT, evidence_level TEXT NOT NULL, retention_mode TEXT, retention_until TEXT);
CREATE INDEX IF NOT EXISTS archives_by_key ON archives(namespace_id, object_key);
`;

export interface SessionArchiveLedger {
  readonly stateDir: string;
  findArchives(namespaceId: string, objectKey: string): ArchiveRow[];
  listArchives(): ArchiveRow[];
  applyArchives(upserts: readonly ArchiveUpsert[], now: string): void;
  close(): void;
}

const openLedger = (stateDir: string, create: boolean): SessionArchiveLedger => {
  const dbPath = join(stateDir, SESSION_ARCHIVE_LEDGER_FILE);
  if (create) mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const key = loadOrCreateKey(stateDir, create);
  const db = new DatabaseSync(dbPath, { readOnly: !create });
  // A SIGKILL must not leave a 0644 receipts database behind: the files become
  // private immediately after open, not only in close() (MAJOR 9).
  const restrict = (): void => {
    for (const suffix of ['', '-wal', '-shm']) {
      const path = `${dbPath}${suffix}`;
      if (existsSync(path)) chmodSync(path, 0o600);
    }
  };
  const stampVersion = (): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  let schemaReady = false;
  try {
    // Connection-local pragmas only: opening (even a fresh ledger) performs
    // no sync. WAL mode and the schema are deferred to the first write
    // transaction, so a fresh registration pays one data commit in total
    // instead of one commit per DDL statement or per archive (BLOCKER 3:
    // measured container fsync latency is seconds per sync).
    db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    if (create) chmodSync(stateDir, 0o700);
    restrict();
    const version = stampVersion();
    if (version !== 0 && version !== SESSION_ARCHIVE_LEDGER_VERSION) {
      throw new SessionArchiveLedgerError(`unsupported ledger schema version ${version}`);
    }
    schemaReady = version === SESSION_ARCHIVE_LEDGER_VERSION;
  } catch (error) {
    db.close();
    throw error;
  }
  const toRow = (raw: Record<string, unknown>): ArchiveRow => ({
    archiveId: String(raw.archive_id), namespaceId: String(raw.namespace_id), objectKey: String(raw.object_key),
    versionId: (raw.version_id as string | null) ?? null, status: String(raw.status), completeness: String(raw.completeness),
    kid: String(raw.kid), ciphertextSizeBytes: (raw.ciphertext_size_bytes as number | null) ?? null,
    deletionEligible: raw.deletion_eligible === null || raw.deletion_eligible === undefined ? null : Number(raw.deletion_eligible) === 1,
    metadata: decryptBlob(key, { archiveId: String(raw.archive_id), namespaceId: String(raw.namespace_id), objectKey: String(raw.object_key) }, String(raw.metadata_blob)),
  });
  const select = `SELECT a.archive_id, a.namespace_id, a.object_key, a.version_id, a.status, a.completeness, a.kid,
    a.ciphertext_size_bytes, a.metadata_blob, h.deletion_eligible
    FROM archives a LEFT JOIN holds h ON h.archive_id = a.archive_id`;
  return {
    stateDir,
    findArchives: (namespaceId, objectKey) => (schemaReady
      ? (db.prepare(`${select} WHERE a.namespace_id = ? AND a.object_key = ? ORDER BY a.archive_id`).all(namespaceId, objectKey) as Array<Record<string, unknown>>).map(toRow)
      : []),
    listArchives: () => (schemaReady
      ? (db.prepare(`${select} ORDER BY a.object_key, a.archive_id`).all() as Array<Record<string, unknown>>).map(toRow)
      : []),
    applyArchives: (upserts, now) => {
      if (create === false) throw new Error('read-only session archive ledger cannot write');
      if (!schemaReady) {
        // First write to a fresh ledger: switch to WAL (its own header sync),
        // then schema + data commit together below in one transaction.
        const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
        if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL;');
        restrict();
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!schemaReady) {
          db.exec(SCHEMA);
          db.exec(`PRAGMA user_version = ${SESSION_ARCHIVE_LEDGER_VERSION}`);
        }
        for (const item of upserts) {
          // A namespace is an S3 location: reusing its id at another
          // bucket/prefix would silently write archives to a new place
          // (MAJOR 8).
          const namespace = db.prepare('SELECT bucket, prefix FROM namespaces WHERE namespace_id = ?').get(item.namespaceId) as { bucket: string; prefix: string } | undefined;
          if (namespace !== undefined && (namespace.bucket !== item.bucket || namespace.prefix !== item.prefix)) {
            throw new SessionArchiveConflictError(`namespace ${item.namespaceId} is registered at ${namespace.bucket}/${namespace.prefix}`);
          }
          db.prepare('INSERT INTO namespaces(namespace_id, bucket, prefix) VALUES (?, ?, ?) ON CONFLICT(namespace_id) DO NOTHING').run(item.namespaceId, item.bucket, item.prefix);
          db.prepare('INSERT INTO known_keys(kid, fingerprint) VALUES (?, NULL) ON CONFLICT(kid) DO NOTHING').run(item.kid);
          const blob = encryptBlob(key, { archiveId: item.archiveId, namespaceId: item.namespaceId, objectKey: item.objectKey }, item.metadata);
          db.prepare(`INSERT INTO archives(archive_id, namespace_id, object_key, version_id, status, completeness, kid, ciphertext_size_bytes, metadata_blob, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(archive_id) DO UPDATE SET version_id=excluded.version_id, status=excluded.status, completeness=excluded.completeness,
              ciphertext_size_bytes=excluded.ciphertext_size_bytes, metadata_blob=excluded.metadata_blob, updated_at=excluded.updated_at`)
            .run(item.archiveId, item.namespaceId, item.objectKey, item.versionId, item.status, item.completeness, item.kid, item.ciphertextSizeBytes, blob, now, now);
          if (item.previousArchiveId !== undefined && item.previousArchiveId !== item.archiveId) {
            // Finalising a provisional identity preserves the holds and
            // receipts that were attached to it; no archive row is deleted
            // while it still owns evidence (MAJOR 7).
            const previous = item.previousArchiveId;
            db.prepare('UPDATE holds SET archive_id = ? WHERE archive_id = ? AND NOT EXISTS (SELECT 1 FROM holds WHERE archive_id = ?)').run(item.archiveId, previous, item.archiveId);
            db.prepare('UPDATE receipts SET archive_id = ? WHERE archive_id = ? AND NOT EXISTS (SELECT 1 FROM receipts WHERE archive_id = ?)').run(item.archiveId, previous, item.archiveId);
            db.prepare('DELETE FROM archives WHERE archive_id = ?').run(previous);
          }
          db.prepare('INSERT INTO holds(archive_id, kind, deletion_eligible, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(archive_id) DO NOTHING')
            .run(item.archiveId, 'ADOPTION_HOLD', now);
          const receipt = item.metadata.entry.remoteReceipt;
          db.prepare(`INSERT INTO receipts(archive_id, version_id, etag, ciphertext_size_bytes, ciphertext_sha256, compressed_sha256, evidence_level, retention_mode, retention_until)
            VALUES (?, ?, ?, ?, ?, ?, 'OPERATOR_REPORTED', ?, ?)
            ON CONFLICT(archive_id) DO UPDATE SET version_id=excluded.version_id, etag=excluded.etag,
              ciphertext_size_bytes=excluded.ciphertext_size_bytes, ciphertext_sha256=excluded.ciphertext_sha256,
              compressed_sha256=excluded.compressed_sha256, retention_mode=excluded.retention_mode, retention_until=excluded.retention_until`)
            .run(item.archiveId, receipt.versionId, receipt.etag, receipt.ciphertextSizeBytes, receipt.ciphertextSha256, item.metadata.entry.plaintext.compressedSha256, receipt.retentionMode, receipt.retentionUntil);
        }
        db.exec('COMMIT');
        schemaReady = true;
        // The WAL and shm files were created by this transaction under the
        // process umask; make them private now that the commit landed.
        restrict();
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => {
      db.close();
      if (create) restrict();
    },
  };
};

export const openSessionArchiveLedger = (stateDir: string): SessionArchiveLedger => openLedger(stateDir, true);

/** Read-only status: never initializes a missing ledger (section 8.3). */
export const listExistingArchives = (stateDir: string): ArchiveRow[] => {
  if (!existsSync(join(stateDir, SESSION_ARCHIVE_LEDGER_FILE))) return [];
  const ledger = openLedger(stateDir, false);
  try { return ledger.listArchives(); } finally { ledger.close(); }
};
