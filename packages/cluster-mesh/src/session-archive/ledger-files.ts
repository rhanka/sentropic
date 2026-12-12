import { basename, dirname, join, resolve } from 'node:path';
import { lstatSync, readdirSync, realpathSync, statSync, type BigIntStats } from 'node:fs';
import { SessionArchiveLedgerError } from './errors.js';

export const SESSION_ARCHIVE_LEDGER_FILE = 'ledger.sqlite3';

export interface LedgerBinding {
  readonly stateDir: string;
  readonly directoryId: string | null;
  readonly ledgerId: string | null;
}

export const fileIdentity = (info: BigIntStats): string => `${info.dev}:${info.ino}`;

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

const fdDir = '/proc/self/fd';

/** Snapshot live regular descriptors around the synchronous SQLite open. */
export const databaseDescriptors = (): Map<string, string> => {
  const entries = inspect(fdDir, () => readdirSync(fdDir));
  if (entries === null) throw new SessionArchiveLedgerError(`ledger identity verification requires procfs at ${fdDir}`);
  const open = new Map<string, string>();
  for (const fd of entries) {
    const path = join(fdDir, fd);
    const info = inspect(path, () => statSync(path, { bigint: true }));
    if (info?.isFile()) open.set(fd, fileIdentity(info));
  }
  return open;
};

export const openedDatabaseDescriptor = (before: ReadonlyMap<string, string>, binding: LedgerBinding): string => {
  const added = [...databaseDescriptors()].filter(([fd, id]) => before.get(fd) !== id);
  if (added.length !== 1 || added[0]![1] !== binding.ledgerId) {
    throw new SessionArchiveLedgerError(`stale snapshot: cannot bind the opened SQLite handle to ${binding.stateDir}`);
  }
  return added[0]![0];
};

export const assertDatabaseDescriptor = (fd: string, binding: LedgerBinding): void => {
  const path = join(fdDir, fd);
  const info = inspect(path, () => statSync(path, { bigint: true }));
  if (info === null || fileIdentity(info) !== binding.ledgerId) {
    throw new SessionArchiveLedgerError(`stale snapshot: SQLite no longer holds the bound ledger at ${binding.stateDir}`);
  }
};
