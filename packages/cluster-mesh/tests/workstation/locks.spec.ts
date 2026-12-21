import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LockCancelledError,
  LockTimeoutError,
  pruneLockQuarantines,
  withLock,
  withLockSync,
} from '../../src/workstation/shared/locks.js';
import { withRequestLockBudget } from '../../src/workstation/shared/request-lock-budget.js';

describe('workstation/shared/locks (verbatim h2a local-files/locks.ts)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cm-locks-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('publishes a complete 0600 owner record with provenance via hard link and removes it on release', () => {
    const lockPath = join(dir, '.test.lock');
    let observedMode = 0;
    let observedOwner: Record<string, unknown> | undefined;

    withLockSync(lockPath, () => {
      expect(existsSync(lockPath)).toBe(true);
      observedMode = statSync(lockPath).mode & 0o777;
      observedOwner = JSON.parse(readFileSync(lockPath, 'utf8')) as Record<string, unknown>;
    });

    expect(observedMode).toBe(0o600);
    expect(observedOwner?.pid).toBe(process.pid);
    expect(typeof observedOwner?.hostname).toBe('string');
    expect(typeof observedOwner?.startedAt).toBe('string');
    expect(observedOwner?.provenance).toMatchObject({ pid: process.pid });
    expect(existsSync(lockPath)).toBe(false);
  });

  it('does not unlink a replacement lock created while the caller held an older generation', () => {
    const lockPath = join(dir, '.gen.lock');
    const replacement = JSON.stringify({ pid: process.pid, hostname: 'other', startedAt: '2026-01-01T00:00:00.000Z' });

    withLockSync(lockPath, () => {
      unlinkSync(lockPath);
      writeFileSync(lockPath, replacement, { mode: 0o600 });
    });

    expect(existsSync(lockPath)).toBe(true);
    expect(readFileSync(lockPath, 'utf8')).toBe(replacement);
  });

  it('times out against a live lock holder and honors request-lock-budget abort signal', async () => {
    const lockPath = join(dir, '.contend.lock');
    await withLock(lockPath, async () => {
      expect(() => withLockSync(lockPath, () => 'nope', { timeoutMs: 40, pollMs: 10 })).toThrow(LockTimeoutError);

      const controller = new AbortController();
      controller.abort('cancelled-by-test');
      await expect(
        withRequestLockBudget({ deadline: performance.now() + 500, signal: controller.signal }, () =>
          withLock(lockPath, () => 'nope', { timeoutMs: 500, pollMs: 10 }),
        ),
      ).rejects.toThrow(LockCancelledError);
    });
  });

  it('prunes old quarantine backups down to retention limit while keeping the protected path', () => {
    const lockPath = join(dir, '.q.lock');
    const files = ['a', 'b', 'c', 'd'].map((suffix) => {
      const p = `${lockPath}.quarantine-${suffix}`;
      writeFileSync(p, suffix, { mode: 0o600 });
      return p;
    });
    const removed = pruneLockQuarantines(lockPath, 2, files[0]);
    expect(removed).toBe(2);
    expect(existsSync(files[0])).toBe(true);
  });
});
