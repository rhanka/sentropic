// SQLite ledger core for Lot 1 (DESIGN-r4-clean section 8.1): namespaces,
// archives, receipts, holds and known keys. WAL, synchronous FULL,
// foreign keys, bounded busy timeout, private 0700/0600 files.
import { randomBytes } from 'node:crypto';
import { chmodSync, fchmodSync, fstatSync, readSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertBatchInvariants, assertWriteInvariants, archiveRowSnapshot, type ArchiveBatch } from './archive-writes.js';
import { SessionArchiveConflictError, SessionArchiveLedgerError } from './errors.js';
import { assertRetainedKey, decryptBlob, encryptBlob, loadOrCreateKey, type LedgerKey } from './ledger-crypto.js';
import { anchoredName, acquireLedgerLock, assertConnectionDatabase, assertHeldHandles, assertLedgerBinding, bindingOf, assertConnectionDescriptor, bindConnectionDescriptor, captureLedgerBinding, connectionDescriptors, createExclusiveFile, descriptorName, holdLedgerHandles, releaseLedgerHandles, releaseLedgerLock, SESSION_ARCHIVE_LEDGER_FILE, type HeldFile, type HeldLock, type LedgerBinding, type LedgerHandles } from './ledger-files.js';
import type { ArchiveRow } from './ledger-types.js';
import { assertValidLegacyAdoptionManifest } from './manifest.js';
import { assertArchivePreparation } from './register.js';

export { SESSION_ARCHIVE_LEDGER_KEY_FILE, SESSION_ARCHIVE_SCHEMA } from './ledger-crypto.js';
export * from './ledger-types.js';
export type { ArchiveBatch, ArchiveWrite } from './archive-writes.js';
export { SESSION_ARCHIVE_LEDGER_FILE } from './ledger-files.js';
/** Ledger format version. It is encoded in the format magic written to page 1
 * `application_id`, so a ledger written by a later version is refused, not
 * guessed. Version 2 binds the metadata AAD without delimiter ambiguity
 * (MINOR 17). */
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
const USER_VERSION_OFFSET = 60; // The field the confirmation nonce is committed to.

/** Ledger format magic: "SAL" plus the ledger format version, written to page 1
 * `application_id` when the ledger is created and checked on every open. */
export const SESSION_ARCHIVE_LEDGER_APPLICATION_ID = 0x53414c00 | SESSION_ARCHIVE_LEDGER_VERSION;

/** Run one step of a cleanup sequence, keeping its failure instead of letting
 * it replace an earlier one (N12-6). */
const attempt = (failures: unknown[], step: () => void): void => {
  try { step(); } catch (error) { failures.push(error); }
};

/** Report every collected failure together; a lone failure is rethrown
 * unchanged, so a caller still sees the original error itself (N12-6). */
const reportFailures = (failures: readonly unknown[]): never => {
  if (failures.length === 1) throw failures[0];
  throw new SessionArchiveLedgerError(failures.map((failure) => String(failure)).join('; cleanup also failed: '));
};

const headerField = (db: DatabaseSync, field: 'application_id' | 'user_version'): number =>
  Number((db.prepare(`PRAGMA main.${field}`).get() as Record<string, number>)[field]);

/**
 * Refuse a ledger whose main-file page 1 already names another module,
 * reading the application id through the held descriptor without writing or
 * touching the connection. A zero or unreadable field, and any page 1 still
 * pending in the WAL, are left to the connection-effective eligibility read
 * that follows before the confirmation commits (ruling 11.1, N12-1).
 */
const assertHeldFormatMagic = (database: HeldFile, stateDir: string): void => {
  const field = Buffer.alloc(4);
  if (readSync(database.handle, field, 0, field.length, APPLICATION_ID_OFFSET) !== field.length) return;
  const applicationId = field.readInt32BE();
  if (applicationId !== 0 && applicationId !== SESSION_ARCHIVE_LEDGER_APPLICATION_ID) {
    throw new SessionArchiveLedgerError(`session archive ledger at ${stateDir} is not a session archive ledger: application id ${applicationId}, expected ${SESSION_ARCHIVE_LEDGER_APPLICATION_ID}; a foreign ledger is never rewritten`);
  }
};

