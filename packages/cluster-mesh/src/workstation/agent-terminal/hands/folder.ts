// SPDX-License-Identifier: Apache-2.0
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { secretRule } from './secrets.js';

/** A refusal is a sentence for the model. It never carries the content of a file. */
export class Refusal extends Error {}
export class SizeRefusal extends Refusal {}

export const MAX_FILE_BYTES = 8 * 1024 * 1024;

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;

export interface Folder {
  /** Real path of the repository root. */
  readonly root: string;
  /** Refuses a file that has a second name (a hard link): the other one can be anywhere on the disk. */
  readonly single?: boolean;
}

/** Relative path from `parent`, or null when `child` is not inside. */
export function inside(parent: string, child: string): string | null {
  const rel = relative(parent, child);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
}

/** Real path of the folder. A folder that holds the home of the owner is refused: it would open every account file. */
export function openFolder(path: string, home: string = homedir(), single = false): Folder {
  const root = realpathSync(path);
  let realHome = home;
  try { realHome = realpathSync(home); } catch { /* a missing home holds nothing */ }
  if (dirname(root) === root || inside(root, realHome) !== null) {
    throw new Refusal(`${root} holds the home folder: open stp inside a repository`);
  }
  return { root, single };
}

export interface Place {
  /** Relative path after every link is followed, `''` for the folder itself. */
  readonly rel: string;
  readonly path: string;
  readonly exists: boolean;
}

const isGit = (rel: string): boolean => rel.split(sep).some((part) => part.toLowerCase() === '.git');

/** Checks the path as written and the place where its links lead. Both must be allowed. */
function check(rel: string | null, asked: string, kind: 'file' | 'folder' = 'file'): string {
  if (rel === null) throw new Refusal(`${asked} is outside the folder`);
  if (isGit(rel)) throw new Refusal(`${asked} is git data: use the git tool to read history; it is never edited`);
  const rule = secretRule(rel, kind);
  if (rule) throw new Refusal(`${asked} is a secret file (${rule}): it is never read, searched or edited`);
  return rel;
}

/** Finds the real place of a path given by the model. The last parts may be missing when `mayBeNew` is set. */
export function locate(folder: Folder, asked: string, mayBeNew = false): Place {
  if (typeof asked !== 'string' || asked.length === 0 || asked.length > 4096 || asked.includes('\0')) {
    throw new Refusal('a path of 1 to 4096 characters is needed');
  }
  const written = resolve(folder.root, asked);
  check(inside(folder.root, written), asked, 'folder');
  const missing: string[] = [];
  let known = written;
  for (;;) {
    try {
      const real = realpathSync(known);
      const kind = missing.length === 0 && lstatSync(real).isDirectory() ? 'folder' : 'file';
      const rel = check(inside(folder.root, join(real, ...missing)), asked, kind);
      if (kind === 'file') check(inside(folder.root, written), asked);
      if (missing.length > 0 && !mayBeNew) throw new Refusal(`${asked} does not exist`);
      return { rel, path: join(folder.root, rel), exists: missing.length === 0 };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ELOOP') throw new Refusal(`${asked} is a link that leads to itself`);
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
      let entry;
      try { entry = lstatSync(known, { throwIfNoEntry: false }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error; }
      if (entry?.isSymbolicLink()) throw new Refusal(`${asked} is a link to a missing place`);
      missing.unshift(basename(known));
      known = dirname(known);
    }
  }
}

/** Path of a name in an open folder: a link put there after the check cannot move it elsewhere. */
export const at = (fd: number, name: string): string => `/proc/self/fd/${fd}/${name}`;

/** Opens a folder part by part from the root and follows no link. Gives the descriptor to `use`, then closes it. */
export function withDirectory<T>(folder: Folder, rel: string, create: boolean, use: (fd: number) => T): T {
  let fd = openSync(folder.root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    for (const part of rel.split(sep).filter((p) => p && p !== '.')) {
      if (create) {
        try { mkdirSync(at(fd, part)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      }
      const next = openSync(at(fd, part), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      closeSync(fd);
      fd = next;
    }
    return use(fd);
  } finally { closeSync(fd); }
}

const split = (rel: string): [string, string] => {
  const cut = rel.lastIndexOf(sep);
  return cut < 0 ? ['', rel] : [rel.slice(0, cut), rel.slice(cut + 1)];
};

export interface FileBytes { readonly bytes: Buffer; readonly mode: number }

/** Reads a regular file of the folder without following a link and without waiting on a pipe. */
export function readInside(folder: Folder, rel: string, max = MAX_FILE_BYTES): FileBytes {
  const [parent, name] = split(rel);
  return withDirectory(folder, parent, false, (dir) => readAt(dir, name, rel, max, folder.single));
}

export function readAt(dir: number, name: string, shown: string, max = MAX_FILE_BYTES, single = false): FileBytes {
  const fd = openSync(at(dir, name), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Refusal(`${shown} is not a regular file`);
    if (single && stat.nlink > 1) throw new Refusal(`${shown} is a hard link: its other name can be outside the folder`);
    if (stat.size > max) throw new SizeRefusal(`${shown} is larger than ${max / 1024 / 1024} MiB (${stat.size} bytes)`);
    const chunks: Buffer[] = [];
    let size = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(65_536, max - size + 1));
      const count = readSync(fd, chunk);
      if (!count) break;
      size += count;
      if (size > max) throw new SizeRefusal(`${shown} is larger than ${max / 1024 / 1024} MiB`);
      chunks.push(chunk.subarray(0, count));
    }
    return { bytes: Buffer.concat(chunks, size), mode: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}

export const createExclusive = (dir: number, name: string, mode: number): number =>
  openSync(at(dir, name), O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, mode);

export { split as splitPath };

/** Text of a file, or a refusal when it is binary or not UTF-8. A byte order mark is kept. */
export function decode(bytes: Buffer, shown: string): string {
  if (bytes.includes(0)) throw new Refusal(`${shown} is a binary file`);
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Refusal(`${shown} is not UTF-8 text`); }
}

/** A sentence for the model. System errors give their code only: their message can hold a private path. */
export function explain(error: unknown): string {
  if (error instanceof Refusal) return error.message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code ? `the system refused: ${code}` : `failed: ${error instanceof Error ? error.message : 'unknown cause'}`;
}
