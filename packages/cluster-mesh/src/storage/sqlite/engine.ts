// SQLite open guard and G3 ownership engine (lot 1). node:sqlite only.
// The engine check runs before WAL; effective parameters are read back,
// never assumed from the requested setting.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, resolve } from 'node:path';
import { openIsolatedConnection, type SqliteConnection } from './connection.js';
import { ensureCanonicalOwnedTable } from './schema.js';
import { CanonicalInstanceRegistry, CanonicalOwnershipError, type CanonicalInstanceHandle } from '../instance-ownership.js';

export const SQLITE_MIN_ENGINE = '3.51.3';
/** The Node releases whose bundled SQLite is `SQLITE_MIN_ENGINE` or later, read from
 * Node's own release data (`deps/sqlite/sqlite3.h`): v24.14.1 bundles 3.51.2 and
 * v24.15.0 the floor, v25.8.0 bundles 3.51.2 and v25.9.0 the floor. */
export const SQLITE_MIN_NODE_RELEASES = ['24.15.0', '25.9.0'] as const;
/** The open refusal of a weaker engine. It names the Node releases that carry the floor. */
export const engineRefusalMessage = (engineVersion: string): string =>
  `refused engine ${engineVersion}: minimum is ${SQLITE_MIN_ENGINE} (Node.js ${SQLITE_MIN_NODE_RELEASES.join(' or ')})`;
export const SQLITE_SCHEMA_VERSION = '1';
export const SQLITE_QUALIFIED_BACKPORT_VERSIONS = Object.freeze(['3.44.6', '3.50.7'] as const);
export type SqliteQualifiedBackportVersion = (typeof SQLITE_QUALIFIED_BACKPORT_VERSIONS)[number];

export interface SqliteNodeLineAdvertisement {
  readonly major: number;
  readonly status: 'advertised' | 'not-advertised';
  readonly note: string;
}

/** Node major lines and their SQLite Q7-A advertisement status (plan/09 L3b-S, LIVE §9). */
export const ADVERTISED_SQLITE_NODE_LINES: readonly SqliteNodeLineAdvertisement[] = Object.freeze([
  Object.freeze({
    major: 24,
    status: 'advertised',
    note: 'Node 24 reference line embeds SQLite >= 3.51.3 (Q7 A)',
  }),
  Object.freeze({
    major: 22,
    status: 'not-advertised',
    note: 'Node 22.22.1 embeds SQLite 3.46.1 which fails the D-9 A predicate; not advertised for local SQLite',
  }),
]);

export interface SqliteEnginePredicateResult {
  readonly qualified: boolean;
  readonly engineVersion: string;
  readonly minEngineVersion: string;
  readonly match: 'floor' | 'qualified-backport' | 'refused';
  readonly reason?: string;
}

export interface SqliteNodeLineProbe {
  readonly driver: 'node:sqlite';
  readonly nodeVersion: string;
  readonly nodeMajor: number;
  readonly engineVersion: string;
  readonly advertised: boolean;
  readonly predicate: SqliteEnginePredicateResult;
}

export interface SqliteWriterExclusivityProbe {
  readonly realPath: string;
  readonly exists: boolean;
  readonly inode: number | null;
  readonly heldByActiveWriter: boolean;
  readonly ownerPid: number | null;
  readonly lockLiveness: 'procfs';
}

const parseEngineOrNull = (version: string): [number, number, number] | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const parseEngine = (version: string): [number, number, number] => {
  const parsed = parseEngineOrNull(version);
  if (!parsed) throw new CanonicalOwnershipError('open-refused', `unreadable SQLite engine version: ${version}`);
  return parsed;
};

const engineAtLeast = (version: string, floor: string): boolean => {
  const [a, b, c] = parseEngine(version);
  const [x, y, z] = parseEngine(floor);
  return a !== x ? a > x : b !== y ? b > y : c >= z;
};

export interface SqliteBackportQualification {
  readonly version: string;
  readonly imageDigest: string;
  readonly note: string;
}