/**
 * Require every frame the WAL still holds to have reached the main file: the
 * held-descriptor read below only sees page 1 once a FULL checkpoint has
 * backfilled it. The condition is exact — `busy === 0` and either no WAL log
 * to copy (`log === -1`) or `checkpointed === log`.
 */
const checkpoint = (db: DatabaseSync, journalMode: string): void => {
  if (journalMode !== 'wal') return;
  const row = db.prepare('PRAGMA main.wal_checkpoint(FULL)').get() as { busy: number; log: number; checkpointed: number };
  if (Number(row.busy) !== 0 || (Number(row.log) !== -1 && Number(row.checkpointed) !== Number(row.log))) {
    throw new Error('the WAL checkpoint was busy');
  }
};

/**
 * Prove this connection writes the held file by committing a random nonce into
 * page 1 `user_version` — a header field this module owns — and reading it
 * back through the held descriptor. Nothing is restored: the nonce simply is
 * the last confirmation, so a crash leaves a stale nonce instead of a value
 * some recovery protocol has to put back (ruling 11.1, N11-3, N11-4).
 * `application_id` is never written here: it is the fixed ledger format magic,
 * so a file another module formatted is refused rather than rewritten.
 * Eligibility is re-read inside this transaction and before the nonce write, so
 * a format that changed after opening never receives another committed nonce
 * (N12-1).
 */
const confirmHeaderWrite = (db: DatabaseSync, database: HeldFile, journalMode: string, assertEligibleFormat: () => void): void => {
  const header = Buffer.alloc(4);
  const heldNonce = (): number | undefined =>
    readSync(database.handle, header, 0, header.length, USER_VERSION_OFFSET) === header.length
      ? header.readInt32BE()
      : undefined;
  let nonce: number;
  // A nonce that repeats the value it replaces would not prove the commit:
  // it must differ from zero and from both previous values — the one this
  // connection reads and the one the held descriptor reads, which can
  // differ while a WAL frame is still pending (N12-5).
  const heldValue = heldNonce();
  const connectionValue = headerField(db, 'user_version');
  do { nonce = randomBytes(4).readInt32BE(); } while (nonce === 0 || nonce === connectionValue || nonce === heldValue);
  db.exec('BEGIN IMMEDIATE');
  try {
    // The format this transaction writes into is re-read here, before the
    // nonce: a database that changed format after this ledger opened is
    // refused while its header is still untouched (N12-1).
    assertEligibleFormat();
    db.exec(`PRAGMA main.user_version = ${nonce}`);
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the confirmation failure */ }
    throw error;
  }
  checkpoint(db, journalMode);
  if (heldNonce() !== nonce) throw new Error('the held database header did not contain the confirmation value');
};

/**
 * Confirm a write connection writes the held database file, failing closed
 * with a stale-snapshot error — or a distinct busy error when the confirmation
 * could not complete — before anything is read or written through the
 * connection (N10-2). A format that became ineligible is refused as itself,
 * inside the transaction and before the nonce (N12-1).
 */
