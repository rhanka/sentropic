// Bounded streaming hash of a retained local archive (section 4.3 step 3).
// The operator names a retained-archive root; only regular files under that
// root can be evidence, never a dotfile, a symlink or the ledger state itself.
// Every name is resolved relative to a pinned directory descriptor, so a
// substituted pathname cannot redirect the read (MAJOR 12). Descriptor-relative
// resolution goes through /proc/self/fd, so this module requires Linux with
// procfs mounted and refuses where it is unavailable (R5-2).
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { SessionArchiveLedgerError, SessionArchiveManifestError } from './errors.js';
import type { StoredLocalObservation } from './ledger.js';

export interface LocalHashOptions {
  /** Operator-configured root that retained archives must live under. */
  readonly root: string;
  /** Directories that can never hold evidence, e.g. the ledger state dir. */
  readonly forbid?: readonly string[];
  /**
   * Fault-injection seam: called once per directory right after its descriptor
   * is pinned and before anything is resolved through it, so a test can swap
   * the pathname deterministically. Never set outside tests (MAJOR 12).
   */
  readonly afterPin?: (path: string) => void;
  /**
   * Fault-injection seam: called after each hashed chunk, so a test can
   * unlink the name mid-stream deterministically. Never set outside tests
   * (MAJOR 11).
   */
  readonly afterChunk?: (path: string) => void;
  /**
   * Directory holding one entry per open descriptor. Descriptor-relative
   * traversal refuses when it is unavailable, instead of reporting missing
   * evidence for files that exist (R5-2). Linux procfs only.
   */
  readonly fdDir?: string;
  /**
   * The preparation this observation belongs to. Only preparation passes its
   * own identity here: a token minted for another preparation, or for no
   * preparation, cannot be issued or persisted by this one (R3-2, N6).
   */
  readonly preparation?: object;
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
  readonly dev: string | null;
  readonly ino: string | null;
  readonly mode: number | null;
  readonly mtimeNs: string | null;
  readonly ctimeNs: string | null;
  readonly observedAt: string | null;
  readonly missing: boolean;
}

/** The confinement an observation was hashed under: resolved root and forbiddens. */
export interface ObservationConfinement {
  readonly root: string;
  readonly forbid: readonly string[];
}

interface TokenContext extends ObservationConfinement {
  readonly preparation: object | null;
}

const TOKEN_CONTEXT = new WeakMap<object, TokenContext>();

/** The confinement a minted token was hashed under, or null when not minted here. */
export const observationConfinement = (token: ObservationProvenance): ObservationConfinement | null => {
  const context = TOKEN_CONTEXT.get(token);
  return context === undefined ? null : { root: context.root, forbid: context.forbid };
};

/** The preparation a minted token belongs to, or null when it has none. */
export const observationPreparation = (token: ObservationProvenance): object | null =>
  TOKEN_CONTEXT.get(token)?.preparation ?? null;

/** Canonical confinement of a root and forbidden directories, as hashing binds it. */
export const confinementContext = async (
  root: string | undefined,
  forbid: readonly string[],
): Promise<ObservationConfinement> => ({
  root: root === undefined ? '' : await realpath(root).catch(() => resolve(root)),
  forbid: await Promise.all(forbid.map(async (dir) => realpath(dir).catch(() => resolve(dir)))),
});

/** An observation plus the proof of what produced it. */
export interface HashedObservation extends LocalObservationResult {
  readonly provenance: ObservationProvenance;
}

const MINTED = new WeakSet<object>();
const mintProvenance = (input: {
  readonly kind: 'hashed' | 'absent'; readonly path: string | null; readonly sha256: string | null;
  readonly sizeBytes: number | null; readonly dev: string | null; readonly ino: string | null;
  readonly mode: number | null; readonly mtimeNs: string | null; readonly ctimeNs: string | null;
  readonly observedAt: string | null; readonly missing: boolean;
}, context: TokenContext): ObservationProvenance => {
  const token: ObservationProvenance = Object.freeze({
    [OBSERVATION_PROVENANCE]: input.kind,
    path: input.path, sha256: input.sha256, sizeBytes: input.sizeBytes,
    dev: input.dev, ino: input.ino, mode: input.mode, mtimeNs: input.mtimeNs, ctimeNs: input.ctimeNs,
    observedAt: input.observedAt, missing: input.missing,
  });
  MINTED.add(token);
  TOKEN_CONTEXT.set(token, Object.freeze({ root: context.root, forbid: Object.freeze([...context.forbid]), preparation: context.preparation }));
  return token;
};

