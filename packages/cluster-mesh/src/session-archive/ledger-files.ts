import { randomBytes } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, statSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { SessionArchiveLedgerError } from './errors.js';

export const SESSION_ARCHIVE_LEDGER_FILE = 'ledger.sqlite3';
export const SESSION_ARCHIVE_LEDGER_LOCK_FILE = `${SESSION_ARCHIVE_LEDGER_FILE}.lock`;

export interface LedgerBinding {
  readonly stateDir: string;
  readonly directoryId: string | null;
  readonly ledgerId: string | null;
}

export const fileIdentity = (info: BigIntStats): string => `${info.dev}:${info.ino}`;

const fdDir = '/proc/self/fd';
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const inspect = <T>(path: string, read: () => T): T | null => {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SessionArchiveLedgerError(`cannot inspect session archive ledger location ${path}: ${String(error)}`);
  }
};

const canonicalLocation = (path: string): string => {
  const canonical = inspect(path, () => realpathSync(path));
  if (canonical !== null) return canonical;
  if (inspect(path, () => lstatSync(path)) !== null) {
    throw new SessionArchiveLedgerError(`cannot inspect session archive ledger location ${path}: unresolved link`);
  }
  const parent = dirname(path);
  if (parent === path) throw new SessionArchiveLedgerError(`cannot inspect session archive ledger root ${path}`);
  return join(canonicalLocation(parent), basename(path));
};

export const canonicalLedgerLocation = (stateDir: string): string => canonicalLocation(resolve(stateDir));

export const captureLedgerBinding = (stateDir: string): LedgerBinding => {
  const canonical = canonicalLedgerLocation(stateDir);
  const dbPath = join(canonical, SESSION_ARCHIVE_LEDGER_FILE);
  const directory = inspect(canonical, () => lstatSync(canonical, { bigint: true }));
  const database = inspect(dbPath, () => lstatSync(dbPath, { bigint: true }));
  if ((directory !== null && !directory.isDirectory()) || (database !== null && !database.isFile())) {
    throw new SessionArchiveLedgerError(`cannot inspect session archive ledger at ${canonical}: expected a directory and a regular database file`);
  }
  return Object.freeze({
    stateDir: canonical,
    directoryId: directory === null ? null : fileIdentity(directory),
    ledgerId: database === null ? null : fileIdentity(database),
  });
};

