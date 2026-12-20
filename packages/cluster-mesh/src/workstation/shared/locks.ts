import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { syncDirectory } from './durable.js';

export interface WithLockOptions {
  readonly timeoutMs?: number;
  readonly staleMs?: number;
  readonly retryMs?: number;
}

export class LockTimeoutError extends Error {
  constructor(readonly lockPath: string, readonly timeoutMs: number) {
    super(`Timed out acquiring lock ${lockPath} after ${timeoutMs}ms`);
    this.name = 'LockTimeoutError';
  }
}

interface LockFilePayload {
  readonly token: string;
  readonly pid: number;
  readonly host: string;
  readonly acquiredAt: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_MS = 60_000;
const DEFAULT_RETRY_MS = 10;

// Per-process re-entrancy counts so nested helpers (e.g. share-allowlist calling
// readExclusions on the same .exclusions.lock) share the held lock without deadlock.
const heldLocks = new Map<string, { depth: number; token: string }>();

function sleepSync(ms: number): void {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, Math.max(1, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
  try {
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    const ageMs = Date.now() - statSync(lockPath).mtimeMs;
    const sameHostDead = parsed.host === hostname() && typeof parsed.pid === 'number' && !isPidAlive(parsed.pid);
    if (sameHostDead || ageMs >= staleMs) {
      rmSync(lockPath, { force: true });
      return true;
    }
  } catch {
    // If the file disappeared or is transiently unreadable, retry normally.
    try {
      if (existsSync(lockPath) && Date.now() - statSync(lockPath).mtimeMs >= staleMs) {
        rmSync(lockPath, { force: true });
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

function acquireSync(lockPath: string, options: WithLockOptions): { key: string; token: string; reentrant: boolean } {
  const key = resolve(lockPath);
  const existing = heldLocks.get(key);
  if (existing) {
    existing.depth += 1;
    return { key, token: existing.token, reentrant: true };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
  const retryMs = options.retryMs ?? DEFAULT_RETRY_MS;
  const deadline = Date.now() + timeoutMs;
  const dir = dirname(key);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });

  const token = randomBytes(12).toString('hex');
  const payload = JSON.stringify({ token, pid: process.pid, host: hostname(), acquiredAt: Date.now() } satisfies LockFilePayload);

  while (true) {
    try {
      const fd = openSync(key, 'wx', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
        fstatSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(dir);
      heldLocks.set(key, { depth: 1, token });
      return { key, token, reentrant: false };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(key, staleMs)) continue;
      if (Date.now() >= deadline) throw new LockTimeoutError(lockPath, timeoutMs);
      sleepSync(retryMs);
    }
  }
}

function releaseSync(handle: { key: string; token: string; reentrant: boolean }): void {
  const entry = heldLocks.get(handle.key);
  if (!entry || entry.token !== handle.token) return;
  entry.depth -= 1;
  if (entry.depth > 0) return;
  heldLocks.delete(handle.key);
  try {
    const raw = readFileSync(handle.key, 'utf8');
    const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
    if (parsed.token === handle.token) rmSync(handle.key, { force: true });
  } catch {
    // Lock already vanished or was reclaimed.
  }
}

export function withLockSync<T>(lockPath: string, fn: () => T, options: WithLockOptions = {}): T {
  const handle = acquireSync(lockPath, options);
  try {
    return fn();
  } finally {
    releaseSync(handle);
  }
}

export async function withLock<T>(
  lockPath: string,
  fn: () => T | Promise<T>,
  options: WithLockOptions = {},
): Promise<T> {
  const handle = acquireSync(lockPath, options);
  try {
    return await fn();
  } finally {
    releaseSync(handle);
  }
}