const ABSENT_CONTEXT: TokenContext = { root: '', forbid: [], preparation: null };

/** Provenance for an entry that declares no retained archive: nothing was hashed. */
export const absentLocalEvidence = (): ObservationProvenance =>
  mintProvenance({
    kind: 'absent', path: null, sha256: null, sizeBytes: null,
    dev: null, ino: null, mode: null, mtimeNs: null, ctimeNs: null, observedAt: null, missing: false,
  }, ABSENT_CONTEXT);

/**
 * A capability is recognised by the private minting registry, never by a
 * symbol a caller can copy: recognising the marker let any object bypass the
 * defensive copy (R5-1).
 */
export const isObservationProvenance = (value: unknown): boolean =>
  typeof value === 'object' && value !== null && MINTED.has(value);

/** A path that genuinely disappeared: missing evidence, never a stale one. */
const missingObservation = (path: string, observedAt: string, context: TokenContext): HashedObservation => ({
  observation: null,
  missing: true,
  provenance: mintProvenance({
    kind: 'hashed', path, sha256: null, sizeBytes: null,
    dev: null, ino: null, mode: null, mtimeNs: null, ctimeNs: null, observedAt, missing: true,
  }, context),
});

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
  // The complete observation is bound: altering any recorded field, the
  // filesystem identity and timestamps included, is not this observation.
  if (declared === null || declared.path !== token.path || declared.sha256 !== token.sha256
    || declared.sizeBytes !== token.sizeBytes || declared.dev !== token.dev || declared.ino !== token.ino
    || declared.mode !== token.mode || declared.mtimeNs !== token.mtimeNs || declared.ctimeNs !== token.ctimeNs
    || declared.observedAt !== token.observedAt) {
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

const closeHandles = async (handles: readonly FileHandle[]): Promise<void> => {
  for (const handle of handles) await handle.close().catch(() => undefined);
};

/** Give back every descriptor a confinement owns, leaf included. */
const closeConfined = async (confined: ConfinedPath): Promise<void> => {
  if (confined.leaf !== null) await confined.leaf.close().catch(() => undefined);
  await closeHandles(confined.ancestors.map((component) => component.handle));
};

/**
 * Name a child of a pinned directory. Node exposes no `openat`, and resolving
 * through `/proc/self/fd/<n>` is the Linux equivalent: the kernel resolves the
 * name inside the directory the descriptor holds, never through the pathname
 * that once led to it, so a swapped ancestor cannot redirect the read (MAJOR
 * 12).
 */
const pinnedChild = (parent: FileHandle, name: string, fdDir: string): string => `${fdDir}/${parent.fd}/${name}`;

/** Pin one directory and record the inode the descriptor keeps open. */
const pin = async (handle: FileHandle, path: string): Promise<HeldComponent> => {
  const info = await handle.stat({ bigint: true });
  return { path, dev: info.dev, ino: info.ino, handle };
};

/**
 * Re-check every ancestor after the read: the held descriptor proves the pinned
 * inode is unchanged, and the pathname lookup proves the path still resolves to
 * it. A substituted component refuses the observation; one that genuinely
 * vanished reports missing evidence instead (MAJOR 11, MAJOR 12).
 */
const verifyAncestors = async (held: readonly HeldComponent[]): Promise<boolean> => {
  for (const component of held) {
    const changed = (): never => refuse(`local archive directory changed while hashing: ${component.path}`);
    const pinned = await component.handle.stat({ bigint: true }).catch(changed);
    const current = await lstat(component.path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      return changed();
    });
    if (current === null) return false;
    if (current.isSymbolicLink() || pinned.dev !== component.dev || pinned.ino !== component.ino
      || current.dev !== component.dev || current.ino !== component.ino) {
      changed();
    }
  }
  return true;
};

interface ConfinedPath {
  /** The pinned chain, root first and the declared parent last. */
  readonly ancestors: HeldComponent[];
  /** The opened final component, or null when the file is not there. */
  readonly leaf: FileHandle | null;
  /** The resolved retained root this confinement was acquired under. */
  readonly root: string;
  /** The resolved forbidden directories this confinement was acquired under. */
  readonly forbid: readonly string[];
}

