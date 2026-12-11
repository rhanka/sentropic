// Bounded streaming hash of a retained local archive (section 4.3 step 3).
// The operator names a retained-archive root; only regular files under that
// root can be evidence, never a dotfile, a symlink or the ledger state itself
// (MAJOR 12).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SessionArchiveManifestError } from './errors.js';
import type { StoredLocalObservation } from './ledger.js';

export interface LocalHashOptions {
  /** Operator-configured root that retained archives must live under. */
  readonly root: string;
  /** Directories that can never hold evidence, e.g. the ledger state dir. */
  readonly forbid?: readonly string[];
}

/**
 * Re-observation result. `missing` records a declared archive that is no
 * longer there: the observation is cleared rather than reused, so a vanished
 * file can never keep stale evidence alive (MAJOR 11).
 */
export interface LocalObservationResult {
  readonly observation: StoredLocalObservation | null;
  readonly missing: boolean;
}

/** A directory component kept by identity for the post-read re-check. */
interface HeldComponent {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

const isInside = (root: string, candidate: string): boolean => {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

const refuse = (message: string): never => { throw new SessionArchiveManifestError(message); };

const declaredNameProblem = (path: string): string | null => {
  if (!isAbsolute(path)) return `local archive path must be absolute: ${path}`;
  if (basename(path).startsWith('.')) return `local archive path must not be a dotfile: ${path}`;
  if (path.split('/').includes('..')) return `local archive path must not contain "..": ${path}`;
  return null;
};

/**
 * Open every component between the resolved root and the declared parent with
 * O_NOFOLLOW: a symlinked ancestor can otherwise redirect the read outside the
 * root after the containment check (MAJOR 12 TOCTOU). The identities are kept
 * so the observation can prove no component was swapped mid-read.
 */
const openAncestors = async (root: string, declaredParent: string): Promise<HeldComponent[]> => {
  const held: HeldComponent[] = [];
  const relativeParent = relative(root, declaredParent);
  let current = root;
  for (const component of relativeParent === '' ? [] : relativeParent.split(sep)) {
    current = join(current, component);
    const handle = await open(current, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      // Linux reports ENOTDIR (not ELOOP) when O_NOFOLLOW meets a symlink
      // combined with O_DIRECTORY, so the component is inspected to name the
      // real reason.
      .catch(async () => {
        const info = await lstat(current).catch(() => null);
        if (info !== null && info.isSymbolicLink()) return refuse(`local archive path must not traverse a symlinked directory: ${current}`);
        if (info === null) return refuse(`local archive directory does not exist: ${current}`);
        return refuse(`local archive path component is not a directory: ${current}`);
      });
    try {
      const info = await handle.stat({ bigint: true });
      held.push({ path: current, dev: info.dev, ino: info.ino });
    } finally {
      await handle.close();
    }
  }
  return held;
};

const verifyAncestors = async (held: readonly HeldComponent[]): Promise<void> => {
  for (const component of held) {
    const info = await lstat(component.path, { bigint: true }).catch(() => refuse(`local archive directory changed while hashing: ${component.path}`));
    if (info.isSymbolicLink() || info.dev !== component.dev || info.ino !== component.ino) {
      refuse(`local archive directory changed while hashing: ${component.path}`);
    }
  }
};

interface ConfinedPath {
  readonly path: string;
  readonly ancestors: HeldComponent[];
  readonly exists: boolean;
}

const confine = async (path: string, options: LocalHashOptions): Promise<ConfinedPath> => {
  const nameProblem = declaredNameProblem(path);
  if (nameProblem !== null) refuse(nameProblem);
  const root = await realpath(options.root).catch(() => refuse(`retained archive root does not exist: ${options.root}`));
  const declaredParent = dirname(path);
  const parent = await realpath(declaredParent).catch(() => refuse(`local archive directory does not exist: ${declaredParent}`));
  if (!isInside(root, parent)) refuse(`local archive path is outside the retained archive root ${root}: ${path}`);
  for (const forbidden of options.forbid ?? []) {
    const resolved = await realpath(forbidden).catch(() => null);
    if (resolved !== null && (parent === resolved || isInside(resolved, parent))) {
      refuse(`local archive path is inside the session archive state directory: ${path}`);
    }
  }
  const ancestors = await openAncestors(root, declaredParent);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) =>
    (error.code === 'ENOENT' ? null : refuse(`local archive cannot be inspected: ${path}`)));
  if (info === null) return { path, ancestors, exists: false };
  // Refuse a symlink or non-regular final component before any ledger exists;
  // the hashing open additionally uses O_NOFOLLOW under races.
  if (info.isSymbolicLink()) refuse(`local archive must not be a symlink: ${path}`);
  if (!info.isFile()) refuse(`local archive is not a regular file: ${path}`);
  return { path, ancestors, exists: true };
};

/** Validate a retained-archive path without reading it (used before the
 * ledger is created, so a refused path never leaves state behind). A path
 * whose file is gone stays acceptable: it is recorded as missing evidence. */
export const assertConfinedLocalPath = async (path: string, options: LocalHashOptions): Promise<void> => {
  await confine(path, options);
};

/**
 * Observe a retained archive: hash it in bounded streaming, or report it
 * missing. Every pass re-reads the file; a stored observation is never reused.
 */
export const observeLocalFile = async (path: string, observedAt: string, options: LocalHashOptions): Promise<LocalObservationResult> => {
  const confined = await confine(path, options);
  if (!confined.exists) return { observation: null, missing: true };
  // O_NOFOLLOW: the final component is opened exactly as named, so a symlink
  // planted under the root cannot redirect the read to a secret file.
  const handle = await open(confined.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) refuse(`local archive is not a regular file: ${path}`);
    const hash = createHash('sha256');
    let bytes = 0n;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
      bytes += BigInt((chunk as Buffer).length);
    }
    const after = await handle.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || bytes !== after.size) {
      refuse(`local archive changed while hashing: ${path}`);
    }
    // The descriptor we hashed must still be the file this path names, and no
    // directory component may have been replaced meanwhile (MAJOR 12).
    const current = await lstat(path, { bigint: true }).catch(() => refuse(`local archive changed while hashing: ${path}`));
    if (current.isSymbolicLink() || !current.isFile() || current.dev !== after.dev || current.ino !== after.ino) {
      refuse(`local archive changed while hashing: ${path}`);
    }
    await verifyAncestors(confined.ancestors);
    return {
      observation: {
        path, sizeBytes: Number(after.size), sha256: hash.digest('hex'),
        dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
        mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt,
      },
      missing: false,
    };
  } finally {
    await handle.close();
  }
};
