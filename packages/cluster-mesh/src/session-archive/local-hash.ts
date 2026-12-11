// Bounded streaming hash of a retained local archive (section 4.3 step 3).
// The operator names a retained-archive root; only regular files under that
// root can be evidence, never a dotfile, a symlink or the ledger state itself
// (MAJOR 12).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { SessionArchiveLedgerError, SessionArchiveManifestError } from './errors.js';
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

/**
 * Unforgeable proof that an observation came from hashing here: only the
 * minting below produces one, the registry is module-private, and a copy is
 * never in it (R3-2, N6).
 */
export const OBSERVATION_PROVENANCE = Symbol('session-archive.observation-provenance');

export interface ObservationProvenance {
  readonly [OBSERVATION_PROVENANCE]: 'hashed' | 'absent';
  readonly path: string | null;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly observedAt: string | null;
  readonly missing: boolean;
}

/** An observation plus the proof of what produced it. */
export interface HashedObservation extends LocalObservationResult {
  readonly provenance: ObservationProvenance;
}

const MINTED = new WeakSet<object>();
const mintProvenance = (input: {
  readonly kind: 'hashed' | 'absent'; readonly path: string | null; readonly sha256: string | null;
  readonly sizeBytes: number | null; readonly observedAt: string | null; readonly missing: boolean;
}): ObservationProvenance => {
  const token: ObservationProvenance = Object.freeze({
    [OBSERVATION_PROVENANCE]: input.kind,
    path: input.path, sha256: input.sha256, sizeBytes: input.sizeBytes,
    observedAt: input.observedAt, missing: input.missing,
  });
  MINTED.add(token);
  return token;
};

/** Provenance for an entry that declares no retained archive: nothing was hashed. */
export const absentLocalEvidence = (): ObservationProvenance =>
  mintProvenance({ kind: 'absent', path: null, sha256: null, sizeBytes: null, observedAt: null, missing: false });

/**
 * Refuse an observation the hashing did not produce, and refuse one that is
 * not the exact observation this registration read. Derived-field consistency
 * alone never established that (R3-2).
 */
export const assertObservationProvenance = (
  token: ObservationProvenance | undefined,
  declared: StoredLocalObservation | null,
): LocalObservationResult => {
  if (token === undefined || token === null || !MINTED.has(token)) {
    throw new SessionArchiveLedgerError('an archive write must record an observation this build hashed, never one a caller declared');
  }
  const notThisObservation = (): never => {
    throw new SessionArchiveManifestError('the recorded observation is not the one this registration hashed');
  };
  if (token.sha256 === null) {
    if (declared !== null) notThisObservation();
    return { observation: null, missing: token.missing };
  }
  if (declared === null || declared.path !== token.path || declared.sha256 !== token.sha256
    || declared.sizeBytes !== token.sizeBytes || declared.observedAt !== token.observedAt) {
    notThisObservation();
  }
  return { observation: declared, missing: false };
};

/** A directory component kept open, and by identity, for the whole read. */
interface HeldComponent {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly handle: FileHandle;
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

const closeAncestors = async (held: readonly HeldComponent[]): Promise<void> => {
  for (const component of held) await component.handle.close().catch(() => undefined);
};

/**
 * Open every component between the resolved root and the declared parent with
 * O_NOFOLLOW and keep the descriptor open until the read is over: a symlinked
 * ancestor can otherwise redirect the read outside the root after the
 * containment check, and a component swapped while hashing must still be
 * visible to the post-read verification (MAJOR 12). Node exposes no `openat`,
 * so the final component is opened by pathname; the residual is a transient
 * ancestor swap, reverted before the post-read verification, which needs write
 * access to the retained root's own parent and is accepted for Lot 1.
 */
const openAncestors = async (root: string, declaredParent: string): Promise<HeldComponent[]> => {
  const held: HeldComponent[] = [];
  const relativeParent = relative(root, declaredParent);
  let current = root;
  try {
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
        held.push({ path: current, dev: info.dev, ino: info.ino, handle });
      } catch (error) {
        await handle.close().catch(() => undefined);
        throw error;
      }
    }
    return held;
  } catch (error) {
    await closeAncestors(held);
    throw error;
  }
};

