// S1b (plan/09, L3b-S): durable journal lanes on real SQLite. A committed
// segment and its fenced checkpoint must survive close and reopen with
// contiguous replay. No mock: every case opens a real node:sqlite store
// file through createSqliteKernel.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { DurableLanes } from '../../src/storage/sqlite/journal.js';
import { grantFor } from './authority-corpus.js';

const MODULE = 'session-db';
const INCARNATION = 's1b-journal-incarnation';
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-a' };

interface JournalFenceShape {
  readonly fenceId: string;
  readonly epoch: string;
  readonly incarnation: string;
  readonly ownerId: string;
}

interface JournalBound {
  journalFence(): Promise<JournalFenceShape>;
  appendChain(id: string, record: { id: string; bytes: string; hash: string }, expectation: { kind: 'absent'; allocation: string } | { kind: 'head'; hash: string }): Promise<unknown>;
  readHead(id: string): Promise<string | null>;
  journalRead(consumer: string, after: number, limit: number): Promise<{ events: readonly { seq: number }[]; watermark: number }>;
  journalCheckpoint(consumer: string, expected: number, next: number, fence: JournalFenceShape): Promise<void>;
}

interface LaneReader {
  readDurableLanes?(scope: { tenantId: string; workspaceId: string }): DurableLanes | null;
}

const durableLanesOf = (kernel: SqliteKernel): DurableLanes | null =>
  (kernel.backend as unknown as LaneReader).readDurableLanes?.(SCOPE) ?? null;

const replay = async (lanes: DurableLanes, after: number, limit: number) => {
  const { replayDurableJournal } = await import('../../src/storage/sqlite/journal.js');
  return replayDurableJournal(lanes, after, limit);
};

describe('S1b durable SQLite journal lanes', () => {
  it('a committed segment and its fenced checkpoint survive close and reopen and replay is contiguous', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-s1b-journal-'));
    const options = { path: join(dir, 'store.db'), moduleId: MODULE, cursorSecret: 's1b-secret', incarnation: INCARNATION };
    const grant = grantFor({ moduleId: MODULE, token: 's1b-journal', scope: SCOPE, principalId: 'user-1', operations: ['read', 'write', 'maintain'] });
    const first = createSqliteKernel(options);
    let fence: JournalFenceShape;
    try {
      const bound = first.bindNew(grant) as unknown as JournalBound;
      fence = await bound.journalFence();
      await bound.appendChain('lane', { id: 'e1', bytes: '{"n":1}', hash: 'hash-s1b-1' }, { kind: 'absent', allocation: '0' });
      await bound.appendChain('lane', { id: 'e2', bytes: '{"n":2}', hash: 'hash-s1b-2' }, { kind: 'head', hash: 'hash-s1b-1' });
      const journal = await bound.journalRead('c1', 0, 10);
      assert.deepEqual(journal.events.map((event) => event.seq), [1, 2], 'the committed segment is two journal events');
      assert.equal(journal.watermark, 2);
      await bound.journalCheckpoint('c1', 0, 2, fence);
    } finally {
      first.close();
    }
    const second = createSqliteKernel(options);
    try {
      const lanes = durableLanesOf(second);
      assert.ok(lanes, 'the committed segment and its fenced checkpoint survive close and reopen');
      assert.equal(lanes.incarnation, INCARNATION, 'the lane incarnation survives reopen');
      assert.deepEqual(lanes.journal.map((event) => event.seq), [1, 2], 'the committed segment survives');
      assert.equal(lanes.consumers['c1']?.cursor, 2, 'the fenced checkpoint survives reopen');
      assert.equal(lanes.journalLanes['user-1'], fence!.fenceId, 'the journal lane owner survives reopen');
      const full = await replay(lanes, 0, 10);
      assert.deepEqual([full.watermark, full.events.map((event) => event.seq)], [2, [1, 2]], 'replay from zero is contiguous');
      const tail = await replay(lanes, 1, 10);
      assert.deepEqual(tail.events.map((event) => event.seq), [2], 'replay resumes exactly at the checkpoint boundary');
      const done = await replay(lanes, 2, 10);
      assert.deepEqual([done.watermark, done.events.length], [2, 0], 'replay past the watermark yields nothing');
      const bound = second.bindNew(grant) as unknown as JournalBound;
      const fresh = await bound.journalFence();
      assert.deepEqual(
        [fresh.fenceId, fresh.epoch, fresh.incarnation],
        [fence!.fenceId, fence!.epoch, INCARNATION],
        'the reopened handle serves the same durable fenced lane',
      );
      assert.equal(await bound.readHead('lane'), 'hash-s1b-2', 'ordinary state stays durable beside the lane');
    } finally {
      second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
