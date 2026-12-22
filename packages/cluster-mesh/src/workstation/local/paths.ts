import { chmodSync, lstatSync, mkdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** Folders and sockets of the single local service, `sentropic-mesh`. */
export type LocalServicePaths = (env: Readonly<Record<string, string | undefined>>, uid: number) => {
  readonly runtimeDir: string; readonly stateDir: string; readonly memoryStateDir: string;
  readonly controlSocket: string; readonly memorySocket: string;
};

/** The XDG rules ignore a relative value, so it falls back like a missing one. */
function absolute(value: string | undefined, fallback: () => string): string {
  return value && isAbsolute(value) ? value : fallback();
}

export const localServicePaths: LocalServicePaths = (env, uid) => {
  const runtimeDir = join(absolute(env.XDG_RUNTIME_DIR, () => `/run/user/${uid}`), 'sentropic', 'mesh');
  const stateHome = absolute(env.XDG_STATE_HOME, () => join(absolute(env.HOME, homedir), '.local', 'state'));
  const stateDir = join(stateHome, 'sentropic', 'mesh');
  return {
    runtimeDir,
    stateDir,
    memoryStateDir: join(stateDir, 'memory'),
    controlSocket: join(runtimeDir, 'control.sock'),
    memorySocket: join(runtimeDir, 'memory.sock'),
  };
};

export type LocalPathCode = 'local-path-missing' | 'local-path-unsafe' | 'local-path-too-long' | 'local-state-filesystem-unsupported';

export class LocalPathError extends Error {
  constructor(readonly code: LocalPathCode, readonly path: string) {
    super(`${code}: ${path}`);
    this.name = 'LocalPathError';
  }
}

function inspect(path: string, uid: number, kind: 'directory' | 'socket', forbiddenMode: number): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    const absent = (error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new LocalPathError(absent ? 'local-path-missing' : 'local-path-unsafe', path);
  }
  // lstat never follows, so a symbolic link is neither a directory nor a socket here.
  const rightKind = kind === 'directory' ? stat.isDirectory() : stat.isSocket();
  if (!rightKind || stat.uid !== uid || (stat.mode & forbiddenMode) !== 0) {
    throw new LocalPathError('local-path-unsafe', path);
  }
}

/** A real folder, owned by `uid`, closed to everyone else. */
export function assertPrivateDirectory(path: string, uid: number): void {
  inspect(path, uid, 'directory', 0o077);
}

/** A real socket, owned by `uid`, closed to everyone else, in a private folder. */
export function assertPrivateSocket(path: string, uid: number): void {
  assertPrivateDirectory(dirname(path), uid);
  inspect(path, uid, 'socket', 0o077);
}

/**
 * Creates the `sentropic/mesh` folder, or checks it. The shared `sentropic` parent may be open to
 * the owner's group, as other tools create it, but never to everyone. Nothing existing is repaired.
 */
export function ensurePrivateDirectory(path: string, uid: number): void {
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  inspect(parent, uid, 'directory', 0o002);
  try {
    mkdirSync(path, { mode: 0o700 });
    chmodSync(path, 0o700);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertPrivateDirectory(path, uid);
}

/** Linux takes 107 bytes at most for the path of a socket. */
export function assertSocketPathLength(path: string): void {
  if (Buffer.byteLength(path) > 107) throw new LocalPathError('local-path-too-long', path);
}

/** ext4, xfs, btrfs and f2fs: the ones where `shared/locks.ts` recovers the lock of a dead process. */
const RECOVERABLE_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0xf2f52010]);

/** Elsewhere a killed service would leave a lock that refuses every later start. */
export function assertRecoverableFilesystem(path: string): void {
  if (process.platform !== 'linux' || !RECOVERABLE_FILESYSTEMS.has(statfsSync(path).type >>> 0)) {
    throw new LocalPathError('local-state-filesystem-unsupported', path);
  }
}
