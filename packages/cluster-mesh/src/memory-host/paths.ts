// The private files of the memory host, inside one state folder the hosting
// service gives. This module names nothing outside that folder and reads no
// environment. Every access fails closed: a symbolic link, a foreign owner, an
// extra hard link or any group or other permission is a refusal, never a repair.
import { randomBytes } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export type MemoryStateRefusal = 'not-absolute' | 'outside-state' | 'symbolic-link' | 'wrong-type' | 'foreign-owner' | 'wrong-mode' | 'hard-link';

/** A private file or folder is not private. The message names the rule and never a content. */
export class MemoryStateUnsafeError extends Error {
  readonly code = 'memory-state-unsafe' as const;
  constructor(readonly refusal: MemoryStateRefusal, readonly path: string) {
    super(`memory state refused (${refusal})`);
    this.name = 'MemoryStateUnsafeError';
  }
}

export interface MemoryStatePaths {
  readonly stateDir: string;
  readonly enrolmentFile: string;
  readonly lockFile: string;
  databaseFile(workspaceId: string): string;
  pseudonymKeyFile(workspaceId: string): string;
  tokenFile(workspaceId: string, cli: string): string;
}

const SEGMENT = /^[a-z0-9][a-z0-9-]{0,95}$/;
/** One folder or file name inside the state folder. */
export const isStateSegment = (value: string): boolean => SEGMENT.test(value);
const segment = (value: string): string => {
  if (!isStateSegment(value)) throw new MemoryStateUnsafeError('outside-state', value);
  return value;
};

export const memoryStatePaths = (stateDir: string): MemoryStatePaths => {
  if (typeof stateDir !== 'string' || !isAbsolute(stateDir)) throw new MemoryStateUnsafeError('not-absolute', String(stateDir));
  const workspace = (workspaceId: string): string => join(stateDir, 'workspaces', segment(workspaceId));
  return Object.freeze({
    stateDir,
    enrolmentFile: join(stateDir, 'enrolment.json'),
    lockFile: join(stateDir, 'enrolment.lock'),
    databaseFile: (workspaceId: string) => join(workspace(workspaceId), 'session.db'),
    pseudonymKeyFile: (workspaceId: string) => join(workspace(workspaceId), 'pseudonym.key'),
    tokenFile: (workspaceId: string, cli: string) => join(workspace(workspaceId), 'tokens', segment(cli)),
  });
};

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

const requirePrivate = (stats: Stats, path: string, kind: 'file' | 'folder'): void => {
  const refuse = (refusal: MemoryStateRefusal): never => { throw new MemoryStateUnsafeError(refusal, path); };
  if (stats.isSymbolicLink()) refuse('symbolic-link');
  if (kind === 'file' ? !stats.isFile() : !stats.isDirectory()) refuse('wrong-type');
  if (stats.uid !== process.geteuid?.()) refuse('foreign-owner');
  if ((stats.mode & 0o077) !== 0) refuse('wrong-mode');
  if (kind === 'file' && stats.nlink !== 1) refuse('hard-link');
};

/** The folders from the state folder down to the one that holds `file`, outermost first. */
const foldersOf = (stateDir: string, file: string): readonly string[] => {
  const inside = relative(stateDir, dirname(file));
  if (isAbsolute(inside) || inside.split(sep).includes('..')) throw new MemoryStateUnsafeError('outside-state', file);
  const folders = [stateDir];
  for (const name of inside.split(sep).filter((part) => part.length > 0)) folders.push(join(folders[folders.length - 1]!, name));
  return folders;
};

/** Check every folder down to `file`. False when one does not exist yet. */
const checkFolders = (stateDir: string, file: string): boolean => {
  for (const folder of foldersOf(stateDir, file)) {
    const known = lstatSync(folder, { throwIfNoEntry: false });
    if (known === undefined) return false;
    requirePrivate(known, folder, 'folder');
  }
  return true;
};

const createFolders = (stateDir: string, file: string): void => {
  for (const folder of foldersOf(stateDir, file)) {
    // Only the state folder may need parents: they belong to the hosting service.
    try { mkdirSync(folder, { mode: 0o700, recursive: folder === stateDir }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    requirePrivate(lstatSync(folder), folder, 'folder');
  }
};

const openPrivate = (file: string): number | null => {
  try {
    return openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error)) return null;
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new MemoryStateUnsafeError('symbolic-link', file);
    throw error;
  }
};

/** The text of a private file, or null when it does not exist. It creates nothing. */
export const readPrivateFile = (stateDir: string, file: string): string | null => {
  if (!checkFolders(stateDir, file)) return null;
  const fd = openPrivate(file);
  if (fd === null) return null;
  try {
    requirePrivate(fstatSync(fd), file, 'file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
};

/** Replace a private file as a whole: written aside, synced, then renamed over it. `replaceable` skips the
 * sync, so a power cut may lose the file. Only the session note of a hook uses it, because a hook must not
 * wait for a slow disk. Tokens, keys and the enrolment never use it. */
export const writePrivateFile = (stateDir: string, file: string, data: string, replaceable = false): void => {
  createFolders(stateDir, file);
  readPrivateFile(stateDir, file); // an unsafe incumbent is refused, not replaced
  const aside = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  const fd = openSync(aside, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, data);
      if (!replaceable) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(aside, file);
  } catch (error) {
    rmSync(aside, { force: true });
    throw error;
  }
  if (replaceable) return;
  const folder = openSync(dirname(file), constants.O_RDONLY);
  try { fsyncSync(folder); } finally { closeSync(folder); }
};

/** Create an empty private file, or check the one that is already there. */
export const ensurePrivateFile = (stateDir: string, file: string): void => {
  createFolders(stateDir, file);
  // Checked by `lstat` alone: opening and closing a live SQLite file drops the locks of its owner.
  const known = lstatSync(file, { throwIfNoEntry: false });
  if (known !== undefined) return requirePrivate(known, file, 'file');
  closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
};

export const removePrivateFile = (stateDir: string, file: string): void => {
  if (checkFolders(stateDir, file)) rmSync(file, { force: true });
};