/** Evaluates the D-9 A SQLite engine predicate (LIVE §9; SPEC_L3A §14.1):
 * SQLite >= 3.51.3 (or stricter minEngineVersion), or a specifically qualified
 * corrected 3.44.6 or 3.50.7 backport with imageDigest and note. */
export const evaluateSqliteEnginePredicate = (
  engineVersion: string,
  options?: {
    readonly minEngineVersion?: string;
    readonly qualifiedBackport?: SqliteBackportQualification;
  },
): SqliteEnginePredicateResult => {
  const effectiveFloor =
    options?.minEngineVersion !== undefined &&
    parseEngineOrNull(options.minEngineVersion) !== null &&
    engineAtLeast(options.minEngineVersion, SQLITE_MIN_ENGINE)
      ? options.minEngineVersion
      : SQLITE_MIN_ENGINE;

  if (parseEngineOrNull(engineVersion) === null) {
    return Object.freeze({
      qualified: false,
      engineVersion,
      minEngineVersion: effectiveFloor,
      match: 'refused',
      reason: `unreadable SQLite engine version: ${engineVersion}`,
    });
  }
  if (engineAtLeast(engineVersion, effectiveFloor)) {
    return Object.freeze({
      qualified: true,
      engineVersion,
      minEngineVersion: effectiveFloor,
      match: 'floor',
    });
  }
  const backport = options?.qualifiedBackport;
  const isListedBackport = (SQLITE_QUALIFIED_BACKPORT_VERSIONS as readonly string[]).includes(engineVersion);
  if (
    isListedBackport &&
    backport !== undefined &&
    backport.version === engineVersion &&
    backport.imageDigest.length > 0 &&
    backport.note.length > 0
  ) {
    return Object.freeze({
      qualified: true,
      engineVersion,
      minEngineVersion: effectiveFloor,
      match: 'qualified-backport',
    });
  }
  const refusal = effectiveFloor === SQLITE_MIN_ENGINE
    ? engineRefusalMessage(engineVersion)
    : `refused engine ${engineVersion}: minimum is ${effectiveFloor}`;
  return Object.freeze({
    qualified: false,
    engineVersion,
    minEngineVersion: effectiveFloor,
    match: 'refused',
    reason: `${refusal} (or qualified 3.44.6/3.50.7 backport)`,
  });
};

/** Probes the live node:sqlite runtime version in an isolated connection and
 * evaluates it against the D-9 A predicate and ADVERTISED_SQLITE_NODE_LINES. */
export const probeCurrentNodeSqliteLine = (options?: {
  readonly minEngineVersion?: string;
  readonly qualifiedBackport?: SqliteBackportQualification;
}): SqliteNodeLineProbe => {
  const db = openIsolatedConnection(':memory:');
  let engineVersion = '';
  try {
    engineVersion = String((db.prepare('SELECT sqlite_version() AS version').get() as { version: unknown }).version);
  } finally {
    db.close();
  }
  const nodeVersion = process.version;
  const majorMatch = /^v(\d+)\./.exec(nodeVersion);
  const nodeMajor = majorMatch ? Number(majorMatch[1]) : 0;
  const advertised = ADVERTISED_SQLITE_NODE_LINES.some(
    (line) => line.major === nodeMajor && line.status === 'advertised',
  );
  const predicate = evaluateSqliteEnginePredicate(engineVersion, options);
  return Object.freeze({
    driver: 'node:sqlite',
    nodeVersion,
    nodeMajor,
    engineVersion,
    advertised,
    predicate,
  });
};

export interface SqliteOpenOptions {
  readonly path: string;
  readonly storeKey?: string;
  readonly instanceId?: string;
  readonly registry?: CanonicalInstanceRegistry;
  readonly qualifiedBackport?: SqliteBackportQualification;
  /** Optional stricter SQLite engine version floor; never weakens SQLITE_MIN_ENGINE. */
  readonly minEngineVersion?: string;
  /** Owning module: persisted at creation and validated on every reopen so
   * an existing file is never reinterpreted under another module. */
  readonly moduleId?: string;
}