export const assertLedgerBinding = (expected: LedgerBinding, actual: LedgerBinding): void => {
  if (expected.stateDir !== actual.stateDir) {
    throw new SessionArchiveLedgerError(`this preparation was issued for ${expected.stateDir}, not ${actual.stateDir}`);
  }
  if (expected.directoryId !== actual.directoryId || expected.ledgerId !== actual.ledgerId) {
    throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${actual.stateDir} changed identity after preparation`);
  }
};

/**
 * The ledger directory itself, held open. The descriptor, not the pathname, is
 * the identity: the kernel cannot free the inode while it is held, so device
 * and inode can never be reused by a replacement, and a child named through
 * `/proc/self/fd/<n>` resolves inside this directory (R4-4, R7-1).
 */
export interface HeldDirectory {
  readonly stateDir: string;
  readonly handle: number;
  readonly identity: string;
  /** Set once this descriptor has been relinquished; release is idempotent. */
  released?: boolean;
}

/** One ledger file, held open, with the identity its descriptor reports. */
export interface HeldFile {
  readonly handle: number;
  readonly identity: string;
  /** Set once this descriptor has been relinquished; release is idempotent. */
  released?: boolean;
}

/**
 * The objects one ledger holds open. Whoever holds them owns them and releases
 * them; an opener given handles may extend them — the database appears on first
 * creation — but never closes what it did not open.
 */
export interface LedgerHandles {
  readonly directory: HeldDirectory;
  database: HeldFile | null;
}

const heldIdentity = (handle: number): string => fileIdentity(fstatSync(handle, { bigint: true }));

/**
 * Name a child of the held directory. Node exposes no `openat`, and resolving
 * through `/proc/self/fd/<n>` is the Linux equivalent: the kernel resolves the
 * name inside the directory the descriptor holds, never through the pathname
 * that once led to it (R7-1).
 */
export const anchoredName = (directory: HeldDirectory, name: string): string => `${fdDir}/${directory.handle}/${name}`;

/** Name the open file itself, so SQLite opens that inode and no other. */
export const descriptorName = (file: HeldFile): string => `${fdDir}/${file.handle}`;

const entryIdentity = (directory: HeldDirectory, name: string): string | null => {
  try {
    return fileIdentity(lstatSync(anchoredName(directory, name), { bigint: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SessionArchiveLedgerError(`cannot inspect session archive ledger ${name} at ${directory.stateDir}: ${String(error)}`);
  }
};

/** Hold the ledger directory open; a missing directory is created only when asked. */
export const holdDirectory = (stateDir: string, create: boolean): HeldDirectory | null => {
  const canonical = canonicalLedgerLocation(stateDir);
  if (create) {
    try { mkdirSync(canonical, { recursive: true, mode: 0o700 }); } catch (error) {
      throw new SessionArchiveLedgerError(`cannot create session archive ledger directory ${canonical}: ${String(error)}`);
    }
  }
  let handle: number;
  try {
    handle = openSync(canonical, directoryFlags);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new SessionArchiveLedgerError(`cannot hold session archive ledger directory ${canonical}: ${String(error)}`);
  }
  try {
    const info = fstatSync(handle, { bigint: true });
    if (!info.isDirectory()) throw new SessionArchiveLedgerError(`cannot hold session archive ledger directory ${canonical}: not a directory`);
    return { stateDir: canonical, handle, identity: fileIdentity(info), released: false };
  } catch (error) {
    closeSync(handle);
    throw error;
  }
};

const finishHeldFile = (directory: HeldDirectory, name: string, handle: number): HeldFile => {
  try {
    const info = fstatSync(handle, { bigint: true });
    if (!info.isFile()) throw new SessionArchiveLedgerError(`session archive ledger ${name} is not a regular file: ${directory.stateDir}`);
    return { handle, identity: fileIdentity(info), released: false };
  } catch (error) {
    closeSync(handle);
    throw error;
  }
};

/**
 * Hold the ledger file that already exists, or report its absence. This is
 * the only acquisition allowed to adopt an existing object; creation is a
 * separate act below, so the two can never be confused by a race.
 */
export const holdExistingFile = (directory: HeldDirectory, name: string): HeldFile | null => {
  const path = anchoredName(directory, name);
  let handle: number;
  try {
    handle = openSync(path, fileFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      throw new SessionArchiveLedgerError(`session archive ledger ${name} must not be a symlink: ${directory.stateDir}`);
    }
    throw new SessionArchiveLedgerError(`cannot inspect session archive ledger ${name} at ${directory.stateDir}: ${String(error)}`);
  }
  return finishHeldFile(directory, name, handle);
};

/**
 * Create the ledger file exclusively and privately. The open attempts
 * creation directly — never an ordinary open first — so a database another
 * writer created after absence was verified fails with EEXIST and is refused
 * as a stale snapshot instead of adopted (exclusive creation).
 */
export const createExclusiveFile = (directory: HeldDirectory, name: string): HeldFile => {
  const path = anchoredName(directory, name);
  let handle: number;
  try {
    handle = openSync(path, fileFlags | constants.O_CREAT | constants.O_EXCL, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${directory.stateDir} changed identity while opening`);
    }
    if (code === 'ELOOP') {
      throw new SessionArchiveLedgerError(`session archive ledger ${name} must not be a symlink: ${directory.stateDir}`);
    }
    throw new SessionArchiveLedgerError(`cannot create session archive ledger ${name} at ${directory.stateDir}: ${String(error)}`);
  }
  return finishHeldFile(directory, name, handle);
};

/**
 * Hold the ledger directory, and its database when one exists. Creating the
 * database is a write decision the opener takes against an identity it has
 * already verified, never a side effect of holding.
 */
export const holdLedgerHandles = (stateDir: string, create: boolean): LedgerHandles | null => {
  const directory = holdDirectory(stateDir, create);
  if (directory === null) return null;
  try {
    return { directory, database: holdExistingFile(directory, SESSION_ARCHIVE_LEDGER_FILE) };
  } catch (error) {
    directory.released = true;
    closeSync(directory.handle);
    throw error;
  }
};

/**
 * Relinquish each descriptor exactly once. The released flag is set before
 * the close, so a repeated release — including after a close that threw —
 * can never close a descriptor number another open has since reused.
 */
export const releaseLedgerHandles = (handles: LedgerHandles | null): void => {
  if (handles === null) return;
  const release = (held: HeldDirectory | HeldFile | null): void => {
    if (held === null || held.released === true) return;
    held.released = true;
    try { closeSync(held.handle); } catch { /* release the remaining descriptor */ }
  };
  release(handles.database);
  release(handles.directory);
};

/** The identity the held descriptors report, never a pathname lookup. */
export const bindingOf = (handles: LedgerHandles): LedgerBinding => Object.freeze({
  stateDir: handles.directory.stateDir,
  directoryId: handles.directory.identity,
  ledgerId: handles.database === null ? null : handles.database.identity,
});

/**
 * Re-verify a recorded identity through the held descriptors: the directory and
 * the database entry must still be the objects that identity was captured from
 * (R4-4). Nothing here consults the pathname, so a replacement cannot borrow the
 * recorded device and inode while the descriptors are held.
 */