/**
 * Re-check every ancestor after the read: the held descriptor proves the pinned
 * inode is unchanged, and the pathname lookup proves the path still resolves to
 * it. Either divergence refuses the observation (MAJOR 12).
 */
const verifyAncestors = async (held: readonly HeldComponent[]): Promise<void> => {
  for (const component of held) {
    const changed = (): never => refuse(`local archive directory changed while hashing: ${component.path}`);
    const pinned = await component.handle.stat({ bigint: true }).catch(changed);
    const current = await lstat(component.path, { bigint: true }).catch(changed);
    if (current.isSymbolicLink() || pinned.dev !== component.dev || pinned.ino !== component.ino
      || current.dev !== component.dev || current.ino !== component.ino) {
      changed();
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
  // Containment and the state-directory refusal are checked lexically first, so
  // a parent that has disappeared can never become a way around the root.
  if (!isInside(root, declaredParent)) refuse(`local archive path is outside the retained archive root ${root}: ${path}`);
  for (const forbidden of options.forbid ?? []) {
    const resolved = await realpath(forbidden).catch(() => null);
    if (resolved !== null && (declaredParent === resolved || isInside(resolved, declaredParent))) {
      refuse(`local archive path is inside the session archive state directory: ${path}`);
    }
  }
  const parent = await realpath(declaredParent).catch((error: NodeJS.ErrnoException) => {
    // A retained directory that no longer exists is missing evidence, not a
    // reason to abort and keep a stale observation alive (MAJOR 11).
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    return refuse(`local archive directory cannot be inspected: ${declaredParent}`);
  });
  if (parent === null) return { path, ancestors: [], exists: false };
  if (!isInside(root, parent)) refuse(`local archive path is outside the retained archive root ${root}: ${path}`);
  const ancestors = await openAncestors(root, declaredParent);
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) =>
    (error.code === 'ENOENT' || error.code === 'ENOTDIR' ? null : refuse(`local archive cannot be inspected: ${path}`)));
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
  const confined = await confine(path, options);
  await closeAncestors(confined.ancestors);
};

/**
 * Observe a retained archive: hash it in bounded streaming, or report it
 * missing. Every pass re-reads the file; a stored observation is never reused.
 */
export const observeLocalFile = async (path: string, observedAt: string, options: LocalHashOptions): Promise<HashedObservation> => {
  const confined = await confine(path, options);
  if (!confined.exists) {
    await closeAncestors(confined.ancestors);
    return { observation: null, missing: true, provenance: mintProvenance({ kind: 'hashed', path, sha256: null, sizeBytes: null, observedAt, missing: true }) };
  }
  try {
    // O_NOFOLLOW: the final component is opened exactly as named, so a symlink
    // planted under the root cannot redirect the read to a secret file. A file
    // that vanished between inspection and opening is missing evidence, not an
    // abort that would keep the previous observation alive (MAJOR 11).
    const handle = await open(confined.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        return refuse(`local archive cannot be opened: ${path}`);
      });
    if (handle === null) return { observation: null, missing: true, provenance: mintProvenance({ kind: 'hashed', path, sha256: null, sizeBytes: null, observedAt, missing: true }) };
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
      const sha256 = hash.digest('hex');
      return {
        observation: {
          path, sizeBytes: Number(after.size), sha256,
          dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
          mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt,
        },
        missing: false,
        provenance: mintProvenance({ kind: 'hashed', path, sha256, sizeBytes: Number(after.size), observedAt, missing: false }),
      };
    } finally {
      await handle.close();
    }
  } finally {
    await closeAncestors(confined.ancestors);
  }
};
