// Row 15 (S1b) — Durable writer fences on real SQLite.
// Plan/09 L3b-S named REDs & GUARD:
//   "owner epoch incarnation and lease survive reopen and a stale writer fails after a lock wait and at commit"
//   "scope-outbox-v1 and fenced-writers-v1 are advertised only after their durable corpus passes"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  createSqliteKernel,
  sqliteProfileClaims,
  type SqliteDurableBoundRuntime,
} from '../../src/storage/sqlite/index.js';
import { UnsupportedProfileError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';
import { expectCode } from './atomic-corpus.js';

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

describe('S1b durable SQLite writer fences', () => {
  it('owner epoch incarnation and lease survive reopen and a stale writer fails after a lock wait and at commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-fences-'));
    const path = join(dir, 'live-fences.db');
    const incarnation = 's1b-fence-inc-1';
    const scope = { tenantId: 'tenant-f', workspaceId: 'ws-f' };
    let nowMs = Date.parse('2026-12-16T01:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const leaseExpiry = new Date(nowMs + 60_000).toISOString();

    const grantA = liveGrant({ token: 's1b-fa', scope, principalId: 'owner-a' });
    const grantB = liveGrant({ token: 's1b-fb', scope, principalId: 'owner-b' });

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-fence-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });
    try {
      k1.provisionFence(scope, 'owner-a', { fenceId: 'lane-main', epoch: '1' }, leaseExpiry);
      const boundA = k1.bindNew(grantA) as unknown as SqliteDurableBoundRuntime;

      await boundA.commitAtomic(
        {
          guards: [],
          records: [],
          appends: [
            {
              chainId: 'fenced-chain',
              record: { id: 'f1', bytes: '{"v":1}', hash: 'hf1' },
              expectation: { kind: 'absent', allocation: '0' },
            },
          ],
          updates: [],
          relationships: [],
          barriers: [],
          purgeIntents: [],
          indexWrites: [],
        },
        { fence: { fenceId: 'lane-main', epoch: '1' } },
      );
      assert.equal(await boundA.readHead('fenced-chain'), 'hf1');
    } finally {
      k1.close();
    }

    // Reopen: owner, epoch, incarnation, and lease must survive!
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-fence-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });
    try {
      const boundA2 = k2.bindNew(grantA) as unknown as SqliteDurableBoundRuntime;
      const boundB2 = k2.bindNew(grantB) as unknown as SqliteDurableBoundRuntime;

      const durableFence = k2.fences!.inspectFence(scope, 'lane-main');
      assert.ok(durableFence, 'fence row must survive reopen');
      assert.equal(durableFence.ownerId, 'owner-a');
      assert.equal(durableFence.epoch, '1');
      assert.equal(durableFence.incarnation, incarnation);
      assert.equal(durableFence.expiresAt, leaseExpiry);

      // Foreign owner cannot use owner-a's lane
      await expectCode(
        () =>
          boundB2.commitAtomic(
            {
              guards: [],
              records: [],
              appends: [
                {
                  chainId: 'fenced-chain',
                  record: { id: 'fb', bytes: '{"v":2}', hash: 'hfb' },
                  expectation: { kind: 'head', hash: 'hf1' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
            },
            { fence: { fenceId: 'lane-main', epoch: '1' } },
          ),
        'denied',
        'foreign owner must be refused on owner-a fence lane',
      );

      // Post-lock-wait stale writer check:
      // Holder 1 holds the coordinated scope lock while Writer 2 (owner-a, epoch 1) queues behind it.
      // Before Holder 1 finishes, the fence rotates to epoch 2 for owner-b (outside Holder 1's lane).
      // Writer 2 wakes up after the lock wait and MUST fail without running its mutation.
      k2.provisionFence(scope, 'holder-1', { fenceId: 'lane-holder', epoch: '1' }, leaseExpiry);
      let staleBodyRan = false;
      let releaseHolder!: () => void;
      const holderReady = new Promise<void>((resolve) => {
        void k2.fences!.withFencedWrite(
          scope,
          'holder-1',
          { fenceId: 'lane-holder', epoch: '1' },
          incarnation,
          async () => {
            resolve();
            await new Promise<void>((done) => {
              releaseHolder = done;
            });
            // Explicit in-transaction composition by the holder (the sync kernel lane would be busy-refused here)
            k2.fences!.rotateFence(scope, { fenceId: 'lane-main', epoch: '2' }, incarnation, 'owner-b', leaseExpiry, true);
          },
        );
      });
      await holderReady;

      const queuedStale = k2.fences!.withFencedWrite(
        scope,
        'owner-a',
        { fenceId: 'lane-main', epoch: '1' },
        incarnation,
        async () => {
          staleBodyRan = true;
        },
      );
      releaseHolder();
      await expectCode(
        () => queuedStale,
        'denied',
        'stale writer queued behind lock wait must fail after lock acquisition',
      );
      assert.equal(staleBodyRan, false, 'stale writer must not execute mutation after lock wait');

      // Commit-time stale writer check:
      // Writer B (epoch 2) writes inside BEGIN IMMEDIATE, then its fence is superseded to epoch 3
      // before COMMIT -> the final commit check rolls back the write and throws denied!
      k2.engine.db.exec('CREATE TABLE IF NOT EXISTS cm_s1b_probe(id TEXT PRIMARY KEY)');
      await expectCode(
        () =>
          k2.fences!.withFencedWrite(
            scope,
            'owner-b',
            { fenceId: 'lane-main', epoch: '2' },
            incarnation,
            async () => {
              k2.engine.db.prepare('INSERT INTO cm_s1b_probe(id) VALUES(?)').run('must-rollback');
              // Simulate mid-flight rotation before COMMIT check
              k2.engine.db
                .prepare('UPDATE cm_writer_fences SET epoch = ? WHERE fence_id = ?')
                .run('3', 'lane-main');
            },
          ),
        'denied',
        'writer superseded before COMMIT must fail at commit check',
      );
      const probeCount = (k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_s1b_probe').get() as { c: number }).c;
      assert.equal(probeCount, 0, 'commit-time fence refusal must roll back the SQLite transaction');
      // Advance to epoch 3 cleanly for the remaining commit checks (rollback restored epoch 2)
      k2.rotateFence(scope, { fenceId: 'lane-main', epoch: '3' }, 'owner-b', leaseExpiry);

      // Epoch 3 (current) succeeds before lease expiry, then fails after lease expires
      await boundB2.commitAtomic(
        {
          guards: [],
          records: [],
          appends: [
            {
              chainId: 'fenced-chain',
              record: { id: 'f2', bytes: '{"v":2}', hash: 'hf2' },
              expectation: { kind: 'head', hash: 'hf1' },
            },
          ],
          updates: [],
          relationships: [],
          barriers: [],
          purgeIntents: [],
          indexWrites: [],
        },
        { fence: { fenceId: 'lane-main', epoch: '3' } },
      );
      assert.equal(await boundA2.readHead('fenced-chain'), 'hf2');

      // Advance host clock past lease expiry -> fence must fail even with matching epoch & owner
      nowMs += 60_000;
      await expectCode(
        () =>
          boundB2.commitAtomic(
            {
              guards: [],
              records: [],
              appends: [
                {
                  chainId: 'fenced-chain',
                  record: { id: 'f3', bytes: '{"v":3}', hash: 'hf3' },
                  expectation: { kind: 'head', hash: 'hf2' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
            },
            { fence: { fenceId: 'lane-main', epoch: '3' } },
          ),
        'denied',
        'expired lease must be refused',
      );
      assert.equal(await boundA2.readHead('fenced-chain'), 'hf2', 'refused commit left chain unchanged');
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('scope-outbox-v1 and fenced-writers-v1 are advertised only after their durable corpus passes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-guard-'));
    const plainPath = join(dir, 'plain.db');
    const durablePath = join(dir, 'durable.db');

    const plain = createSqliteKernel({
      path: plainPath,
      moduleId: 'engram-live',
      incarnation: 's1b-guard-plain',
      cursorSecret: 's1b-guard-secret',
    });
    const durable = createSqliteKernel({
      path: durablePath,
      moduleId: 'engram-live',
      incarnation: 's1b-guard-durable',
      cursorSecret: 's1b-guard-secret',
      durable: { journal: true, fences: true },
    });

    try {
      // Plain engram-live kernel without durable qualification withholds both profiles
      const plainProfiles = plain.profiles(true).map((c) => c.profile);
      assert.ok(!plainProfiles.includes('scope-outbox-v1'), 'plain kernel must withhold scope-outbox-v1');
      assert.ok(!plainProfiles.includes('fenced-writers-v1'), 'plain kernel must withhold fenced-writers-v1');
      const plainBound = plain.bindNew(liveGrant({ token: 'g-plain' })) as unknown as SqliteDurableBoundRuntime;
      assert.throws(() => plainBound.capability('scope-outbox-v1'), UnsupportedProfileError);
      assert.throws(() => plainBound.capability('fenced-writers-v1'), UnsupportedProfileError);

      // Durable S1b kernel advertises both with durable claim digests distinct from session-local digests
      const durableFull = durable.profiles(true);
      const durableNames = durableFull.map((c) => c.profile);
      assert.ok(durableNames.includes('scope-outbox-v1'), 'durable kernel advertises scope-outbox-v1');
      assert.ok(durableNames.includes('fenced-writers-v1'), 'durable kernel advertises fenced-writers-v1');
      assert.ok(
        !durable.profiles(false).some((c) => c.profile === 'scope-outbox-v1'),
        'scope-outbox-v1 withheld when resync is false',
      );

      // Durable digests diverge from session-local Row 18 digests
      const sessionClaims = new Map(sqliteProfileClaims('session-db', true).map((c) => [c.profile, c.digest]));
      for (const profile of ['scope-outbox-v1', 'fenced-writers-v1'] as const) {
        const durableClaim = durableFull.find((c) => c.profile === profile)!;
        assert.notEqual(
          durableClaim.digest,
          sessionClaims.get(profile),
          `durable ${profile} digest must differ from session-local claim`,
        );
      }

      // Bound handle capability negotiation matches kernel profiles
      const durableBound = durable.bindNew(liveGrant({ token: 'g-durable' })) as unknown as SqliteDurableBoundRuntime;
      assert.equal(
        durableBound.capability('scope-outbox-v1').digest,
        durableFull.find((c) => c.profile === 'scope-outbox-v1')!.digest,
      );
      assert.equal(
        durableBound.capability('fenced-writers-v1').digest,
        durableFull.find((c) => c.profile === 'fenced-writers-v1')!.digest,
      );
    } finally {
      plain.close();
      durable.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('revalidates writer fence and authority inside the SQLite flush transaction on lease expiry, rotation, and revocation through the production facade', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-flush-fence-'));
    const path = join(dir, 'flush-fence.db');
    const incarnation = 's1b-flush-inc-1';
    const scope = { tenantId: 'tenant-ff', workspaceId: 'ws-ff' };
    let nowMs = Date.parse('2026-12-16T01:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const leaseExpiry = new Date(nowMs + 30_000).toISOString();
    const grant = liveGrant({ token: 's1b-ff-1', scope, principalId: 'writer-ff' });

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-ff-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });
    try {
      k1.provisionFence(scope, 'writer-ff', { fenceId: 'lane-ff', epoch: '1' }, leaseExpiry);
      const bound = k1.bindNew(grant) as unknown as SqliteDurableBoundRuntime;

      // Seed initial chain so UPDATE triggers fire on subsequent flushes too
      await bound.commitAtomic(
        {
          guards: [],
          records: [],
          appends: [
            {
              chainId: 'ff-chain',
              record: { id: 'ff0', bytes: '{"v":0}', hash: 'h-ff0' },
              expectation: { kind: 'absent', allocation: '0' },
            },
          ],
          updates: [],
          relationships: [],
          barriers: [],
          purgeIntents: [],
          indexWrites: [],
        },
        { fence: { fenceId: 'lane-ff', epoch: '1' } },
      );

      // 1. Lease expiry between coordinator preparation and SQLite COMMIT
      let mode: 'none' | 'expire' | 'rotate' | 'revoke' = 'expire';
      k1.engine.db.function('s1b_flush_fault', () => {
        if (mode === 'expire') {
          nowMs += 60_000;
          mode = 'none';
        } else if (mode === 'rotate') {
          k1.engine.db.prepare("UPDATE cm_writer_fences SET epoch = '2' WHERE fence_id = 'lane-ff'").run();
          mode = 'none';
        } else if (mode === 'revoke') {
          k1.revoke(grant.token);
          mode = 'none';
        }
        return 0;
      });
      k1.engine.db.exec('CREATE TRIGGER s1b_flush_probe BEFORE UPDATE ON cm_scopes BEGIN SELECT s1b_flush_fault(); END');

      await expectCode(
        () =>
          bound.commitAtomic(
            {
              guards: [],
              records: [],
              appends: [
                {
                  chainId: 'ff-chain',
                  record: { id: 'ff-exp', bytes: '{"v":1}', hash: 'h-ff-exp' },
                  expectation: { kind: 'head', hash: 'h-ff0' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
            },
            { fence: { fenceId: 'lane-ff', epoch: '1' } },
          ),
        'denied',
        'lease expiry before SQLite COMMIT must abort and roll back commitAtomic',
      );
      assert.equal(await bound.readHead('ff-chain'), 'h-ff0', 'expired commit must roll back in-memory state');

      // Reset clock and extend lease for rotation test via transact()
      nowMs = Date.parse('2026-12-16T01:30:00.000Z');
      mode = 'rotate';
      await expectCode(
        () =>
          bound.transact({ fence: { fenceId: 'lane-ff', epoch: '1' } }, async (tx) => {
            await tx.apply({
              guards: [],
              records: [],
              appends: [
                {
                  chainId: 'ff-chain',
                  record: { id: 'ff-rot', bytes: '{"v":2}', hash: 'h-ff-rot' },
                  expectation: { kind: 'head', hash: 'h-ff0' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
            });
          }),
        'denied',
        'fence rotation before SQLite COMMIT must abort and roll back transact',
      );
      assert.equal(await bound.readHead('ff-chain'), 'h-ff0', 'rotated commit must roll back in-memory state');
      assert.equal(k1.fences!.inspectFence(scope, 'lane-ff')?.epoch, '1', 'SQLite rollback restored pre-tx epoch');

      // 3. Grant revocation between coordinator preparation and SQLite COMMIT
      mode = 'revoke';
      await expectCode(
        () =>
          bound.commitAtomic(
            {
              guards: [],
              records: [],
              appends: [
                {
                  chainId: 'ff-chain',
                  record: { id: 'ff-rev', bytes: '{"v":3}', hash: 'h-ff-rev' },
                  expectation: { kind: 'head', hash: 'h-ff0' },
                },
              ],
              updates: [],
              relationships: [],
              barriers: [],
              purgeIntents: [],
              indexWrites: [],
            },
            { fence: { fenceId: 'lane-ff', epoch: '1' } },
          ),
        'denied',
        'grant revocation before SQLite COMMIT must abort and roll back commitAtomic',
      );
    } finally {
      try { k1.engine.db.exec('DROP TRIGGER IF EXISTS s1b_flush_probe'); } catch { /* ignore */ }
      k1.close();
    }

    // Reopen and verify none of the rejected commits leaked to disk
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-ff-secret',
      now: clock,
      durable: { journal: true, fences: true },
    });
    try {
      const bound2 = k2.bindNew(liveGrant({ token: 's1b-ff-2', scope, principalId: 'writer-ff' })) as unknown as SqliteDurableBoundRuntime;
      assert.equal(await bound2.readHead('ff-chain'), 'h-ff0', 'rejected flushes never persisted to SQLite');
      assert.equal((await bound2.journalRead('c-ff', 0, 10)).watermark, 1, 'journal watermark remained 1');
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('uses transaction-local nesting so independent fence rotations cannot join another transaction and disappear on rollback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s1b-txlocal-'));
    const path = join(dir, 'txlocal.db');
    const incarnation = 's1b-txlocal-inc-1';
    const scope = { tenantId: 't-txl', workspaceId: 'w-txl' };
    const grant = liveGrant({ token: 'g-txl', scope, principalId: 'owner-txl' });

    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's1b-txl-secret',
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      assert.ok(k.scheduler, 'durable kernel exposes unified writer scheduler');
      k.provisionFence(scope, 'owner-txl', { fenceId: 'lane-a', epoch: '1' });
      k.provisionFence(scope, 'owner-txl', { fenceId: 'lane-b', epoch: '1' });

      let enteredWork!: () => void;
      const workEntered = new Promise<void>((r) => {
        enteredWork = r;
      });
      let releaseWork!: () => void;
      const workGate = new Promise<void>((r) => {
        releaseWork = r;
      });

      let inContextSyncBusy = false;
      const failingWrite = k.fences!.withFencedWrite(
        scope,
        'owner-txl',
        { fenceId: 'lane-a', epoch: '1' },
        incarnation,
        async () => {
          enteredWork();
          // Contract: a synchronous fence lane issued INSIDE a fenced
          // transaction is busy-refused; it never silently joins via
          // SAVEPOINT and vanishes on rollback.
          try {
            k.rotateFence(scope, { fenceId: 'lane-b', epoch: '2' });
          } catch {
            inContextSyncBusy = true;
          }
          await workGate;
          throw new Error('injected-fenced-write-failure');
        },
      );

      await workEntered;
      assert.equal(inContextSyncBusy, true, 'in-context sync rotation must be busy-refused, not savepoint-joined');

      // Contract: independent synchronous lanes are busy-refused while a
      // scheduled transaction is parked; they never join it either.
      assert.throws(
        () => k.rotateFence(scope, { fenceId: 'lane-b', epoch: '2' }),
        /busy|cannot start a transaction/i,
        'sync rotation during a parked fenced write must be busy-refused, not joined',
      );
      assert.throws(
        () => k.provisionFence(scope, 'owner-txl', { fenceId: 'lane-c', epoch: '1' }),
        /busy|cannot start a transaction/i,
        'sync provision during a parked fenced write must be busy-refused, not joined',
      );

      // The scheduled fence lanes serialize behind the parked writer instead of refusing.
      let scheduledSettled = false;
      const scheduledRotate = k.rotateFenceScheduled(scope, { fenceId: 'lane-b', epoch: '2' }).then((row) => {
        scheduledSettled = true;
        return row;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(scheduledSettled, false, 'scheduled rotation waits for the parked writer instead of colliding');

      releaseWork();
      await assert.rejects(() => failingWrite, /injected-fenced-write-failure/);
      const rotated = await scheduledRotate;
      assert.equal(
        k.fences!.inspectFence(scope, 'lane-b')?.epoch,
        '2',
        'scheduled rotation must never disappear on the parked write rollback',
      );
      assert.ok(rotated);

      // Now test independent rotation during generation commit authority await (no SQLite tx held across await):
      const b = k.bindNew(grant) as unknown as ScopedRuntime;
      const g = b.generationsExact(
        (await import('../../src/storage/profiles.js')).GENERATION_FAMILY_CATALOGUE.find(
          (c) => c.profile === 'generations-v1',
        )!,
      );
      let enteredAuth!: () => void;
      const authEntered = new Promise<void>((r) => {
        enteredAuth = r;
      });
      let releaseAuth!: () => void;
      const authGate = new Promise<void>((r) => {
        releaseAuth = r;
      });

      const failedGenBegin = k.generations!.beginGeneration(
        {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'write',
          fence: null,
          descriptorDigest: null,
          kernelClock: () => new Date().toISOString(),
          assertCommitAuthority: async () => {
            enteredAuth();
            await authGate;
            throw new Error('injected-authority-failure');
          },
        },
        'v-txl',
        {},
      );
      await authEntered;
      // Independent rotation while generation commit is awaiting authority must succeed without tx collision!
      k.rotateFence(scope, { fenceId: 'lane-b', epoch: '3' });
      releaseAuth();
      await assert.rejects(() => failedGenBegin, /injected-authority-failure/);
      assert.equal(k.fences!.inspectFence(scope, 'lane-b')?.epoch, '3', 'independent rotation survives failed generation write');
      // Suppress unused warning on g
      assert.ok(g);
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