export const assertHeldHandles = (handles: LedgerHandles, expected: LedgerBinding): void => {
  const stale = (): never => {
    throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${handles.directory.stateDir} changed identity after preparation`);
  };
  if (heldIdentity(handles.directory.handle) !== expected.directoryId) stale();
  if (handles.database !== null && heldIdentity(handles.database.handle) !== expected.ledgerId) stale();
  if (entryIdentity(handles.directory, SESSION_ARCHIVE_LEDGER_FILE) !== expected.ledgerId) stale();
};

const canonicalName = (path: string, refuse: () => never): string => {
  try { return realpathSync(path); } catch { return refuse(); }
};

/** Snapshot live regular-file descriptors: fd number to device:inode. */
export const connectionDescriptors = (): Map<number, string> => {
  const entries = inspect(fdDir, () => readdirSync(fdDir));
  if (entries === null) {
    throw new SessionArchiveLedgerError(`ledger connection verification requires procfs at ${fdDir}`);
  }
  const open = new Map<number, string>();
  for (const entry of entries) {
    const fd = Number(entry);
    if (!Number.isInteger(fd)) continue;
    const info = inspect(entry, () => statSync(join(fdDir, entry), { bigint: true }));
    if (info?.isFile()) open.set(fd, fileIdentity(info));
  }
  return open;
};

/**
 * Bind the opened connection to the held database descriptor. SQLite is
 * handed only `descriptorName(database)`, and its constructor is synchronous:
 * the one descriptor that appears during that construction, on the held
 * inode, is the connection's own. No pathname and no later directory entry
 * participates, so restoring the pathname afterwards cannot reattribute the
 * connection (R4-4). Node exposes no VFS hook returning SQLite's descriptor,
 * so this synchronous-window binding is the connection-specific evidence
 * available; the retained number is re-verified at every write.
 */
export const bindConnectionDescriptor = (before: ReadonlyMap<number, string>, database: HeldFile, stateDir: string): number => {
  const added = [...connectionDescriptors()].filter(([fd, identity]) => before.get(fd) !== identity && identity === database.identity);
  if (added.length !== 1) {
    throw new SessionArchiveLedgerError(`stale snapshot: cannot bind the opened SQLite connection to ${stateDir}`);
  }
  return added[0]![0];
};

/** The bound connection descriptor must still report the held inode. */
export const assertConnectionDescriptor = (fd: number, database: HeldFile, stateDir: string): void => {
  const stale = (): never => {
    throw new SessionArchiveLedgerError(`stale snapshot: the opened SQLite connection is not bound to ${stateDir}`);
  };
  const info = inspect(`${fdDir}/${fd}`, () => statSync(`${fdDir}/${fd}`, { bigint: true }));
  if (info === null || !info.isFile() || fileIdentity(info) !== database.identity) stale();
};

/**
 * The connection reports the database it opened, and that report must name
 * the object these descriptors hold — the stored filename SQLite canonicalized
 * at open time, which a substitution during opening leaves pointing at the
 * substitute's former name even after the pathname is restored (R4-4).
 */
export const assertConnectionDatabase = (reported: string, handles: LedgerHandles, database: HeldFile): void => {
  const stale = (): never => {
    throw new SessionArchiveLedgerError(`stale snapshot: the opened SQLite connection is not bound to ${handles.directory.stateDir}`);
  };
  if (heldIdentity(database.handle) !== database.identity || handles.database?.handle !== database.handle) stale();
  if (entryIdentity(handles.directory, SESSION_ARCHIVE_LEDGER_FILE) !== database.identity) {
    throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${handles.directory.stateDir} changed identity while opening`);
  }
  const entry = canonicalName(anchoredName(handles.directory, SESSION_ARCHIVE_LEDGER_FILE), stale);
  const opened = canonicalName(descriptorName(database), stale);
  if (entry !== opened || canonicalName(reported, stale) !== entry) stale();
};

/** The exclusive ledger lock: one held descriptor on the lock file. */
export interface HeldLock {
  readonly directory: HeldDirectory;
  readonly handle: number;
  /** Device and inode of the entry this acquisition created, retained so a
   * release or cleanup can refuse to unlink a replacement entry (N12-4). */
  readonly identity: string;
  /** Set once released; release is idempotent and happens exactly once. */
  released?: boolean;
}

/** The record an entry carries: who created it and when. The diagnostic is
 * descriptor-based and bounded: it opens the entry inside the held directory
 * without following a symlink and without blocking on a non-regular entry,
 * reads at most one small record, and refuses anything that is not a regular
 * file. Every failure returns null, so an unreadable record still yields the
 * busy refusal (N12-3). */