export interface SqliteOpenReceipt {
  readonly ownerPid: number;
  readonly isolation: 'process';
  readonly nodeVersion: string;
  readonly engineVersion: string;
  readonly realPath: string;
  readonly journalMode: string;
  readonly synchronous: string;
  readonly lockingMode: string;
  readonly tempStore: string;
  readonly secureDelete: string;
  readonly instanceId: string;
  readonly storageEpoch: string;
  readonly schemaVersion: string;
  readonly openedAt: string;
  /** The qualified Linux tuple verifies the isolated owner's kernel lock. */
  readonly lockLiveness: 'procfs';
}

export interface SqliteEngine {
  readonly db: SqliteConnection;
  readonly handle: CanonicalInstanceHandle;
  readonly receipt: SqliteOpenReceipt;
  assertOwnership(): void;
  close(): void;
}

// Process-wide open registry, keyed by canonical path. POSIX locks do not
// exclude two opens from the same process, so SQLite alone cannot refuse a
// second live holder here; cross-process exclusion stays with EXCLUSIVE.
// Entries from another pid are fork copies and are superseded.
const OPEN_ENGINES = new Map<string, number>();

const canonicalPathOf = (path: string): string => {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    try {
      return `${realpathSync(dirname(resolved))}/${basename(resolved)}`;
    } catch {
      throw new CanonicalOwnershipError('open-refused', `SQLite parent directory is not usable: ${path}`);
    }
  }
};

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

interface StoreFileIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly nlink: number;
}

const storeFileIdentityOf = (path: string): StoreFileIdentity => {
  try {
    const identity = statSync(path);
    return { dev: identity.dev, ino: identity.ino, nlink: identity.nlink };
  } catch {
    throw new CanonicalOwnershipError('terminal-loss', `SQLite store file is not usable: ${path}`);
  }
};

// Kernel lock liveness without touching the database file: reading
// /proc/locks opens procfs only, never the store, so the probe cannot
// disturb the POSIX locks it verifies. SQLite keeps a WRITE lock on the
// store inode while EXCLUSIVE is held; a foreign close of another fd on
// the same inode drops every POSIX lock of this process, and the
// connection would otherwise keep serving cached state.
const lockLineFor = (line: string, pid: number, ino: number): boolean => {
  const fields = line.trim().split(/\s+/);
  if (fields.length < 7 || fields[4] !== String(pid)) return false;
  const target = (fields[5] ?? '').split(':');
  if (target.length !== 3 || target[2] !== String(ino)) return false;
  return fields[3] === 'WRITE' || fields[3] === 'RW';
};

const holdsPosixWriteLock = (locks: string, pid: number, ino: number): boolean =>
  locks.split('\n').some((line) => lockLineFor(line, pid, ino));

const findPosixWriteLockOwner = (locks: string, ino: number): number | null => {
  for (const line of locks.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 7) continue;
    const target = (fields[5] ?? '').split(':');
    if (target.length !== 3 || target[2] !== String(ino)) continue;
    if (fields[3] === 'WRITE' || fields[3] === 'RW') {
      const pid = Number(fields[4]);
      if (Number.isSafeInteger(pid) && pid > 0) return pid;
    }
  }
  return null;
};

// The kernel serves /proc/locks in pieces: a lock released by any program
// between two pieces can hide the line of another one. An absent line is
// therefore read again; a lock that is really lost never comes back.
const LOCK_LIST_READS = 10;
const readProcLocks = (): string => readFileSync('/proc/locks', 'utf8');
const firstListed = <T>(read: () => string, find: (locks: string) => T | null, tries: number): T | null => {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    let locks: string;
    try { locks = read(); } catch { return null; }
    const found = find(locks);
    if (found !== null) return found;
  }
  return null;
};
export const isWriteLockListed = (read: () => string, pid: number, ino: number, tries = LOCK_LIST_READS): boolean =>
  firstListed(read, (locks) => holdsPosixWriteLock(locks, pid, ino) || null, tries) !== null;

