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
            k2.rotateFence(scope, { fenceId: 'lane-main', epoch: '2' }, 'owner-b', leaseExpiry);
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
});
