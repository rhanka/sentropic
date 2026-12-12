import { basename, dirname, join, resolve } from 'node:path';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { SessionArchiveLedgerError } from './errors.js';

export const SESSION_ARCHIVE_LEDGER_FILE = 'ledger.sqlite3';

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

export const captureLedgerBinding = (stateDir: string): LedgerBinding => {
  const canonical = canonicalLocation(resolve(stateDir));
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
}

/** One ledger file, held open, with the identity its descriptor reports. */
export interface HeldFile {
  readonly handle: number;
  readonly identity: string;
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
  const canonical = canonicalLocation(resolve(stateDir));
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
    return { stateDir: canonical, handle, identity: fileIdentity(info) };
  } catch (error) {
    closeSync(handle);
    throw error;
  }
};

/**
 * Hold one ledger file open. Creation is exclusive and private, so a file
 * another writer created in the meantime is refused instead of adopted (MAJOR
 * 9); the pathname never supplies the object, the descriptor does.
 */
export const holdFile = (directory: HeldDirectory, name: string, create: boolean): HeldFile | null => {
  const path = anchoredName(directory, name);
  let handle: number;
  try {
    handle = openSync(path, fileFlags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      throw new SessionArchiveLedgerError(`session archive ledger ${name} must not be a symlink: ${directory.stateDir}`);
    }
    if (code !== 'ENOENT') {
      throw new SessionArchiveLedgerError(`cannot inspect session archive ledger ${name} at ${directory.stateDir}: ${String(error)}`);
    }
    if (!create) return null;
    try {
      handle = openSync(path, fileFlags | constants.O_CREAT | constants.O_EXCL, 0o600);
    } catch (creation) {
      // EEXIST: a concurrent writer created it after this ledger looked.
      if ((creation as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new SessionArchiveLedgerError(`stale snapshot: the ledger at ${directory.stateDir} changed identity while opening`);
      }
      throw new SessionArchiveLedgerError(`cannot create session archive ledger ${name} at ${directory.stateDir}: ${String(creation)}`);
    }
  }
  try {
    const info = fstatSync(handle, { bigint: true });
    if (!info.isFile()) throw new SessionArchiveLedgerError(`session archive ledger ${name} is not a regular file: ${directory.stateDir}`);
    return { handle, identity: fileIdentity(info) };
  } catch (error) {
    closeSync(handle);
    throw error;
  }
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
    return { directory, database: holdFile(directory, SESSION_ARCHIVE_LEDGER_FILE, false) };
  } catch (error) {
    closeSync(directory.handle);
    throw error;
  }
};

export const releaseLedgerHandles = (handles: LedgerHandles | null): void => {
  if (handles === null) return;
  const database = handles.database;
  if (database !== null) {
    try { closeSync(database.handle); } catch { /* release the remaining descriptor */ }
  }
  try { closeSync(handles.directory.handle); } catch { /* already released */ }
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

/**
 * The connection reports the database it opened, and that report must name the
 * object these descriptors hold. Descriptor-set diffing could only infer which
 * handle belonged to SQLite; the connection answers for itself (R4-4).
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