const readLockRecord = (directory: HeldDirectory): string[] | null => {
  let handle: number;
  try {
    handle = openSync(anchoredName(directory, SESSION_ARCHIVE_LEDGER_LOCK_FILE), fileFlags);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(handle, { bigint: true }).isFile()) return null;
    const record = Buffer.alloc(512);
    const bytes = readSync(handle, record, 0, record.length, 0);
    if (bytes === 0) return null;
    const lines = record.subarray(0, bytes).toString('utf8').split('\n').map((line) => line.trim());
    const pid = Number(lines[0]);
    const createdAt = lines[1] ?? '';
    if (!Number.isInteger(pid) || pid <= 0 || createdAt === '') return null;
    return [String(pid), createdAt];
  } catch {
    return null;
  } finally {
    try { closeSync(handle); } catch { /* the busy refusal is the outcome */ }
  }
};

/**
 * Acquire the exclusive ledger lock inside the held directory (N10-1):
 * create-exclusive, descriptor-relative, private, recording the holder's pid
 * and creation time. A present entry always yields a busy error naming its
 * path and record: this module never reclaims a lock by itself (ruling 11.2,
 * N11-1), because no liveness probe is authoritative across pid namespaces and
 * an inode check followed by an unlink is not atomic. The documented offline
 * recovery is the operator action: confirm that no registration is running,
 * then remove `ledger.sqlite3.lock`.
 */
export const acquireLedgerLock = (directory: HeldDirectory, stateDir: string): HeldLock => {
  const path = join(stateDir, SESSION_ARCHIVE_LEDGER_LOCK_FILE);
  const anchored = anchoredName(directory, SESSION_ARCHIVE_LEDGER_LOCK_FILE);
  const busy = (detail: string): never => {
    throw new SessionArchiveLedgerError(`session archive ledger at ${stateDir} is busy: ${detail}`);
  };
  let handle: number;
  try {
    handle = openSync(anchored, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw new SessionArchiveLedgerError(`cannot acquire the session archive ledger lock at ${stateDir}: ${String(error)}`);
    }
    const record = readLockRecord(directory);
    return busy(record === null
      ? `${path} exists and its holder record cannot be read; remove it only when no registration is running`
      : `${path} is held by pid ${record[0]} since ${record[1]}; remove it only when no registration is running`);
  }
  // The acquired inode identity is retained before anything can fail, so
  // cleanup below can prove the entry at the lock path is still this lock's
  // own entry before it unlinks anything (N12-4).
  let identity: string | undefined;
  try {
    identity = fileIdentity(fstatSync(handle, { bigint: true }));
    fchmodSync(handle, 0o600);
    writeSync(handle, `${process.pid}\n${new Date().toISOString()}\n${randomBytes(8).toString('hex')}\n`);
    fsyncSync(handle);
    return { directory, handle, identity, released: false };
  } catch (error) {
    // A failed initialization removes the entry it created — before closing
    // its descriptor — so it can never block a later registration (N11-2).
    // An entry that no longer carries the acquired identity is a
    // replacement, never this lock's to remove (N12-4). The initialization
    // failure stays primary: removal and close are both attempted and every
    // failure is reported with it (N12-6).
    const failures: unknown[] = [error];
    try {
      if (identity !== undefined && entryIdentity(directory, SESSION_ARCHIVE_LEDGER_LOCK_FILE) === identity) {
        unlinkSync(anchored);
      }
    } catch (cleanupError) {
      failures.push(cleanupError);
    }
    try { closeSync(handle); } catch (closeError) { failures.push(closeError); }
    if (failures.length === 1) throw error;
    throw new SessionArchiveLedgerError(`cannot initialize the session archive ledger lock ${path}: ${failures.map((failure) => String(failure)).join('; cleanup also failed: ')}`);
  }
};

/**
 * Release the ledger lock exactly once: unlink the entry this lock created,
 * then close its descriptor, which stays a single closure. The entry's
 * identity is checked against the acquired inode before any unlink, so a
 * replacement entry is refused, never deleted (N12-4). An unlink failure is
 * surfaced, never swallowed: an entry outliving its holder blocks every
 * later registration (N11-2). Must run while the held directory descriptor is
 * still open.
 */
export const releaseLedgerLock = (lock: HeldLock | undefined): void => {
  if (lock === undefined || lock.released === true) return;
  lock.released = true;
  let failure: unknown;
  try {
    if (entryIdentity(lock.directory, SESSION_ARCHIVE_LEDGER_LOCK_FILE) !== lock.identity) {
      throw new Error('the lock entry changed identity since it was acquired; refusing to remove a replacement entry');
    }
    unlinkSync(anchoredName(lock.directory, SESSION_ARCHIVE_LEDGER_LOCK_FILE));
  } catch (error) {
    failure = error;
  }
  try {
    closeSync(lock.handle);
  } catch (error) {
    failure ??= error;
  }
  if (failure !== undefined) {
    throw new SessionArchiveLedgerError(`cannot release the session archive ledger lock at ${lock.directory.stateDir}: ${String(failure)}`);
  }
};
