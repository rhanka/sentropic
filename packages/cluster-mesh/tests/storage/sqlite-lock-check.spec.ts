// /proc/locks can omit a lock that is held, when another program releases
// one while the list is being read. One absence must not close the store; a
// lock that is really lost must still close it.

import { statSync } from 'node:fs';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import type { RootScopedRuntime } from '../../src/storage/root-facade.js';
import { inspectSqliteWriterExclusivity, isWriteLockListed } from '../../src/storage/sqlite/engine.js';
import { createSqliteFixture } from './sqlite-fixture.js';

const OTHER = '1: POSIX  ADVISORY  WRITE 77 00:2f:901 0 EOF';
const HELD = '2: POSIX  ADVISORY  WRITE 42 00:2f:900 120 120';
const reader = (...lists: string[]) => {
  let reads = 0;
  return { read: () => lists[Math.min(reads++, lists.length - 1)]!, count: () => reads };
};

describe('SQLite lock check', { timeout: 60_000 }, () => {
  it('should answer from one reading when the lock is listed', () => {
    const list = reader(`${OTHER}\n${HELD}\n`);
    assert.equal(isWriteLockListed(list.read, 42, 900), true);
    assert.equal(list.count(), 1);
  });

  it('should read again when the line is absent once', () => {
    const list = reader(`${OTHER}\n`, `${OTHER}\n${HELD}\n`);
    assert.equal(isWriteLockListed(list.read, 42, 900), true);
    assert.equal(list.count(), 2);
    assert.equal(isWriteLockListed(reader(...Array<string>(9).fill(OTHER), HELD).read, 42, 900), true, 'absent nine times');
  });

  it('should report the loss when the line stays absent', () => {
    const list = reader(`${OTHER}\n`, ...Array<string>(9).fill(''), HELD);
    assert.equal(isWriteLockListed(list.read, 42, 900), false);
    assert.equal(list.count(), 10);
    // Another process, another file or a read lock is not this lock.
    for (const line of [HELD.replace(' 42 ', ' 43 '), HELD.replace(':900 ', ':901 '), HELD.replace('WRITE', 'READ ')]) {
      assert.equal(isWriteLockListed(() => line, 42, 900), false);
    }
    assert.equal(isWriteLockListed(() => { throw new Error('unreadable'); }, 42, 900), false, 'an unreadable list proves nothing');
  });

  it('should still refuse every call once the SQLite process gave its lock back', async () => {
    const f = createSqliteFixture();
    try {
      const b = f.kernel.bindNew(f.grant()) as RootScopedRuntime;
      await b.appendChain('seed', { id: 'seed', bytes: '{}', hash: 'hash-seed' }, { kind: 'absent', allocation: '0' });
      const { ownerPid } = f.kernel.engine.receipt;
      assert.equal(inspectSqliteWriterExclusivity(f.path).ownerPid, ownerPid);
      const { ino } = statSync(f.path);
      assert.ok(ino > 0);
      // The process is alive and answers, but no longer excludes writers.
      // SQLite keeps an exclusive lock as long as the file is in WAL mode.
      f.kernel.engine.db.exec('PRAGMA journal_mode = DELETE; PRAGMA locking_mode = NORMAL');
      f.kernel.engine.db.prepare('SELECT COUNT(*) AS count FROM cm_meta').get();
      assert.equal(inspectSqliteWriterExclusivity(f.path).ownerPid, null);
      await assert.rejects(b.readHead('seed'), { code: 'terminal-loss' });
      await assert.rejects(
        b.appendChain('late', { id: 'late', bytes: '{}', hash: 'hash-late' }, { kind: 'absent', allocation: '0' }), { code: 'terminal-loss' });
    } finally { f.close(); }
  });
});