/** Inspects OS-level inter-process SQLite writer exclusivity via /proc/locks
 * without opening the database file (so active POSIX locks are never disturbed). */
export const inspectSqliteWriterExclusivity = (path: string): SqliteWriterExclusivityProbe => {
  const realPath = canonicalPathOf(path);
  if (!existsSync(realPath)) {
    return Object.freeze({
      realPath,
      exists: false,
      inode: null,
      heldByActiveWriter: false,
      ownerPid: null,
      lockLiveness: 'procfs',
    });
  }
  const st = statSync(realPath);
  const ownerPid = firstListed(readProcLocks, (locks) => findPosixWriteLockOwner(locks, st.ino), LOCK_LIST_READS);
  return Object.freeze({
    realPath,
    exists: true,
    inode: st.ino,
    heldByActiveWriter: ownerPid !== null,
    ownerPid,
    lockLiveness: 'procfs',
  });
};

const readPragma = (db: SqliteConnection, name: string): string => {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  const value = row === undefined ? undefined : row[name.toLowerCase()] ?? Object.values(row)[0];
  return String(value);
};

const SQLITE_MODULE_KEY = 'sqlite_module_id';

const gateModuleIdentity = (db: SqliteConnection, moduleId: string | undefined): void => {
  if (moduleId === undefined) return;
  if (moduleId.length === 0) throw new CanonicalOwnershipError('open-refused', 'sqlite open requires a non-empty moduleId');
  const row = db.prepare('SELECT value FROM cm_meta WHERE key = ?').get(SQLITE_MODULE_KEY) as
    | { value: string }
    | undefined;
  if (row !== undefined) {
    if (row.value !== moduleId) {
      throw new CanonicalOwnershipError('open-refused', `SQLite store owned by module ${row.value}: refused for ${moduleId}`);
    }
    return;
  }
  const scopesTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_scopes'").get() as
    | { name: string }
    | undefined;
  const populated =
    scopesTable !== undefined &&
    (db.prepare('SELECT COUNT(*) AS count FROM cm_scopes').get() as { count: number }).count > 0;
  if (populated) throw new CanonicalOwnershipError('open-refused', 'SQLite store has state without a recorded owning module');
  db.prepare('INSERT INTO cm_meta(key, value) VALUES(?, ?)').run(SQLITE_MODULE_KEY, moduleId);
};

// On a new file two concurrent journal_mode changes can both take SHARED
// and then both fail to upgrade. Elect one initializer without waiting or
// leaving a lock file after SIGKILL. SQLite still owns all writer exclusion
// once WAL is established, including across Linux network namespaces.
const enableWal = (db: SqliteConnection, path: string): void => {
  const { dev, ino, size } = statSync(path, { bigint: true });
  if (size !== 0n) {
    db.exec('PRAGMA journal_mode = WAL');
    return;
  }
  const guard = createServer();
  // Local pipe binding is synchronous with exclusive: true. Node also emits
  // the bind error on the next tick, after the synchronous refusal below.
  guard.on('error', () => {});
  guard.listen({ path: `\0cm-sqlite-wal-${dev}-${ino}`, exclusive: true });
  if (!guard.listening) {
    throw new CanonicalOwnershipError('instance-busy', 'SQLite WAL initialization already in progress');
  }
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } finally {
    guard.close();
  }
};

