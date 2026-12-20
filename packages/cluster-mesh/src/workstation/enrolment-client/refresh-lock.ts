import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface RefreshLockOptions {
  readonly lockPath: string;
  readonly staleAfterMs?: number;
  readonly now?: () => number;
}

interface LockPayload {
  readonly token: string;
  readonly pid: number;
  readonly acquiredAtMs: number;
}

/**
 * Single-writer file lock for OAuth token refresh. Reclaims stale lock files
 * older than `staleAfterMs` (default 30s) and removes only its own token on exit.
 */
export async function withRefreshLock<T>(opts: RefreshLockOptions, fn: () => Promise<T>): Promise<T> {
  const staleAfterMs = opts.staleAfterMs ?? 30_000;
  const now = opts.now ?? Date.now;
  mkdirSync(dirname(opts.lockPath), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload: LockPayload = { token, pid: process.pid, acquiredAtMs: now() };

  const tryCreate = (): boolean => {
    try {
      const fd = openSync(opts.lockPath, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(payload), 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  };

  if (!tryCreate()) {
    try {
      const stat = statSync(opts.lockPath);
      if (now() - stat.mtimeMs > staleAfterMs) {
        rmSync(opts.lockPath, { force: true });
      }
    } catch {
      // race with releasing holder
    }
    if (!tryCreate()) {
      throw new Error('refresh-lock-busy');
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const current = JSON.parse(readFileSync(opts.lockPath, 'utf8')) as Partial<LockPayload>;
      if (current.token === token) rmSync(opts.lockPath, { force: true });
    } catch {
      // already removed or replaced
    }
  }
}
