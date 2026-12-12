// SQLite ledger core for Lot 1 (DESIGN-r4-clean section 8.1): namespaces,
// archives, receipts, holds and known keys. WAL, synchronous FULL,
// foreign keys, bounded busy timeout, private 0700/0600 files.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, fchmodSync, fsyncSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertBatchInvariants, assertWriteInvariants, archiveRowSnapshot, type ArchiveBatch } from './archive-writes.js';
import { SessionArchiveConflictError, SessionArchiveLedgerError } from './errors.js';
import { assertRetainedKey, decryptBlob, encryptBlob, loadOrCreateKey, type LedgerKey } from './ledger-crypto.js';
import { anchoredName, acquireLedgerLock, assertConnectionDatabase, assertHeldHandles, assertLedgerBinding, bindingOf, assertConnectionDescriptor, bindConnectionDescriptor, captureLedgerBinding, connectionDescriptors, createExclusiveFile, descriptorName, holdLedgerHandles, releaseLedgerHandles, releaseLedgerLock, SESSION_ARCHIVE_LEDGER_FILE, SESSION_ARCHIVE_LEDGER_MARKER_FILE, type HeldDirectory, type HeldFile, type HeldLock, type LedgerBinding, type LedgerHandles } from './ledger-files.js';
import type { ArchiveRow } from './ledger-types.js';
import { assertValidLegacyAdoptionManifest } from './manifest.js';
import { assertArchivePreparation } from './register.js';

export { SESSION_ARCHIVE_LEDGER_KEY_FILE, SESSION_ARCHIVE_SCHEMA } from './ledger-crypto.js';
export * from './ledger-types.js';
export type { ArchiveBatch, ArchiveWrite } from './archive-writes.js';
export { SESSION_ARCHIVE_LEDGER_FILE } from './ledger-files.js';
/** Schema stamp; a ledger written by a later version is refused, not guessed.
 * Version 2 binds the metadata AAD without delimiter ambiguity (MINOR 17). */
export const SESSION_ARCHIVE_LEDGER_VERSION = 2;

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

export interface SessionArchiveLedgerOptions {
  /** Fault-injection seam for post-commit work (N7); never set in production. */
  readonly afterCommit?: () => void;
  readonly expectedBinding?: LedgerBinding;
  /** Objects the caller verified and retained; the caller releases them (R4-4). */
  readonly handles?: LedgerHandles;
  /** Hold the exclusive ledger lock from open to close (registration, N10-1). */
  readonly lockOnOpen?: boolean;
}

export interface SessionArchiveLedger {
  readonly stateDir: string;
  findArchives(namespaceId: string, objectKey: string): ArchiveRow[];
  listArchives(): ArchiveRow[];
  applyArchives(batch: ArchiveBatch, now: string): void;
  close(): void;
}

/** An absent ledger reads as empty: no state directory, key or database (R3-3). */
const emptyLedger = (stateDir: string): SessionArchiveLedger => ({
  stateDir,
  findArchives: () => [],
  listArchives: () => [],
  applyArchives: () => { throw new SessionArchiveLedgerError('read-only session archive ledger cannot write'); },
  close: () => undefined,
});

const APPLICATION_ID_OFFSET = 68; // Signed, big-endian 32-bit field in SQLite page 1.

/**
 * Prove this connection writes the held file by stamping a random marker
 * into page 1 `application_id` and reading it back through the held
 * descriptor, then restoring the original value. Crash recovery (ruling
 * item 4): before the marker commits, the original value is recorded in
 * the `ledger.sqlite3.application-id` sidecar inside the held directory
 * and fsynced; the sidecar is removed only after the restore commits and
 * checkpoints. A crash between marker write and restore therefore leaves
 * both the marker and the sidecar, and the next confirmation under the
 * ledger lock rewrites the recorded original and clears the sidecar
 * before the value is used again. A crash before the marker commit
 * leaves the original in place, which the same rewrite preserves.
 */