const verifyWriteConnection = (db: DatabaseSync, database: HeldFile, stateDir: string, assertEligibleFormat: () => void): void => {
  const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  try {
    confirmHeaderWrite(db, database, mode, assertEligibleFormat);
  } catch (error) {
    // A format refusal is the authoritative reason and is reported as it is;
    // only a confirmation that could not complete is a stale snapshot or a
    // busy ledger (N12-1).
    if (error instanceof SessionArchiveLedgerError) throw error;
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
    // Every cleanup failure is reported with the cause that made this open
    // fail, and no cleanup step is skipped (N12-6).
    const failures: unknown[] = [error];
    attempt(failures, releaseLock);
    if (owns) attempt(failures, () => releaseLedgerHandles(handles));
    reportFailures(failures);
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
  // Only the literal prefix `sqlite_` marks an internal table: LIKE reads the
  // underscore as a wildcard, which would hide a user table such as
  // `sqliteData` and make its database look unformatted (N13-1).
  const tableCount = (): number => Number((db.prepare("SELECT count(*) AS tables FROM sqlite_master WHERE type = 'table' AND lower(substr(name, 1, 7)) <> 'sqlite_'").get() as { tables: number }).tables);
  let schemaReady = false;
  // The format state this ledger object confirmed at open, and updates after
  // its own initialization commits: the write transaction compares against
  // it before it writes anything (N12-2). Zero means not formatted yet.
  let formatApplicationId = 0;
  /**
   * Refuse a format this build did not create, given the application id and
   * table presence read through the connection — the only read that sees a
   * page 1 still pending in the WAL. Zero is eligible only with no tables: a
   * database carrying tables but no magic is never adopted silently.
   */
  const refuseIneligibleFormat = (applicationId: number, tables: number): void => {
    if (applicationId !== 0 && applicationId !== SESSION_ARCHIVE_LEDGER_APPLICATION_ID) {
      throw new SessionArchiveLedgerError(`session archive ledger at ${stateDir} is not a session archive ledger: application id ${applicationId}, expected ${SESSION_ARCHIVE_LEDGER_APPLICATION_ID}; a foreign ledger is never rewritten`);
    }
    if (applicationId === 0 && tables > 0) {
      throw new SessionArchiveLedgerError(`session archive ledger at ${stateDir} carries tables but no ledger format magic`);
    }
  };
  /**
   * Eligibility of the format this connection writes into, read through the
   * connection itself: only that read sees a page 1 still pending in the WAL.
   * Refusal-only, and read again inside every confirmation transaction, so it
   * authorizes no write by itself (N12-1).
   */
  const assertEligibleFormat = (): void => refuseIneligibleFormat(headerField(db, 'application_id'), tableCount());
  let sqliteClosed = false;
  const close = (): void => {
    if (sqliteClosed) return;
    // Every remaining step is attempted and every failure is kept: a close
    // exception is reported with the cleanup failures that follow it, and they
    // with it — none replaces another (N12-6).
    const failures: unknown[] = [];
    attempt(failures, () => { db.close(); sqliteClosed = true; });
    // The lock is released through the still-open held directory, before the
    // descriptors it names are relinquished (N10-1). The descriptors are
    // relinquished even when the lock release fails (N12-6).
    attempt(failures, releaseLock);
    if (owns) attempt(failures, () => releaseLedgerHandles(handles));
    if (failures.length > 0) reportFailures(failures);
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
    // The confirmation writes a nonce into page 1, so a page 1 that already
    // names another module must be refused before it, with nothing written at
    // all (ruling 11.1, N12-1). The held-descriptor magic read catches a
    // foreign main file without touching the connection; it cannot see a
    // page 1 still pending in the WAL, so format eligibility is then read
    // effectively through the connection — application id and table presence
    // — before any confirmation commits. That read is refusal-only: no
    // registration proceeds on it, and the format is revalidated below on
    // the confirmed connection and again inside the write transaction.
    if (create) assertHeldFormatMagic(database, stateDir);
    // The authoritative schema decisions are read only after the write
    // connection is confirmed (N10-2). A held file with no bytes cannot hold
    // a schema, so confirming it at open would only write a header into a
    // file nobody wrote yet; the first write transaction confirms it there
    // instead.
    if (create && Number(fstatSync(database.handle, { bigint: true }).size) > 0) {
      assertEligibleFormat();
      // The confirmation sequence itself is serialized: held for the whole
      // registration when lockOnOpen took the lock, otherwise under a
      // temporary lock released as soon as the confirmation value is
      // committed (N10-1).
      const temporary = lock === undefined;
      if (temporary) lock = acquireLedgerLock(directory, stateDir);
      // A release failure is reported with the confirmation failure instead of
      // replacing it (N12-6).
      const failed: unknown[] = [];
      attempt(failed, () => verifyWriteConnection(db, database, stateDir, assertEligibleFormat));
      if (temporary) attempt(failed, releaseLock);
      if (failed.length > 0) reportFailures(failed);
      assertConnected();
    }
    // Revalidated after attribution: page 1 belongs to this module, read on
    // the confirmed connection including anything a WAL still held (ruling
    // 11.1, 11.4, N12-1). The write transaction re-reads it once more before
    // it initializes or writes (N12-2).
    const applicationId = headerField(db, 'application_id');
    const tables = tableCount();
    refuseIneligibleFormat(applicationId, tables);
    formatApplicationId = applicationId;
    schemaReady = tables > 0;
  } catch (error) {
    // A refused connection closes its database and, when this call opened the
    // handles, releases them too: a caller never inherits a leak (R4-4). No
    // step is skipped, and the refusal and every cleanup failure are reported
    // together (N12-6).
    const failures: unknown[] = [error];
    attempt(failures, () => db.close());
    attempt(failures, releaseLock);
    if (owns) attempt(failures, () => releaseLedgerHandles(handles));
    reportFailures(failures);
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
        verifyWriteConnection(db, database, stateDir, assertEligibleFormat);
      } catch (error) {
        // The verification failure stays primary, and every close failure on
        // the way out is reported with it instead of being discarded (N12-6).
        const failures: unknown[] = [error];
        attempt(failures, close);
        reportFailures(failures);
      }
      assertConnected();
      // Early refusal only: an ineligible format is turned away before the
      // WAL switch below writes anything. The authoritative comparison is
      // the one inside the transaction (N12-2).
      assertEligibleFormat();
      if (!schemaReady) {
        // First write to a fresh ledger: switch to WAL (its own header sync),
        // then schema + data commit together below in one transaction.
        if (mode !== 'wal') db.exec('PRAGMA journal_mode=WAL;');
        restrict();
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        // Schema state and application id are re-read and compared here,
        // inside the write transaction and before any initialization: the
        // values cached at open never authorize a schema write by
        // themselves, so a format validated here cannot be this
        // transaction's own write (ruling 11.4, N12-2).
        const transactionApplicationId = headerField(db, 'application_id');
        const transactionTables = tableCount();
        if (transactionApplicationId !== formatApplicationId || (transactionTables > 0) !== schemaReady) {
          throw new SessionArchiveConflictError(`stale snapshot: the ledger format changed at ${stateDir} after this ledger was opened`);
        }
        if (!schemaReady) {
          db.exec(SCHEMA);
          // The ledger format magic is written once, at creation, inside the
          // transaction that creates the schema. It is never rewritten: every
          // later open checks it, and a foreign value is refused (ruling 11.1).
          db.exec(`PRAGMA main.application_id = ${SESSION_ARCHIVE_LEDGER_APPLICATION_ID}`);
        }
        if (headerField(db, 'application_id') !== SESSION_ARCHIVE_LEDGER_APPLICATION_ID) {
          throw new SessionArchiveConflictError(`stale snapshot: the ledger format magic changed at ${stateDir}`);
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
      formatApplicationId = SESSION_ARCHIVE_LEDGER_APPLICATION_ID;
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
      // taken here for a direct write, released once the commit is durable.
      // A concurrent writer waits on SQLite's busy timeout or fails busy —
      // never a false identity error.
      const heldHere = lock === undefined;
      if (heldHere) lock = acquireLedgerLock(directory, stateDir);
      // The lock is released whether or not the write succeeded, and a release
      // failure is reported with the write failure rather than replacing it
      // (N12-6).
      const failures: unknown[] = [];
      attempt(failures, () => applyUnlocked(batch, now));
      if (heldHere) attempt(failures, releaseLock);
      if (failures.length > 0) reportFailures(failures);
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
