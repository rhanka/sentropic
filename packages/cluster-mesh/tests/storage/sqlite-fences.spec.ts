// S1b (plan/09, L3b-S): durable writer fences on real SQLite. Owner epoch,
// incarnation and lease survive reopen; a stale writer fails after a lock
// wait and at commit. The GUARD holds the two lane profiles behind their
// durable corpus. No mock: every case opens a real node:sqlite store file.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createSqliteKernel, sqliteProfileClaims, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import { pgProfileClaims } from '../../src/storage/postgres/profiles.js';
import type { DurableLanes } from '../../src/storage/sqlite/journal.js';
import { grantFor } from './authority-corpus.js';

const MODULE = 'engram-memory';
const INCARNATION = 's1b-fences-incarnation';
const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-fences' };
const LEASE = '2030-06-01T00:00:00.000Z';
const ROTATED_LEASE = '2031-01-01T00:00:00.000Z';

interface FenceShape {
  readonly fenceId: string;
  readonly epoch: string;
  readonly incarnation: string;
  readonly ownerId: string;
}

interface FenceBound {
  journalFence(): Promise<FenceShape>;
  appendChain(id: string, record: { id: string; bytes: string; hash: string }, expectation: { kind: 'absent'; allocation: string }): Promise<unknown>;
  readHead(id: string): Promise<string | null>;
  journalPause(consumer: string, fence: FenceShape): Promise<void>;
}

interface LaneReader {
  readDurableLanes?(scope: { tenantId: string; workspaceId: string }): DurableLanes | null;
}

const durableLanesOf = (kernel: SqliteKernel): DurableLanes | null =>
  (kernel.backend as unknown as LaneReader).readDurableLanes?.(SCOPE) ?? null;

const hasCode = (code: string) => (error: unknown): boolean => {
  assert.ok(error instanceof Error, `refusal is an Error: ${String(error)}`);
  assert.equal((error as { code?: string }).code, code);
  return true;
};