/**
 * Acquire the retained root through descriptor-relative traversal from the
 * filesystem root, which is the only anchor a caller cannot substitute. Opening
 * the resolved root by pathname with `O_NOFOLLOW` protects its final component
 * only: an intermediate ancestor could be replaced by a symlink between
 * resolution and opening, and the substituted directory would be accepted
 * because the original identity was never captured (MAJOR 12).
 */
const openRootChain = async (
  root: string,
  options: LocalHashOptions,
  fdDir: string,
  owned: FileHandle[],
  ancestors: HeldComponent[],
): Promise<FileHandle> => {
  const anchor = await open(sep, constants.O_RDONLY | constants.O_DIRECTORY)
    .catch(() => refuse('retained archive root cannot be anchored at the filesystem root'));
  owned.push(anchor);
  ancestors.push(await pin(anchor, sep));
  let parent = anchor;
  let current: string = sep;
  for (const component of root.split(sep).filter((name) => name !== '')) {
    current = join(current, component);
    const handle = await open(pinnedChild(parent, component, fdDir), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return refuse(`retained archive root does not exist: ${options.root}`);
        // `realpath` resolved the root already, so a symlink met here was
        // substituted after resolution: it is never followed.
        return refuse(`retained archive root must not traverse a symlinked directory: ${current}`);
      });
    owned.push(handle);
    ancestors.push(await pin(handle, current));
    options.afterPin?.(current);
    parent = handle;
  }
  return parent;
};

/**
 * Pin the whole directory chain between the resolved root and the declared
 * parent, then open the final component relative to the last descriptor. Every
 * name is resolved against the descriptor that holds it, so a pathname swapped
 * during the walk cannot redirect the read outside the retained root (MAJOR
 * 12). Descriptors move to the caller only on success: a refusal closes
 * everything it opened (R4-3).
 */
const confine = async (path: string, options: LocalHashOptions): Promise<ConfinedPath> => {
  const nameProblem = declaredNameProblem(path);
  if (nameProblem !== null) refuse(nameProblem);
  const fdDir = options.fdDir ?? '/proc/self/fd';
  // Descriptor-relative traversal is the confinement mechanism itself: when
  // procfs is unavailable its lookups fail as ENOENT and existing archives
  // would read as missing evidence. Fail closed on the environment instead
  // (R5-2).
  const fdInfo = await lstat(fdDir).catch(() => null);
  if (fdInfo === null || !fdInfo.isDirectory()) {
    refuse(`descriptor-relative traversal requires procfs at ${fdDir}: unsupported filesystem environment`);
  }
  const root = await realpath(options.root).catch(() => refuse(`retained archive root does not exist: ${options.root}`));
  const declaredParent = dirname(path);
  // Containment and the state-directory refusal are checked lexically first, so
  // a parent that has disappeared can never become a way around the root.
  if (!isInside(root, declaredParent)) refuse(`local archive path is outside the retained archive root ${root}: ${path}`);
  const resolvedForbid: string[] = [];
  for (const forbidden of options.forbid ?? []) {
    const resolved = await realpath(forbidden).catch(() => resolve(forbidden));
    resolvedForbid.push(resolved);
    if (declaredParent === resolved || isInside(resolved, declaredParent)) {
      refuse(`local archive path is inside the session archive state directory: ${path}`);
    }
  }
  const ancestors: HeldComponent[] = [];
  const owned: FileHandle[] = [];
  let transferred = false;
  try {
    const rootHandle = await openRootChain(root, options, fdDir, owned, ancestors);
    let parent = rootHandle;
    let current = root;
    let vanished = false;
    const relativeParent = relative(root, declaredParent);
    for (const component of relativeParent === '' ? [] : relativeParent.split(sep)) {
      current = join(current, component);
      const name = pinnedChild(parent, component, fdDir);
      const handle = await open(name, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        // Linux reports ENOTDIR, not ELOOP, when O_NOFOLLOW meets a symlink
        // combined with O_DIRECTORY, so the pinned name is inspected to name
        // the real reason. Only ENOENT/ENOTDIR mean the component vanished:
        // every other failure (permission, I/O, name too long) is an
        // inspection refusal, never missing evidence (MAJOR 11).
        .catch(async () => {
          const info = await lstat(name).catch((inspect: NodeJS.ErrnoException) => {
            if (inspect.code === 'ENOENT' || inspect.code === 'ENOTDIR') return null;
            return refuse(`local archive directory cannot be inspected: ${current}`);
          });
          if (info === null) return null;
          if (info.isSymbolicLink()) return refuse(`local archive path must not traverse a symlinked directory: ${current}`);
          if (!info.isDirectory()) return refuse(`local archive path component is not a directory: ${current}`);
          return refuse(`local archive directory cannot be inspected: ${current}`);
        });
      // A component that genuinely disappeared is missing evidence, not a
      // refusal that would keep the previous observation alive (MAJOR 11).
      if (handle === null) { vanished = true; break; }
      owned.push(handle);
      ancestors.push(await pin(handle, current));
      options.afterPin?.(current);
      parent = handle;
    }
    if (vanished) {
      transferred = true;
      return { ancestors, leaf: null, root, forbid: resolvedForbid };
    }
    const leaf = await open(pinnedChild(parent, basename(path), fdDir), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ELOOP') return refuse(`local archive must not be a symlink: ${path}`);
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        return refuse(`local archive cannot be opened: ${path}`);
      });
    if (leaf === null) {
      transferred = true;
      return { ancestors, leaf: null, root, forbid: resolvedForbid };
    }
    owned.push(leaf);
    const info = await leaf.stat({ bigint: true });
    if (!info.isFile()) refuse(`local archive is not a regular file: ${path}`);
    transferred = true;
    return { ancestors, leaf, root, forbid: resolvedForbid };
  } finally {
    if (!transferred) await closeHandles(owned);
  }
};