const verifyHeaderWrite = (db: DatabaseSync, database: HeldFile, journalMode: string, directory: HeldDirectory): void => {
  const header = Buffer.alloc(4);
  const heldApplicationId = (): number | undefined =>
    readSync(database.handle, header, 0, header.length, APPLICATION_ID_OFFSET) === header.length
      ? header.readInt32BE()
      : undefined;
  const readApplicationId = (): number =>
    (db.prepare('PRAGMA main.application_id').get() as { application_id: number }).application_id;
  const writeApplicationId = (id: number): void => db.exec(`PRAGMA main.application_id = ${id}`);
  const updateHeader = <T>(update: () => T): T => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = update();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* preserve the header update error */ }
      throw error;
    }
  };
  const sidecarPath = anchoredName(directory, SESSION_ARCHIVE_LEDGER_MARKER_FILE);
  const clearSidecar = (): void => {
    try {
      unlinkSync(sidecarPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  };
  const recordSidecar = (original: number): void => {
    const handle = openSync(sidecarPath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o600);
    try {
      fchmodSync(handle, 0o600);
      writeSync(handle, `${original}\n`);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    fsyncSync(directory.handle);
  };
  let previous = 0;
  let token = 0;
  const restore = (): void => updateHeader(() => {
    if (readApplicationId() === token) writeApplicationId(previous);
  });
  const checkpoint = (): void => {
    if (journalMode !== 'wal') return;
    // Complete backfill is required, not merely busy === 0: frames the
    // checkpoint did not copy into the main file would leave the marker
    // invisible to the held-descriptor read. The condition is exact — only
    // `log === -1` (no WAL log to copy) or `checkpointed === log` proves it.
    const row = db.prepare('PRAGMA main.wal_checkpoint(FULL)').get() as { busy: number; log: number; checkpointed: number };
    if (row.busy !== 0 || (row.log !== -1 && row.checkpointed !== row.log)) {
      throw new Error('the WAL checkpoint was busy');
    }
  };
  const recoverMarker = (): void => {
    let raw: string;
    try {
      raw = readFileSync(sidecarPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const original = Number(raw.trim());
    if (!Number.isInteger(original) || original < -2147483648 || original > 2147483647) {
      throw new Error('the application_id recovery sidecar is corrupt');
    }
    updateHeader(() => writeApplicationId(original));
    checkpoint();
    clearSidecar();
  };
  recoverMarker();
  ({ previous, token } = updateHeader(() => {
    const before = readApplicationId();
    const heldBefore = heldApplicationId();
    let marker: number;
    do { marker = randomBytes(4).readInt32BE(); } while (marker === before || marker === heldBefore);
    recordSidecar(before);
    writeApplicationId(marker);
    return { previous: before, token: marker };
  }));
  try {
    checkpoint();
    if (heldApplicationId() !== token) throw new Error('the held database header did not contain the marker');
  } catch (error) {
    try {
      restore();
      // A detached database cannot rely on close to checkpoint the restoration.
      checkpoint();
      clearSidecar();
    } catch (cleanupError) {
      throw new Error(`${String(error)}. Restoring the header failed: ${String(cleanupError)}`);
    }
    throw error;
  }
  restore();
  checkpoint();
  clearSidecar();
};

/**
 * Confirm a write connection writes the held database file, failing closed
 * with a stale-snapshot error — or a distinct busy error when a WAL
 * checkpoint could not complete — before anything is read or written
 * through the connection (N10-2).
 */
const verifyWriteConnection = (db: DatabaseSync, database: HeldFile, stateDir: string, directory: HeldDirectory): void => {
  const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  try {
    verifyHeaderWrite(db, database, mode, directory);
  } catch (error) {
    throw String(error).includes('checkpoint was busy')
      ? new SessionArchiveLedgerError(`session archive ledger at ${stateDir} is busy: ${String(error)}`)
      : new SessionArchiveLedgerError(`stale snapshot: could not verify SQLite header write at ${stateDir}: ${String(error)}`);
  }
};

const openLedger = (requestedDir: string, create: boolean, options: SessionArchiveLedgerOptions = {}): SessionArchiveLedger => {
  // The location is captured before anything is created, so a preparation issued
  // for another ledger is refused without side effects, and a write can tell a
  // ledger that was absent from one that only appeared.
  const opened = captureLedgerBinding(requestedDir);
  if (options.expectedBinding !== undefined) assertLedgerBinding(options.expectedBinding, opened);
  // Handles the caller already verified and retained are used as they are;
  // handles opened here belong to this ledger and close with it (R4-4).
  const owns = options.handles === undefined;
  const handles = options.handles ?? holdLedgerHandles(requestedDir, create);
  if (handles === null) throw new SessionArchiveLedgerError(`session archive ledger directory is missing at ${resolve(requestedDir)}`);
  const { directory } = handles;
  const stateDir = directory.stateDir;
  const stale = (): never => { throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${stateDir} changed identity while opening`); };
  // Acquisition can refuse the open once files exist: a failure releases what
  // this call opened, so a caller never inherits handles it cannot name (R4-4).
  let database!: HeldFile;
  // Provenance of the database file: only an exclusive creation by this open
  // may fulfil a preparation that observed an absent ledger.
  let databaseCreatedHere = false;
  // The descriptors live before the synchronous SQLite construction, and the
  // one the connection binds to the held inode (R4-4).
  let descriptorsBefore: ReadonlyMap<number, string> = new Map();
  let connectionBound: number | undefined;
  let key!: LedgerKey;
  let connected!: LedgerBinding;
  let db!: DatabaseSync;
  let lock: HeldLock | undefined;
  const releaseLock = (): void => { releaseLedgerLock(lock); lock = undefined; };
  try {
    const retained = bindingOf(handles);
    if (options.expectedBinding !== undefined) {
      // A directory this open created is the one the preparation expected to
      // appear; the database still may not appear on its own (R4-4).
      const expected: LedgerBinding = Object.freeze({
        ...options.expectedBinding,
        directoryId: options.expectedBinding.directoryId ?? retained.directoryId,
      });
      assertLedgerBinding(expected, retained);
      // The pathname is not what binds a preparation to its ledger: the held
      // descriptors are re-verified, entry and object alike (R4-4).
      assertHeldHandles(handles, expected);
    }
    // The database this connection opens is the file held here: an absent one
    // is created privately and exclusively, an existing one must match.
    if (handles.database !== null) {
      database = handles.database;
    } else if (create) {
      database = createExclusiveFile(directory, SESSION_ARCHIVE_LEDGER_FILE);
      databaseCreatedHere = true;
      handles.database = database;
    } else {
      throw new SessionArchiveLedgerError(`session archive ledger is missing at ${stateDir}`);
    }
    if (create) fchmodSync(directory.handle, 0o700);
    if (create && options.lockOnOpen === true) lock = acquireLedgerLock(directory, stateDir);
    // The key is acquired through the same held directory as the database
    // (R7-1): a substituted pathname can never supply a key that belongs to
    // another ledger.
    key = loadOrCreateKey(directory, create);
    connected = bindingOf(handles);
    // SQLite resolves the descriptor path before opening it. The process
    // descriptor inventory is an open-time check, while persistence requires
    // proof from a write issued by this connection (R4-4).
    descriptorsBefore = connectionDescriptors();
    db = new DatabaseSync(descriptorName(database), { readOnly: !create });
  } catch (error) {
    releaseLock();
    if (owns) releaseLedgerHandles(handles);
    throw error;
  }
  const restrict = (): void => {
    // A SIGKILL must not leave a 0644 receipts database behind: the files
    // become private immediately after open, not only in close() (MAJOR 9).
    // Repairs are descriptor-relative, so they never reach a substitute.
    fchmodSync(database.handle, 0o600);
    for (const suffix of ['-wal', '-shm']) {
      try { chmodSync(anchoredName(directory, `${SESSION_ARCHIVE_LEDGER_FILE}${suffix}`), 0o600); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  };
  const stampVersion = (): number => Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  const tableCount = (): number => Number((db.prepare("SELECT count(*) AS tables FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").get() as { tables: number }).tables);
  let schemaReady = false;
  let sqliteClosed = false;
  const close = (): void => {
    if (sqliteClosed) return;
    try {
      db.close();
      sqliteClosed = true;
    } finally {
      // The lock is released through the still-open held directory, before
      // the descriptors it names are relinquished (N10-1).
      releaseLock();
      if (owns) releaseLedgerHandles(handles);
    }
  };
  const mainDatabaseName = (): string => {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>;
    const main = rows.find((row) => row.name === 'main');
    if (main === undefined || main.file === '') return stale();
    return main.file;
  };
  const assertConnected = (): void => {
    if (connectionBound === undefined) {
      connectionBound = bindConnectionDescriptor(descriptorsBefore, database, stateDir);
    }
    assertConnectionDescriptor(connectionBound, database, stateDir);
    assertConnectionDatabase(mainDatabaseName(), handles, database);
    assertRetainedKey(directory, key);
    assertLedgerBinding(connected, captureLedgerBinding(stateDir));
  };
  try {
    assertConnected();
    // Connection-local pragmas only: opening (even a fresh ledger) performs
    // no sync. WAL mode and the schema are deferred to the first write
    // transaction, so a fresh registration pays one data commit in total
    // instead of one commit per DDL statement or per archive (BLOCKER 3:
    // measured container fsync latency is seconds per sync).
    db.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    restrict();
    const version = stampVersion();
    if (version !== 0 && version !== SESSION_ARCHIVE_LEDGER_VERSION) {
      throw new SessionArchiveLedgerError(`unsupported ledger schema version ${version}`);
    }
    // Version zero is only acceptable for a database this build has not
    // written yet: an unversioned database with tables is refused instead of
    // being adopted silently (MINOR 17).
    if (version === 0 && tableCount() > 0) {
      throw new SessionArchiveLedgerError('ledger database carries an unversioned schema');
    }
    schemaReady = version === SESSION_ARCHIVE_LEDGER_VERSION;
    // A write connection is confirmed before the caller may read through it:
    // every registration decision is then made on the connection whose
    // header write landed on the held file, and the write transaction
    // re-confirms it under the ledger lock (N10-2). A database with no
    // schema yet reads as empty regardless of the connection, so confirming
    // it at open would only write a header into a file nobody wrote yet;
    // the first write transaction confirms it there instead.
    if (create && schemaReady) {
      // The confirmation sequence itself is serialized: held for the whole
      // registration when lockOnOpen took the lock, otherwise under a
      // temporary lock released as soon as the marker is restored (N10-1).
      const temporary = lock === undefined;
      if (temporary) lock = acquireLedgerLock(directory, stateDir);
      try {
        verifyWriteConnection(db, database, stateDir, directory);
      } finally {
        if (temporary) releaseLock();
      }
      assertConnected();
    }
  } catch (error) {
    // A refused connection closes its database and, when this call opened the
    // handles, releases them too: a caller never inherits a leak (R4-4). A
    // failing database close must not skip the release or mask the refusal.
    try { db.close(); } catch { /* the refusal above is the cause to report */ }
    releaseLock();
    if (owns) releaseLedgerHandles(handles);
    throw error;
  }
  const toRow = (raw: Record<string, unknown>): ArchiveRow => ({
    archiveId: String(raw.archive_id), namespaceId: String(raw.namespace_id), objectKey: String(raw.object_key),
    versionId: (raw.version_id as string | null) ?? null, status: String(raw.status), completeness: String(raw.completeness),
    kid: String(raw.kid), ciphertextSizeBytes: (raw.ciphertext_size_bytes as number | null) ?? null,
    deletionEligible: raw.deletion_eligible === null || raw.deletion_eligible === undefined ? null : Number(raw.deletion_eligible) === 1,
    metadata: decryptBlob(key.material, { archiveId: String(raw.archive_id), namespaceId: String(raw.namespace_id), objectKey: String(raw.object_key) }, String(raw.metadata_blob)),
  });
  const select = `SELECT a.archive_id, a.namespace_id, a.object_key, a.version_id, a.status, a.completeness, a.kid,
    a.ciphertext_size_bytes, a.metadata_blob, h.deletion_eligible
    FROM archives a LEFT JOIN holds h ON h.archive_id = a.archive_id`;
  // The active identity comes first: a retired provisional row must never be
  // what a reader or a merge selects (R3-1).
  const rowsFor = (namespaceId: string, objectKey: string): ArchiveRow[] =>
    (db.prepare(`${select} WHERE a.namespace_id = ? AND a.object_key = ?
    ORDER BY CASE a.status WHEN 'SUPERSEDED' THEN 1 ELSE 0 END, a.archive_id`).all(namespaceId, objectKey) as Array<Record<string, unknown>>).map(toRow);
  const applyUnlocked = (batch: ArchiveBatch, now: string): void => {
      if (create === false) throw new SessionArchiveLedgerError('read-only session archive ledger cannot write');
      const issued = assertArchivePreparation(batch);
      // An absent ledger can only be fulfilled by this connection's own
      // exclusive creation — proven by provenance, not by the snapshot taken
      // when this open began. An existing one must match the actual open file.
      if (issued.ledger.ledgerId === null) {
        if (!databaseCreatedHere) stale();
        assertLedgerBinding(issued.ledger, opened);
      } else {
        assertLedgerBinding(issued.ledger, connected);
      }
      assertConnected();
      assertBatchInvariants(batch);
      // Complete phase-A manifest validation is repeated at persistence, so the
      // ledger never relies on issuance having been the author of its input
      // (R3-2, N6).
      assertValidLegacyAdoptionManifest(issued.manifest);
      const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
      try {
        verifyWriteConnection(db, database, stateDir, directory);
      } catch (error) {
        try { close(); } catch { /* report the verification failure */ }
        throw error;
      }
      assertConnected();
      if (!schemaReady) {
        // First write to a fresh ledger: switch to WAL (its own header sync),
        // then schema + data commit together below in one transaction.
        if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL;');
        restrict();
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!schemaReady) {
          db.exec(SCHEMA);
          db.exec(`PRAGMA user_version = ${SESSION_ARCHIVE_LEDGER_VERSION}`);
        }
        for (const write of batch.writes) {
          const item = write.upsert;
          // Re-read inside the write transaction: the receipt this write was
          // prepared against may have changed while the retained files were
          // being hashed. The whole row is compared, so an enrichment that
          // keeps the identity still invalidates the preparation (N1).
          const current = rowsFor(item.namespaceId, item.objectKey);
          const observed = archiveRowSnapshot(current);
          if (observed.length !== write.observed.length || observed.some((digest, index) => digest !== write.observed[index])) {
            throw new SessionArchiveConflictError(`stale snapshot for ${item.objectKey}: the ledger changed after this registration was prepared`);
          }
          // Identity, evidence, lifecycle and receipt invariants are enforced
          // here, inside the transaction, never by the caller (R3-2).
          assertWriteInvariants(write, current, issued.manifest, issued);
          // A namespace is an S3 location: reusing its id at another
          // bucket/prefix would silently write archives to a new place
          // (MAJOR 8).
          const namespace = db.prepare('SELECT bucket, prefix FROM namespaces WHERE namespace_id = ?').get(item.namespaceId) as { bucket: string; prefix: string } | undefined;
          if (namespace !== undefined && (namespace.bucket !== item.bucket || namespace.prefix !== item.prefix)) {
            throw new SessionArchiveConflictError(`namespace ${item.namespaceId} is registered at ${namespace.bucket}/${namespace.prefix}`);
          }
          db.prepare('INSERT INTO namespaces(namespace_id, bucket, prefix) VALUES (?, ?, ?) ON CONFLICT(namespace_id) DO NOTHING').run(item.namespaceId, item.bucket, item.prefix);
          db.prepare('INSERT INTO known_keys(kid, fingerprint) VALUES (?, NULL) ON CONFLICT(kid) DO NOTHING').run(item.kid);
          if (item.previousArchiveId !== undefined) {
            // Finalising a provisional identity retires it: the row, its hold
            // and its receipt are kept, never cascade-deleted, so the earlier
            // identity stays readable (MAJOR 7). The invariants above already
            // refused a destination that would skip those records, and a
            // superseded row never becomes active again (R3-1).
            db.prepare("UPDATE archives SET status = 'SUPERSEDED', updated_at = ? WHERE archive_id = ?").run(now, item.previousArchiveId);
          }
          const blob = encryptBlob(key.material, { archiveId: item.archiveId, namespaceId: item.namespaceId, objectKey: item.objectKey }, item.metadata);
          db.prepare(`INSERT INTO archives(archive_id, namespace_id, object_key, version_id, status, completeness, kid, ciphertext_size_bytes, metadata_blob, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(archive_id) DO UPDATE SET version_id=excluded.version_id, status=excluded.status, completeness=excluded.completeness,
              ciphertext_size_bytes=excluded.ciphertext_size_bytes, metadata_blob=excluded.metadata_blob, updated_at=excluded.updated_at`)
              .run(item.archiveId, item.namespaceId, item.objectKey, item.versionId, item.status, item.completeness, item.kid, item.ciphertextSizeBytes, blob, now, now);
          db.prepare('INSERT INTO holds(archive_id, kind, deletion_eligible, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(archive_id) DO NOTHING')
            .run(item.archiveId, 'ADOPTION_HOLD', now);
          const hold = db.prepare('SELECT deletion_eligible FROM holds WHERE archive_id = ?').get(item.archiveId) as { deletion_eligible: number } | undefined;
          if (hold === undefined) throw new SessionArchiveLedgerError(`archive ${item.archiveId} has no hold row`);
          // An adoption-pending archive is never deletion-eligible: the two
          // states contradict Lot 1's safety invariant (N2).
          if (item.status === 'ADOPTION_PENDING' && Number(hold.deletion_eligible) === 1) {
            throw new SessionArchiveConflictError(`archive ${item.archiveId} cannot be ADOPTION_PENDING while it is deletion-eligible`);
          }
          const receipt = item.metadata.entry.remoteReceipt;
          db.prepare(`INSERT INTO receipts(archive_id, version_id, etag, ciphertext_size_bytes, ciphertext_sha256, compressed_sha256, evidence_level, retention_mode, retention_until)
            VALUES (?, ?, ?, ?, ?, ?, 'OPERATOR_REPORTED', ?, ?)
            ON CONFLICT(archive_id) DO UPDATE SET version_id=excluded.version_id, etag=excluded.etag,
              ciphertext_size_bytes=excluded.ciphertext_size_bytes, ciphertext_sha256=excluded.ciphertext_sha256,
              compressed_sha256=excluded.compressed_sha256, retention_mode=excluded.retention_mode, retention_until=excluded.retention_until`)
            .run(item.archiveId, receipt.versionId, receipt.etag, receipt.ciphertextSizeBytes, receipt.ciphertextSha256, item.metadata.entry.plaintext.compressedSha256, receipt.retentionMode, receipt.retentionUntil);
        }
        assertConnected();
        db.exec('COMMIT');
      } catch (error) {
        // Only a failure inside the transaction may roll back; a rollback
        // failure must never mask the original cause.
        try { db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
        throw error;
      }
      schemaReady = true;
      // Post-commit work is reported as committed state, never as a rollback
      // failure (N7): the rows are durable at this point.
      try {
        options.afterCommit?.();
        restrict();
      } catch (error) {
        throw new SessionArchiveLedgerError(`archives were committed but the ledger files could not be protected: ${error instanceof Error ? error.message : String(error)}`);
      }
  };
  return {
    stateDir,
    findArchives: (namespaceId, objectKey) => (schemaReady ? rowsFor(namespaceId, objectKey) : []),
    listArchives: () => (schemaReady
      ? (db.prepare(`${select} ORDER BY a.object_key, a.archive_id`).all() as Array<Record<string, unknown>>).map(toRow)
      : []),
    applyArchives: (batch, now) => {
      // The whole confirmation-through-commit sequence runs under the
      // exclusive ledger lock (N10-1): held since open for a registration,
      // taken here for a direct write, released after the original
      // application_id has been restored. A concurrent writer waits on
      // SQLite's busy timeout or fails busy — never a false identity error.
      const heldHere = lock === undefined;
      if (heldHere) lock = acquireLedgerLock(directory, stateDir);
      try {
        applyUnlocked(batch, now);
      } finally {
        if (heldHere) releaseLock();
      }
    },
    close,
  };
};

export const openSessionArchiveLedger = (stateDir: string, options: SessionArchiveLedgerOptions = {}): SessionArchiveLedger =>
  openLedger(stateDir, true, options);

/**
 * NON-AUTHORITATIVE read-only ledger (N10-2): its identity is never
 * confirmed by a header write, so its result may only feed status display.
 * It must never feed a registration decision; preparation reads through
 * the verified write connection instead. An absent ledger reads as empty
 * and nothing is initialized — no state directory, no key, no database
 * (R3-3). Handles the caller already verified are used as given, and
 * stay theirs.
 */
export const openSessionArchiveLedgerForRead = (stateDir: string, expectedBinding?: LedgerBinding, retained?: LedgerHandles): SessionArchiveLedger => {
  if (retained !== undefined) {
    if (expectedBinding !== undefined) assertLedgerBinding(expectedBinding, bindingOf(retained));
    if (retained.database === null) return emptyLedger(retained.directory.stateDir);
    return openLedger(retained.directory.stateDir, false, { expectedBinding, handles: retained });
  }
  const binding = captureLedgerBinding(stateDir);
  if (expectedBinding !== undefined) assertLedgerBinding(expectedBinding, binding);
  if (binding.ledgerId === null) return emptyLedger(binding.stateDir);
  return openLedger(binding.stateDir, false, { expectedBinding: binding });
};

/**
 * Read-only status display: non-authoritative reporting only (N10-2),
 * never a registration input. Never initializes a missing ledger (8.3).
 */
export const listExistingArchives = (stateDir: string): ArchiveRow[] => {
  const ledger = openSessionArchiveLedgerForRead(stateDir);
  try { return ledger.listArchives(); } finally { ledger.close(); }
};
