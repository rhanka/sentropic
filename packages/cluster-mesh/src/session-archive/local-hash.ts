// Bounded streaming hash of a retained local archive (section 4.3 step 3).
// The operator names a retained-archive root; only regular files under that
// root can be evidence, never a dotfile, a symlink or the ledger state itself
// (MAJOR 12).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, sep } from 'node:path';
import { SessionArchiveManifestError } from './errors.js';
import type { StoredLocalObservation } from './ledger.js';

export interface LocalHashOptions {
  /** Operator-configured root that retained archives must live under. */
  readonly root: string;
  /** Directories that can never hold evidence, e.g. the ledger state dir. */
  readonly forbid?: readonly string[];
}

const isInside = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const refuse = (message: string): never => { throw new SessionArchiveManifestError(message); };

const confinedPath = async (path: string, options: LocalHashOptions): Promise<string> => {  if (!isAbsolute(path)) refuse(`local archive path must be absolute: ${path}`);
  if (basename(path).startsWith('.')) refuse(`local archive path must not be a dotfile: ${path}`);
  if (path.split('/').includes('..')) refuse(`local archive path must not contain "..": ${path}`);
  const root = await realpath(options.root).catch(() => refuse(`retained archive root does not exist: ${options.root}`));
  const parent = await realpath(dirname(path)).catch(() => refuse(`local archive directory does not exist: ${dirname(path)}`));
  if (!isInside(root, parent)) refuse(`local archive path is outside the retained archive root ${root}: ${path}`);
  // Refuse a symlink or non-regular final component before any ledger is
  // created; the hashing open additionally uses O_NOFOLLOW under races.
  const info = await lstat(path).catch(() => refuse(`local archive does not exist: ${path}`));
  if (info.isSymbolicLink()) refuse(`local archive must not be a symlink: ${path}`);
  if (!info.isFile()) refuse(`local archive is not a regular file: ${path}`);
  for (const forbidden of options.forbid ?? []) {
    const resolved = await realpath(forbidden).catch(() => null);
    if (resolved !== null && (parent === resolved || isInside(resolved, parent))) {
      refuse(`local archive path is inside the session archive state directory: ${path}`);
    }
  }
  return path;
};

/** Validate a retained-archive path without reading it (used before the
 * ledger is created, so a refused path never leaves state behind). */
export const assertConfinedLocalPath = async (path: string, options: LocalHashOptions): Promise<void> => {
  await confinedPath(path, options);
};

export const hashLocalFile = async (path: string, observedAt: string, options: LocalHashOptions): Promise<StoredLocalObservation> => {
  const target = await confinedPath(path, options);
  // O_NOFOLLOW: the final component is opened exactly as named, so a symlink
  // planted under the root cannot redirect the read to a secret file.
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error(`local archive is not a regular file: ${path}`);
    const hash = createHash('sha256');
    let bytes = 0n;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
      bytes += BigInt((chunk as Buffer).length);
    }
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || bytes !== after.size) {
      throw new Error(`local archive changed while hashing: ${path}`);
    }
    return {
      path, sizeBytes: Number(after.size), sha256: hash.digest('hex'),
      dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
      mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt,
    };
  } finally {
    await handle.close();
  }
};