/** Validate a retained-archive path without reading it (used before the
 * ledger is created, so a refused path never leaves state behind). A path
 * whose file is gone stays acceptable: it is recorded as missing evidence. */
export const assertConfinedLocalPath = async (path: string, options: LocalHashOptions): Promise<void> => {
  await closeConfined(await confine(path, options));
};

/**
 * Observe a retained archive: hash it in bounded streaming, or report it
 * missing. Every pass re-reads the file; a stored observation is never reused.
 */
export const observeLocalFile = async (path: string, observedAt: string, options: LocalHashOptions): Promise<HashedObservation> => {
  const confined = await confine(path, options);
  const context: TokenContext = {
    root: confined.root,
    forbid: confined.forbid,
    preparation: options.preparation ?? null,
  };
  try {
    const handle = confined.leaf;
    if (handle === null) return missingObservation(path, observedAt, context);
    const before = await handle.stat({ bigint: true });
    const hash = createHash('sha256');
    let bytes = 0n;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
      bytes += BigInt((chunk as Buffer).length);
      options.afterChunk?.(path);
    }
    const after = await handle.stat({ bigint: true });
    // The descriptor we hashed must still be the file this name resolves to,
    // and no directory component may have been replaced meanwhile. The name is
    // resolved inside the pinned parent, never through the original pathname,
    // so the check itself cannot be redirected (MAJOR 12). Disappearance is
    // established before the metadata comparison: unlinking during the read
    // changes the inode ctime, and a metadata-first refusal would keep the
    // previous evidence alive instead of recording the vanished file (MAJOR 11).
    const parent = confined.ancestors[confined.ancestors.length - 1]!.handle;
    const stillNamed = await lstat(pinnedChild(parent, basename(path), options.fdDir ?? '/proc/self/fd'), { bigint: true })
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        return refuse(`local archive changed while hashing: ${path}`);
      });
    if (stillNamed === null) return missingObservation(path, observedAt, context);
    if (stillNamed.isSymbolicLink() || !stillNamed.isFile() || stillNamed.dev !== after.dev || stillNamed.ino !== after.ino) {
      refuse(`local archive changed while hashing: ${path}`);
    }
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || bytes !== after.size) {
      refuse(`local archive changed while hashing: ${path}`);
    }
    if (!(await verifyAncestors(confined.ancestors))) return missingObservation(path, observedAt, context);
    const sha256 = hash.digest('hex');
    return {
      observation: {
        path, sizeBytes: Number(after.size), sha256,
        dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
        mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt,
      },
      missing: false,
      provenance: mintProvenance({
        kind: 'hashed', path, sha256, sizeBytes: Number(after.size),
        dev: String(after.dev), ino: String(after.ino), mode: Number(after.mode & 0o7777n),
        mtimeNs: String(after.mtimeNs), ctimeNs: String(after.ctimeNs), observedAt, missing: false,
      }, context),
    };
  } finally {
    await closeConfined(confined);
  }
};