describe('S1b durable SQLite writer fences', () => {
  it('owner epoch incarnation and lease survive reopen and a stale writer fails after a lock wait and at commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-s1b-fences-'));
    const options = { path: join(dir, 'store.db'), moduleId: MODULE, cursorSecret: 's1b-secret', incarnation: INCARNATION };
    const grant = grantFor({
      moduleId: MODULE,
      token: 's1b-fence',
      scope: SCOPE,
      principalId: 'user-1',
      operations: ['read', 'write', 'maintain'],
      lifetime: { kind: 'lease', expiresAt: LEASE },
    });
    const first = createSqliteKernel(options);
    let lane: { fenceId: string; epoch: string };
    try {
      const bound = first.bindNew(grant) as unknown as FenceBound;
      const fence = await bound.journalFence();
      assert.equal(fence.incarnation, INCARNATION);
      lane = { fenceId: fence.fenceId, epoch: fence.epoch };
      first.rotateFence(SCOPE, { fenceId: fence.fenceId, epoch: '2' }, 'user-1', ROTATED_LEASE);
      first.provisionFence(SCOPE, 'user-2', { fenceId: 'lane-user-2', epoch: '1' }, LEASE);
      // One ordinary mutation flushes the lane store beside the scope state.
      await bound.appendChain('fence-seed', { id: 'f1', bytes: '{"n":1}', hash: 'hash-s1b-f1' }, { kind: 'absent', allocation: '0' });
    } finally {
      first.close();
    }
    const second = createSqliteKernel(options);
    try {
      const lanes = durableLanesOf(second);
      assert.ok(lanes, 'owner epoch, incarnation and lease survive close and reopen');
      assert.equal(lanes.incarnation, INCARNATION, 'the lane incarnation survives reopen');
      const rotated = lanes.fences.find((entry) => entry.fenceId === lane!.fenceId);
      assert.ok(rotated, 'the rotated fence lane survives reopen');
      assert.deepEqual(
        [rotated.value.epoch, rotated.ownerId, rotated.expiresAt],
        ['2', 'user-1', ROTATED_LEASE],
        'owner epoch and lease survive reopen',
      );
      const other = lanes.fences.find((entry) => entry.fenceId === 'lane-user-2');
      assert.equal(other?.expiresAt, LEASE, 'a second owner lease survives reopen');
      const { fenceLaneIsCurrent } = await import('../../src/storage/sqlite/fences.js');
      const now = new Date().toISOString();
      assert.ok(fenceLaneIsCurrent(rotated, { fenceId: lane!.fenceId, epoch: '2' }, 'user-1', now), 'the rotated lane is current');
      assert.ok(!fenceLaneIsCurrent(rotated, { fenceId: lane!.fenceId, epoch: '1' }, 'user-1', now), 'the pre-rotation epoch is stale');
      const bound = second.bindNew(grant) as unknown as FenceBound;
      const fresh = await bound.journalFence();
      assert.deepEqual(
        [fresh.fenceId, fresh.epoch, fresh.incarnation, fresh.ownerId],
        [lane!.fenceId, '2', INCARNATION, 'user-1'],
        'the reopened handle serves the same durable lane at the rotated epoch',
      );
      const stale: FenceShape = { fenceId: lane!.fenceId, epoch: '1', incarnation: INCARNATION, ownerId: 'user-1' };
      // Lock wait: while the single-writer lock is held, the stale writer is
      // refused at the lock before any fence effect lands.
      const release = second.backend.admit();
      await assert.rejects(bound.journalPause('c1', stale), hasCode('instance-busy'));
      release();
      // After the lock, the stale writer fails the fence gate inside the
      // admitted section.
      await assert.rejects(bound.journalPause('c1', stale), /writer fence is not current for this owner/);
      // At commit: supersede the owner epoch mid-persist; the flush
      // transaction re-verifies ownership inside BEGIN..COMMIT and rolls
      // back, leaving no partial write.
      const engine = second.engine;
      const original = engine.assertOwnership.bind(engine);
      let calls = 0;
      engine.assertOwnership = () => {
        calls += 1;
        if (calls === 3) engine.db.exec("UPDATE cm_ownership SET epoch = '999' WHERE id = 1");
        original();
      };
      await assert.rejects(
        bound.appendChain('fenced', { id: 'f2', bytes: '{"n":2}', hash: 'hash-s1b-f2' }, { kind: 'absent', allocation: '0' }),
        hasCode('terminal-loss'),
      );
      engine.assertOwnership = original;
    } finally {
      second.close();
    }
    const third = createSqliteKernel(options);
    try {
      const bound = third.bindNew(grant) as unknown as FenceBound;
      assert.equal(await bound.readHead('fenced'), null, 'the at-commit refusal left no partial persist');
      assert.equal(await bound.readHead('fence-seed'), 'hash-s1b-f1', 'earlier durable state is intact');
    } finally {
      third.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('scope-outbox-v1 and fenced-writers-v1 are advertised only after their durable corpus passes', async () => {
    // Pure gate: without durable lanes the two S1b profiles stay withheld.
    const withheld = sqliteProfileClaims(MODULE, true, false).map((claim) => claim.profile);
    assert.ok(!withheld.includes('scope-outbox-v1'), 'scope-outbox-v1 is withheld before the durable corpus passes');
    assert.ok(!withheld.includes('fenced-writers-v1'), 'fenced-writers-v1 is withheld before the durable corpus passes');
    const dir = mkdtempSync(join(tmpdir(), 'cm-sqlite-s1b-guard-'));
    const extended = createSqliteKernel({ path: join(dir, 'extended.db'), moduleId: MODULE, cursorSecret: 's1b-secret', incarnation: INCARNATION });
    const comments = createSqliteKernel({ path: join(dir, 'comments.db'), moduleId: 'comments', cursorSecret: 's1b-secret' });
    try {
      assert.equal(extended.backend.lanesDurable, true, 'the extended module runs durable lanes');
      assert.equal(comments.backend.lanesDurable, false, 'comments keeps its lot 1 durable subset');
      const full = extended.profiles(true).map((claim) => claim.profile);
      assert.ok(full.includes('scope-outbox-v1') && full.includes('fenced-writers-v1'), 'advertised once the durable corpus above passes on real SQLite');
      assert.ok(!extended.profiles(false).map((claim) => claim.profile).includes('scope-outbox-v1'), 'the resync gate still withholds the outbox');
      const withheldComments = comments.profiles(true).map((claim) => claim.profile);
      assert.ok(!withheldComments.includes('scope-outbox-v1') && !withheldComments.includes('fenced-writers-v1'), 'comments never advertises the lane profiles');
      const sqlite = new Map(sqliteProfileClaims(MODULE, true).map((claim) => [claim.profile as string, claim.digest]));
      const postgres = new Map(pgProfileClaims(MODULE, true).map((claim) => [claim.profile as string, claim.digest]));
      for (const profile of ['scope-outbox-v1', 'fenced-writers-v1']) {
        assert.ok(sqlite.has(profile) && postgres.has(profile), `${profile} is compared across backends`);
        assert.notEqual(sqlite.get(profile), postgres.get(profile), `${profile} keeps a sqlite-specific durable digest`);
      }
    } finally {
      extended.close();
      comments.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
