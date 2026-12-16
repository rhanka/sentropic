// Row 15 (S1b) — Durable journal lanes and fenced checkpoints on real SQLite.
// Plan/09 L3b-S named RED:
//   "a committed segment and its fenced checkpoint survive close and reopen and replay is contiguous"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  createSqliteKernel,
  type SqliteDurableBoundRuntime,
} from '../../src/storage/sqlite/index.js';
import { grantFor } from './authority-corpus.js';
import { expectCode } from './atomic-corpus.js';

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

describe('S1b durable SQLite journal lanes', () => {
  it('a committed segment and its fenced checkpoint survive close and reopen and replay is contiguous', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-journal-'));
    const path = join(dir, 'live-journal.db');
    const incarnation = 's1b-journal-inc-1';
    const scope = { tenantId: 'tenant-s1b', workspaceId: 'ws-s1b' };
    const grant = liveGrant({ token: 's1b-j-1', scope, principalId: 'writer-a' });
    const now = Date.parse('2026-12-16T00:00:00.000Z');
    const clock = () => new Date(now).toISOString();

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-journal-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });

    let fence!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalFence']>>;
    let firstEvents!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalRead']>>;
    let secondEvents!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalRead']>>;
    let snapshot!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalResync']>>;
    try {
      const bound = k1.bindNew(grant) as unknown as SqliteDurableBoundRuntime;
      fence = await bound.journalFence();
      assert.equal(fence.incarnation, incarnation);
      assert.equal(fence.ownerId, 'writer-a');
      assert.equal(fence.epoch, '1');

      await bound.appendChain(
        'seg-1',
        { id: 'r1', bytes: '{"k":"v1"}', hash: 'h-r1' },
        { kind: 'absent', allocation: '0' },
      );
      await bound.appendChain(
        'seg-2',
        { id: 'r2', bytes: '{"k":"v2"}', hash: 'h-r2' },
        { kind: 'absent', allocation: '0' },
      );
      await bound.appendChain(
        'seg-3',
        { id: 'r3', bytes: '{"k":"v3"}', hash: 'h-r3' },
        { kind: 'absent', allocation: '0' },
      );

      firstEvents = await bound.journalRead('c-durable', 0, 2);
      assert.deepEqual(
        firstEvents.events.map((e) => e.seq),
        [1, 2],
        'initial replay reads contiguous seqs [1, 2]',
      );
      assert.equal(firstEvents.watermark, 3);

      // Checkpoint at seq 2 with the durable fence
      await bound.journalCheckpoint('c-durable', 0, 2, fence);
      const inspectedBefore = await bound.journalInspect('c-durable');
      assert.deepEqual(
        { cursor: inspectedBefore.cursor, status: inspectedBefore.status, lag: inspectedBefore.lag },
        { cursor: 2, status: 'running', lag: 1 },
      );

      // Stale checkpoint expectation conflicts
      await expectCode(
        () => bound.journalCheckpoint('c-durable', 0, 3, fence),
        'cas-conflict',
        'stale checkpoint expectation must fail with cas-conflict',
      );

      // Capture a durable resync snapshot before close
      snapshot = await bound.journalResync('c-resync', fence);
      assert.equal(snapshot.journalSeq, 3);
    } finally {
      k1.close();
    }

    // Reopen on the same SQLite file and verify durability and contiguous replay
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-journal-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });
    try {
      const bound2 = k2.bindNew(grant) as unknown as SqliteDurableBoundRuntime;

      // Checkpoint survived close and reopen
      const inspectedAfter = await bound2.journalInspect('c-durable');
      assert.equal(inspectedAfter.cursor, 2, 'fenced checkpoint must survive close/reopen');
      assert.equal(inspectedAfter.status, 'running');
      assert.equal(inspectedAfter.lag, 1);

      // Fence lane survived close/reopen with same fenceId & epoch
      const fenceAfter = await bound2.journalFence();
      assert.equal(fenceAfter.fenceId, fence.fenceId, 'journal fence lane survives reopen');
      assert.equal(fenceAfter.epoch, fence.epoch);

      // Append a new segment after reopen -> seq must continue contiguously at 4
      await bound2.appendChain(
        'seg-4',
        { id: 'r4', bytes: '{"k":"v4"}', hash: 'h-r4' },
        { kind: 'absent', allocation: '0' },
      );

      secondEvents = await bound2.journalRead('c-durable', 2, 10);
      assert.deepEqual(
        secondEvents.events.map((e) => e.seq),
        [3, 4],
        'replay after reopen continues contiguously at [3, 4]',
      );
      assert.equal(secondEvents.watermark, 4);

      // Full replay from 0 has all 4 contiguous events with preserved identities
      const all = await bound2.journalRead('c-audit', 0, 10);
      assert.deepEqual(
        all.events.map((e) => e.seq),
        [1, 2, 3, 4],
      );
      assert.equal(all.events[0]!.eventId, firstEvents.events[0]!.eventId, 'eventId preserved across reopen');
      assert.equal(all.events[1]!.eventId, firstEvents.events[1]!.eventId, 'eventId preserved across reopen');

      // Advance checkpoint across the reopen boundary using the original durable fence
      await bound2.journalCheckpoint('c-durable', 2, 4, fence);
      assert.equal((await bound2.journalInspect('c-durable')).cursor, 4);
      assert.equal((await bound2.journalInspect('c-durable')).lag, 0);

      // Captured resync snapshot survives reopen and excludes post-snapshot seq 4
      const snapPage = await bound2.snapshotRead(snapshot.snapshotRoot, 0, 100, 'c-resync');
      assert.equal(snapPage.watermark, 3);
      await expectCode(
        () => bound2.snapshotRead(snapshot.snapshotRoot, 0, 100, 'c-other'),
        'denied',
        'bound snapshotRead with a foreign consumer must still be denied',
      );
      const snapPageNoConsumer = await bound2.snapshotRead(snapshot.snapshotRoot, 0, 100);
      assert.equal(snapPageNoConsumer.watermark, 3, 'bound snapshotRead without consumer injects the snapshot consumer');
      assert.ok(snapPage.rows.some((r) => r.kind === 'chain' && r.key === 'seg-1'));
      assert.ok(!snapPage.rows.some((r) => r.key === 'seg-4'), 'snapshot excludes post-boundary writes');
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('persists poison stall, retry redelivery, multi-scope isolation and atomic rollback on write failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-journal-poison-'));
    const path = join(dir, 'live-journal-poison.db');
    const incarnation = 's1b-journal-inc-2';
    const scopeA = { tenantId: 't-a', workspaceId: 'w-a' };
    const scopeB = { tenantId: 't-b', workspaceId: 'w-b' };
    const grantA = liveGrant({ token: 's1b-ja', scope: scopeA, principalId: 'writer-a' });
    const grantB = liveGrant({ token: 's1b-jb', scope: scopeB, principalId: 'writer-b' });

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-secret-2',
      durable: { journal: true, fences: true },
    });
    let poisonedEventId = '';
    let fenceA!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalFence']>>;
    try {
      const a = k1.bindNew(grantA) as unknown as SqliteDurableBoundRuntime;
      const b = k1.bindNew(grantB) as unknown as SqliteDurableBoundRuntime;
      fenceA = await a.journalFence();

      await a.appendChain('c-a1', { id: 'a1', bytes: '{"v":1}', hash: 'ha1' }, { kind: 'absent', allocation: '0' });
      await a.appendChain('c-a2', { id: 'a2', bytes: '{"v":2}', hash: 'ha2' }, { kind: 'absent', allocation: '0' });
      await b.appendChain('c-b1', { id: 'b1', bytes: '{"v":9}', hash: 'hb1' }, { kind: 'absent', allocation: '0' });

      // Rollback proof: trigger a SQLite abort on cm_scopes -> journal must NOT advance
      k1.engine.db.exec(
        "CREATE TRIGGER s1b_abort_scope BEFORE INSERT ON cm_scopes BEGIN SELECT RAISE(ABORT, 's1b injected rollback'); END",
      );
      try {
        await assert.rejects(
          a.appendChain('c-a3', { id: 'a3', bytes: '{"v":3}', hash: 'ha3' }, { kind: 'absent', allocation: '0' }),
          /s1b injected rollback/,
        );
      } finally {
        k1.engine.db.exec('DROP TRIGGER s1b_abort_scope');
      }

      const readA = await a.journalRead('cons-a', 0, 10);
      assert.equal(readA.watermark, 2, 'rolled-back write must not emit a journal event');
      assert.equal((await a.readHead('c-a3')), null);

      const readB = await b.journalRead('cons-b', 0, 10);
      assert.equal(readB.watermark, 1, 'scope B has an independent watermark');

      poisonedEventId = readA.events[1]!.eventId;
      await a.journalMarkPoison('cons-a', poisonedEventId, 'bad-payload');
      assert.equal((await a.journalInspect('cons-a')).status, 'stalled');
      await expectCode(
        () => a.journalCheckpoint('cons-a', 0, 2, fenceA),
        'invalid-command',
        'cannot checkpoint past a stalled poison event',
      );
    } finally {
      k1.close();
    }

    // Reopen: poison state survives and enforces retry + redelivery before checkpoint
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-secret-2',
      durable: { journal: true, fences: true },
    });
    try {
      const a2 = k2.bindNew(grantA) as unknown as SqliteDurableBoundRuntime;
      const b2 = k2.bindNew(grantB) as unknown as SqliteDurableBoundRuntime;

      const stalled = await a2.journalInspect('cons-a');
      assert.equal(stalled.status, 'stalled', 'poison stall survives close and reopen');
      assert.equal(stalled.failedEvent, poisonedEventId);

      // Scope B continues unaffected
      assert.equal((await b2.journalRead('cons-b', 0, 10)).watermark, 1);

      await a2.journalRetry('cons-a', poisonedEventId, fenceA);
      await expectCode(
        () => a2.journalCheckpoint('cons-a', 0, 2, fenceA),
        'invalid-command',
        'must redeliver poisoned event before checkpointing past it',
      );
      const redelivered = await a2.journalRead('cons-a', 1, 10);
      assert.equal(redelivered.events[0]!.eventId, poisonedEventId);
      await a2.journalCheckpoint('cons-a', 0, 2, fenceA);
      const cleared = await a2.journalInspect('cons-a');
      assert.deepEqual(
        { cursor: cleared.cursor, status: cleared.status, failedEvent: cleared.failedEvent, lag: cleared.lag },
        { cursor: 2, status: 'running', failedEvent: null, lag: 0 },
      );
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('persists retention boundary, detects pruning and sequence gaps, requires resync, and blocks checkpoint until snapshot consumption completes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-journal-gap-'));
    const path = join(dir, 'live-journal-gap.db');
    const incarnation = 's1b-gap-inc-1';
    const scope = { tenantId: 't-gap', workspaceId: 'w-gap' };
    const grant = liveGrant({ token: 's1b-gap-1', scope, principalId: 'writer-gap' });

    let fence!: Awaited<ReturnType<SqliteDurableBoundRuntime['journalFence']>>;
    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-gap-secret',
      durable: { journal: true, fences: true },
    });
    try {
      const bound = k1.bindNew(grant) as unknown as SqliteDurableBoundRuntime;
      fence = await bound.journalFence();
      for (let i = 1; i <= 4; i++) {
        await bound.appendChain(
          `gap-chain-${i}`,
          { id: `r${i}`, bytes: `{"i":${i}}`, hash: `h-gap-${i}` },
          { kind: 'absent', allocation: '0' },
        );
      }
      // Consumer reads 1..3 (scanned = 3) without acknowledging (cursor = 0)
      const pre = await bound.journalRead('c-gap', 0, 3);
      assert.deepEqual(pre.events.map((e) => e.seq), [1, 2, 3]);

      // Prune 1..2 while unacknowledged -> retention boundary becomes 2
      assert.equal(k1.journal!.pruneDelivered(scope, 2), 2);
    } finally {
      k1.close();
    }

    // Reopen: retention boundary survives restart
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-gap-secret',
      durable: { journal: true, fences: true },
    });
    try {
      const bound2 = k2.bindNew(grant) as unknown as SqliteDurableBoundRuntime;

      // Reading from 0 across pruned interval MUST fail (never jump to [3, 4])
      await expectCode(
        () => bound2.journalRead('c-gap', 0, 10),
        'invalid-command',
        'replay across pruned interval must require resync',
      );
      await expectCode(
        () => bound2.journalRead('c-fresh', 0, 10),
        'invalid-command',
        'fresh consumer reading below persisted retention boundary must require resync',
      );

      // Cannot checkpoint across the missing interval before resync snapshot consumption completes
      await expectCode(
        () => bound2.journalCheckpoint('c-gap', 0, 4, fence),
        'invalid-command',
        'checkpoint must fail before resync snapshot consumption completes',
      );

      const snap = await bound2.journalResync('c-gap', fence);
      assert.equal(snap.journalSeq, 4);

      // Still cannot checkpoint after resync before consuming all snapshot pages!
      await expectCode(
        () => bound2.journalCheckpoint('c-gap', 0, 4, fence),
        'invalid-command',
        'checkpoint must fail when snapshot has not been consumed yet',
      );

      const page1 = await bound2.snapshotRead(snap.snapshotRoot, 0, 1, 'c-gap');
      assert.equal(page1.rows.length, 1);
      assert.notEqual(page1.next, null);
      await expectCode(
        () => bound2.journalCheckpoint('c-gap', 0, 4, fence),
        'invalid-command',
        'checkpoint must fail while snapshot consumption is incomplete',
      );

      // Consume remaining pages until next === null
      let cursor: number | null = page1.next;
      while (cursor !== null) {
        const nextPage = await bound2.snapshotRead(snap.snapshotRoot, cursor, 2, 'c-gap');
        cursor = nextPage.next;
      }

      // Now checkpoint succeeds and replay continues contiguously from 4!
      await bound2.journalCheckpoint('c-gap', 0, 4, fence);
      assert.equal((await bound2.journalInspect('c-gap')).cursor, 4);

      await bound2.appendChain(
        'gap-chain-5',
        { id: 'r5', bytes: '{"i":5}', hash: 'h-gap-5' },
        { kind: 'absent', allocation: '0' },
      );
      const after5 = await bound2.journalRead('c-gap', 4, 10);
      assert.deepEqual(after5.events.map((e) => e.seq), [5]);

      // Inject a mid-log sequence gap (delete seq 4) -> contiguous check detects missing seq
      k2.engine.db.prepare('DELETE FROM cm_journal_events WHERE seq = 4').run();
      await expectCode(
        () => bound2.journalRead('c-audit-gap', 2, 10),
        'invalid-command',
        'sequence gap in returned rows must be detected',
      );
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