export const openSqliteEngine = (options: SqliteOpenOptions): SqliteEngine => {
  if (process.platform !== 'linux') {
    throw new CanonicalOwnershipError('open-refused', 'SQLite ownership requires the qualified Linux process-isolation tuple');
  }
  if (typeof options.path !== 'string' || options.path.length === 0 || options.path === ':memory:') {
    throw new CanonicalOwnershipError('open-refused', 'durable SQLite storage requires a file path');
  }
  const registry = options.registry ?? new CanonicalInstanceRegistry();
  const storeKey = options.storeKey ?? `sqlite:${options.path}`;
  const canonicalPath = canonicalPathOf(options.path);
  if (existsSync(canonicalPath) && statSync(canonicalPath).nlink !== 1) {
    throw new CanonicalOwnershipError('open-refused', 'SQLite hard-link aliases are not qualified');
  }
  if (OPEN_ENGINES.get(canonicalPath) === process.pid) {
    throw new CanonicalOwnershipError('instance-busy', `SQLite store already open in this process: ${canonicalPath}`);
  }
  OPEN_ENGINES.set(canonicalPath, process.pid);
  let db: SqliteConnection;
  try { db = openIsolatedConnection(canonicalPath); }
  catch (error) { OPEN_ENGINES.delete(canonicalPath); throw error; }
  try {
    let engineVersion: string;
    let journalMode: string;
    let lockingMode: string;
    let tempStore: string;
    let secureDelete: string;
    try {
      db.exec('PRAGMA busy_timeout = 0');
      engineVersion = String((db.prepare('SELECT sqlite_version() AS version').get() as { version: unknown }).version);
      const predicate = evaluateSqliteEnginePredicate(engineVersion, {
        minEngineVersion: options.minEngineVersion,
        qualifiedBackport: options.qualifiedBackport,
      });
      if (!predicate.qualified) {
        throw new CanonicalOwnershipError('open-refused', predicate.reason ?? `refused engine ${engineVersion}`);
      }
      db.exec('PRAGMA locking_mode = EXCLUSIVE');
      enableWal(db, canonicalPath);
      db.exec('PRAGMA synchronous = FULL');
      // GL4-FIX1 F9: temp/secure-delete guarantees apply here, before the kernel
      // bootstrap and any migration DDL, so every durable open has them from
      // the first statement (temp B-trees stay in memory; freed pages zeroed).
      db.exec('PRAGMA temp_store = MEMORY');
      db.exec('PRAGMA secure_delete = ON');
      journalMode = readPragma(db, 'journal_mode');
      const synchronous = readPragma(db, 'synchronous');
      lockingMode = readPragma(db, 'locking_mode');
      tempStore = readPragma(db, 'temp_store');
      secureDelete = readPragma(db, 'secure_delete');
      if (journalMode.toLowerCase() !== 'wal') throw new CanonicalOwnershipError('open-refused', `WAL not effective: ${journalMode}`);
      if (synchronous !== '2') throw new CanonicalOwnershipError('open-refused', `FULL not effective: ${synchronous}`);
      if (lockingMode.toLowerCase() !== 'exclusive') throw new CanonicalOwnershipError('open-refused', `EXCLUSIVE not effective: ${lockingMode}`);
      if (tempStore !== '2') throw new CanonicalOwnershipError('open-refused', `temp_store MEMORY not effective: ${tempStore}`);
      if (secureDelete !== '1') throw new CanonicalOwnershipError('open-refused', `secure_delete ON not effective: ${secureDelete}`);
    } catch (error) {
      if (error instanceof CanonicalOwnershipError) throw error;
      if (isBusyError(error)) throw new CanonicalOwnershipError('instance-busy', `live holder present: ${(error as Error).message}`);
      throw error;
    }
    let won: { instanceId: string; epoch: number };
    try { db.exec('BEGIN IMMEDIATE'); } catch (error) {
      if (isBusyError(error)) throw new CanonicalOwnershipError('instance-busy', `live holder present: ${(error as Error).message}`);
      throw error;
    }
    try {
      ensureCanonicalOwnedTable(db, 'cm_meta');
      ensureCanonicalOwnedTable(db, 'cm_ownership');
      gateModuleIdentity(db, options.moduleId);
      const row = db.prepare('SELECT instance_id AS instanceId, epoch FROM cm_ownership WHERE id = 1').get() as
        | { instanceId: string; epoch: string } | undefined;
      won = row === undefined
        ? { instanceId: options.instanceId ?? `instance-${randomUUID()}`, epoch: 1 }
        : { instanceId: options.instanceId ?? String(row.instanceId), epoch: Number(row.epoch) + 1 };
      db.prepare('INSERT INTO cm_ownership(id, instance_id, epoch) VALUES(1, ?, ?) ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id, epoch = excluded.epoch').run(won.instanceId, String(won.epoch));
      db.prepare("INSERT INTO cm_meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO NOTHING").run(SQLITE_SCHEMA_VERSION);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      if (error instanceof CanonicalOwnershipError) throw error;
      if (isBusyError(error)) throw new CanonicalOwnershipError('instance-busy', `live holder present: ${(error as Error).message}`);
      throw error;
    }
    let handle: CanonicalInstanceHandle;
    try { handle = registry.acquire(storeKey, String(won.epoch)); } catch (error) { db.close(); throw error; }
    if (handle.instanceId !== won.instanceId) {
      try {
        db.prepare('UPDATE cm_ownership SET instance_id = ? WHERE id = 1').run(handle.instanceId);
      } catch (error) {
        if (isBusyError(error)) {
          throw new CanonicalOwnershipError('instance-busy', `live holder present: ${(error as Error).message}`);
        }
        throw error;
      }
      won = { instanceId: handle.instanceId, epoch: won.epoch };
    }
    const lockLiveness = 'procfs' as const;
    const fileId = storeFileIdentityOf(canonicalPath);
    const receipt: SqliteOpenReceipt = Object.freeze({ ownerPid: db.ownerPid, isolation: 'process', nodeVersion: process.version, engineVersion,
      realPath: canonicalPath, journalMode: journalMode.toLowerCase(), synchronous: 'FULL',
      lockingMode: lockingMode.toLowerCase(), tempStore: tempStore === '2' ? 'MEMORY' : tempStore,
      secureDelete: secureDelete === '1' ? 'ON' : secureDelete,
      instanceId: won.instanceId, storageEpoch: String(won.epoch),
      schemaVersion: SQLITE_SCHEMA_VERSION, openedAt: new Date().toISOString(), lockLiveness });
    let closed = false;
    const assertOwnership = (): void => {
      if (closed) throw new CanonicalOwnershipError('terminal-loss', 'sqlite engine is closed');
      // File identity first: a replace/rename invalidates every cached read.
      let identity: StoreFileIdentity;
      try { identity = storeFileIdentityOf(canonicalPath); }
      catch (error) { registry.markTerminal(handle); throw error; }
      if (identity.dev !== fileId.dev || identity.ino !== fileId.ino || identity.nlink !== 1) {
        registry.markTerminal(handle);
        throw new CanonicalOwnershipError('terminal-loss', 'ownership lost: store file was replaced');
      }
      // Kernel lock liveness before trusting the connection's cached state:
      // a foreign close drops the POSIX lock while SQLite still believes it
      // holds EXCLUSIVE. stat/procs reads never open the store file.
      if (lockLiveness === 'procfs') {
        if (!isWriteLockListed(readProcLocks, db.ownerPid, fileId.ino)) {
          registry.markTerminal(handle);
          throw new CanonicalOwnershipError('terminal-loss', 'ownership lost: POSIX lock is no longer held');
        }
      }
      const current = db.prepare('SELECT instance_id AS instanceId, epoch FROM cm_ownership WHERE id = 1').get() as
        | { instanceId: string; epoch: string } | undefined;
      if (current?.instanceId !== won.instanceId || current?.epoch !== String(won.epoch)) {
        registry.markTerminal(handle);
        throw new CanonicalOwnershipError('terminal-loss', 'ownership lost: epoch superseded');
      }
      registry.verify(handle);
    };
    return {
      db,
      handle,
      receipt,
      assertOwnership,
      close: (): void => {
        if (closed) return;
        closed = true;
        registry.release(handle);
        OPEN_ENGINES.delete(canonicalPath);
        db.close();
      },
    };
  } catch (error) {
    if (OPEN_ENGINES.get(canonicalPath) === process.pid) OPEN_ENGINES.delete(canonicalPath);
    try { db.close(); } catch { /* close best effort */ }
    throw error;
  }
};
