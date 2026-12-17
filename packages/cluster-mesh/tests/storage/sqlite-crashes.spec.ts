// Row 17 (S3) — Crash-window hardening across staging, sealing, publication and
// disposal + in-transaction §4.3 revocation/barrier/fence race proofs on real SQLite.
// Plan/09 L3b-S named RED:
//   "every staging sealing publication and disposal crash window recovers to the previous complete generation with pending work rescheduled"

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { GENERATION_FAMILY_CATALOGUE, type GenerationFamilyClaim } from '../../src/storage/profiles.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import { createSqliteKernel } from '../../src/storage/sqlite/index.js';
import { StorageDeniedError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';

const GEN_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')! as GenerationFamilyClaim;
const LEASE_V2_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v2')! as GenerationFamilyClaim;

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

const killOwnerAndClose = (kernel: ReturnType<typeof createSqliteKernel>): void => {
  process.kill(kernel.engine.receipt.ownerPid, 'SIGKILL');
  try {
    kernel.close();
  } catch {
    /* terminal-loss after SIGKILL */
  }
};

describe('S3 SQLite crash-window hardening and in-transaction §4.3 ordering', () => {
  it('every staging sealing publication and disposal crash window recovers to the previous complete generation with pending work rescheduled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-crashes-'));
    const path = join(dir, 'crash-windows.db');
    const incarnation = 's3-crash-inc-1';
    const scope = { tenantId: 't-crash', workspaceId: 'w-crash' };
    const grant = liveGrant({ token: 'g-crash-all', scope });
    const nowMs = Date.parse('2026-12-16T07:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    const openKernel = () =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        incarnation,
        cursorSecret: 's3-crash-secret',
        now: clock,
        durable: { journal: true, fences: true, generations: true, lifecycle: true },
      });

    // Seed complete G1
    let g1Id = '';
    const k0 = openKernel();
    try {
      const g = (k0.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      const h1 = await g.begin('repo:w');
      await g.stage(h1, { records: { 'ref:main': 'c1', 'commit:c1': 'v1' } });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: 'G1-complete' });
      g1Id = h1.generation;
    } finally {
      k0.close();
    }

    // ---- Window 1: Crash during STAGING ----
    let stagingHandle!: Awaited<ReturnType<ReturnType<ScopedRuntime['generationsExact']>['begin']>>;
    const kStage = openKernel();
    try {
      const g = (kStage.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      stagingHandle = await g.begin('repo:w');
      await g.stage(stagingHandle, { records: { 'ref:main': 'c2', 'commit:c2': 'v2' } });
      kStage.purge!.recordProgress(scope, { operationKey: 'win-staging', status: 'pending', cursor: stagingHandle.generation });
      killOwnerAndClose(kStage);
    } catch {
      killOwnerAndClose(kStage);
    }

    const kStageRec = openKernel();
    try {
      const g = (kStageRec.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      assert.deepEqual(await g.pointer('repo:w'), { generation: g1Id, version: 1, metadata: 'G1-complete' });
      assert.equal(await g.readRecord('repo:w', 'ref:main'), 'c1', 'staging crash keeps G1 active');
      assert.equal(await g.readRecord('repo:w', 'commit:c2'), null, 'staging generation stays invisible');
      assert.equal(await g.state('repo:w', stagingHandle.generation), 'staging');
      const pending = kStageRec.purge!.listPendingProgress(scope);
      assert.ok(pending.some((p) => p.operationKey === 'win-staging'), 'pending staging work is rescheduled on restart');

      // ---- Window 2: Crash mid-SEALING (1 of 2 entries sealed) ----
      const partialSeal = await g.sealStep(stagingHandle, 1);
      assert.equal(partialSeal.state, 'sealing');
      assert.equal(partialSeal.remaining, 1);
      kStageRec.purge!.recordProgress(scope, { operationKey: 'win-sealing', status: 'pending', cursor: stagingHandle.generation });
      killOwnerAndClose(kStageRec);
    } catch (error) {
      killOwnerAndClose(kStageRec);
      throw error;
    }

    const kSealRec = openKernel();
    try {
      const g = (kSealRec.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      assert.deepEqual(await g.pointer('repo:w'), { generation: g1Id, version: 1, metadata: 'G1-complete' });
      assert.equal(await g.readRecord('repo:w', 'ref:main'), 'c1', 'sealing crash keeps G1 active');
      assert.equal(await g.state('repo:w', stagingHandle.generation), 'sealing');
      assert.ok(kSealRec.purge!.listPendingProgress(scope).some((p) => p.operationKey === 'win-sealing'));

      // Complete sealing -> ---- Window 3: Crash during PUBLICATION ----
      const finishedSeal = await g.sealStep(stagingHandle, 10);
      assert.equal(finishedSeal.state, 'sealed');
      kSealRec.purge!.recordProgress(scope, { operationKey: 'win-publish', status: 'pending', cursor: stagingHandle.generation });
      kSealRec.generations!.failNextCommit();
      await assert.rejects(() => g.publish(stagingHandle, { metadata: 'G2-interrupted' }));
      killOwnerAndClose(kSealRec);
    } catch (error) {
      killOwnerAndClose(kSealRec);
      throw error;
    }

    const kPubRec = openKernel();
    let g2Id = '';
    try {
      const g = (kPubRec.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      assert.deepEqual(await g.pointer('repo:w'), { generation: g1Id, version: 1, metadata: 'G1-complete' });
      assert.equal(await g.readRecord('repo:w', 'ref:main'), 'c1', 'publication crash keeps G1 active');
      assert.equal(await g.state('repo:w', stagingHandle.generation), 'sealed');
      assert.ok(kPubRec.purge!.listPendingProgress(scope).some((p) => p.operationKey === 'win-publish'));

      // Rescheduled publication now succeeds -> G2 becomes active, G1 superseded
      const receipt = await g.publish(stagingHandle, { metadata: 'G2-complete' });
      assert.equal(receipt.pointerVersion, 2);
      g2Id = stagingHandle.generation;

      // ---- Window 4: Mid-execution SIGKILL crash during DISPOSAL ----
      kPubRec.purge!.createPurgeJob(scope, 'win-disposal-g1', 'repo:w', 'committed');
      kPubRec.purge!.recordProgress(scope, { operationKey: 'win-disposal', status: 'pending', cursor: g1Id });
      kPubRec.purge!.setPhaseHook((phase) => {
        if (phase === 'erasing_data') {
          killOwnerAndClose(kPubRec);
        }
      });
      await assert.rejects(() =>
        kPubRec.purge!.executePhysicalDisposal({
          scope,
          intentId: 'win-disposal-g1',
          moduleId: 'engram-live',
          storeIncarnation: incarnation,
          targetViews: ['repo:w'],
          targetChains: [],
          privacy: 'committed',
          mandatoryOnly: true,
          generations: kPubRec.generations!,
          backend: kPubRec.backend,
          ctx: {
            moduleId: 'engram-live',
            scope,
            storeIncarnation: incarnation,
            requiredOperation: 'maintain',
            fence: null,
            descriptorDigest: null,
            kernelClock: clock,
            assertCommitAuthority: async () => undefined,
          },
        }),
      );
    } catch (error) {
      killOwnerAndClose(kPubRec);
      throw error;
    }

    const kDispRec = openKernel();
    try {
      const g = (kDispRec.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      assert.deepEqual(await g.pointer('repo:w'), { generation: g2Id, version: 2, metadata: 'G2-complete' });
      assert.equal(await g.readRecord('repo:w', 'ref:main'), 'c2', 'disposal crash keeps G2 active and intact');
      assert.ok(kDispRec.purge!.listPendingProgress(scope).some((p) => p.operationKey === 'win-disposal'));

      const pendingJob = kDispRec.purge!.inspectPurgeJob(scope, 'win-disposal-g1');
      assert.ok(pendingJob && pendingJob.state !== 'complete', 'interrupted mid-disposal job survives crash without premature completion');

      const completed = await kDispRec.purge!.executePhysicalDisposal({
        scope,
        intentId: 'win-disposal-g1',
        moduleId: 'engram-live',
        storeIncarnation: incarnation,
        targetViews: ['repo:w'],
        targetChains: [],
        privacy: 'committed',
        mandatoryOnly: true,
        generations: kDispRec.generations!,
        backend: kDispRec.backend,
        ctx: {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'maintain',
          fence: null,
          descriptorDigest: null,
          kernelClock: clock,
          assertCommitAuthority: async () => undefined,
        },
      });
      assert.equal(completed.state, 'complete');
      assert.equal(await g.state('repo:w', g1Id), null, 'superseded G1 physically disposed after recovery');
      assert.equal(await g.readRecord('repo:w', 'ref:main'), 'c2', 'active G2 stays completely readable');
    } finally {
      kDispRec.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('enforces in-transaction §4.3 revocation, barrier activation, and maintenance-fence changes under concurrency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-races-'));
    const path = join(dir, 'races.db');
    const incarnation = 's3-race-inc-1';
    const scope = { tenantId: 't-race', workspaceId: 'w-race' };
    const grant = liveGrant({ token: 'g-race-1', scope });
    let nowMs = Date.parse('2026-12-16T08:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    let currentMaintFence: { fenceId: string; epoch: string } | null = { fenceId: 'maint-race', epoch: '1' };

    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-race-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
      generation: {
        fencing: 'required',
        maintenance: {
          maintenanceFence: () => currentMaintFence,
        },
      },
    });
    try {
      kernel.provisionFence(scope, grant.principalId, { fenceId: 'writer-race', epoch: '1' });
      const b = kernel.bindNew(grant) as unknown as ScopedRuntime;
      const g = b.generationsExact(GEN_V1_CLAIM);
      const v2 = b.leasedSnapshotsV2(LEASE_V2_CLAIM);
      const creds = { fence: { fenceId: 'writer-race', epoch: '1' } };

      const h1 = await g.begin('v-race', {}, creds);
      await g.stage(h1, { records: { k: 'v1' } }, creds);
      await g.sealStep(h1, 10, creds);
      await g.publish(h1, { metadata: 'G1' }, creds);
      const pin = await v2.pin(['v-race'], 60_000);

      // 1. Barrier activated while writer holds sealed generation -> publish fails inside tx with reason undefined
      const h2 = await g.begin('v-race', {}, creds);
      await g.stage(h2, { records: { k: 'v2' } }, creds);
      await g.sealStep(h2, 10, creds);

      kernel.barriers!.activateBarrier(scope, 'v-race', 'race-barrier');
      await assert.rejects(
        () => g.publish(h2, { metadata: 'G2-blocked' }, creds),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'barrier blocks publish with reason undefined',
      );
      await assert.rejects(
        () => v2.readPinned(pin, 'v-race', 'k'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'barrier blocks v2 readPinned with reason undefined',
      );
      kernel.barriers!.clearBarrier(scope, 'v-race');

      // 2. Maintenance fence revoked (returns null) -> dispose fails with denied/undefined
      currentMaintFence = null;
      await assert.rejects(
        () => g.dispose('v-race'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'unavailable maintenance fence denies dispose',
      );
      currentMaintFence = { fenceId: 'maint-race', epoch: '1' };

      // 3. Writer fence rotated -> publish with stale epoch 1 fails with denied/undefined
      kernel.rotateFence(scope, { fenceId: 'writer-race', epoch: '2' });
      await assert.rejects(
        () => g.publish(h2, { metadata: 'G2-stale-fence' }, creds),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'rotated durable fence blocks publish with stale epoch',
      );

      // Publish succeeds with fresh epoch 2
      await g.publish(h2, { metadata: 'G2-fresh' }, { fence: { fenceId: 'writer-race', epoch: '2' } });
      assert.equal(await g.readRecord('v-race', 'k'), 'v2');

      // 4. Grant revoked -> readPinned & reopen fail with denied/undefined even if pin is expired
      nowMs += 60_000;
      kernel.revoke(grant.token);
      await assert.rejects(
        () => v2.readPinned(pin, 'v-race', 'k'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'revoked grant beats v2 expired reason',
      );
      await assert.rejects(
        () => v2.pin(['v-race'], 60_000, { reopenBoundary: pin.boundaryToken }),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'revoked grant denies v2 reopening',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('exercises concurrent §16.1 authority, barrier, fence, and pin races with deterministic latch synchronization', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-sync-races-'));
    const path = join(dir, 'sync-races.db');
    const incarnation = 's3-sync-race-inc-1';
    const scope = { tenantId: 't-sync', workspaceId: 'w-sync' };
    const clock = () => '2026-12-16T09:00:00.000Z';

    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's3-sync-race-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
      generation: {
        fencing: 'required',
        maintenance: {
          maintenanceFence: () => ({ fenceId: 'maint-sync', epoch: '1' }),
        },
      },
    });

    const pauseScheduler = async (action: () => Promise<void> | void) => {
      let release!: () => void;
      const entered = new Promise<void>((resolve) => {
        void kernel.scheduler!.schedule('hot', async () => {
          resolve();
          await new Promise<void>((done) => {
            release = done;
          });
        });
      });
      await entered;
      try {
        await action();
      } finally {
        release();
      }
    };

    try {
      const grantA = liveGrant({ token: 'g-sync-A', scope });
      const grantB = liveGrant({ token: 'g-sync-B', scope });
      kernel.provisionFence(scope, grantA.principalId, { fenceId: 'w-sync', epoch: '1' });
      const bA = kernel.bindNew(grantA) as unknown as ScopedRuntime;
      const bB = kernel.bindNew(grantB) as unknown as ScopedRuntime;
      const gA = bA.generationsExact(GEN_V1_CLAIM);
      const gB = bB.generationsExact(GEN_V1_CLAIM);
      const v2B = bB.leasedSnapshotsV2(LEASE_V2_CLAIM);
      const f1 = { fenceId: 'w-sync', epoch: '1' };

      const g0 = await gA.begin('v-sync', {}, { fence: f1 });
      await gA.stage(g0, { records: { k: 'v0' } }, { fence: f1 });
      await gA.sealStep(g0, 5, { fence: f1 });
      await gA.publish(g0, { metadata: 'G0' }, { fence: f1 });

      // 1. Concurrent authority revocation race
      const hRev = await gA.begin('v-sync', {}, { fence: f1 });
      await gA.stage(hRev, { records: { k: 'v-revoked' } }, { fence: f1 });
      await gA.sealStep(hRev, 5, { fence: f1 });

      let pubRevPromise!: Promise<unknown>;
      await pauseScheduler(() => {
        pubRevPromise = gA.publish(hRev, { metadata: 'revoked-in-flight' }, { fence: f1 });
        kernel.revoke(grantA.token);
      });
      await assert.rejects(
        () => pubRevPromise,
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'concurrent grant revocation rejects in-flight publish at critical section',
      );
      assert.equal(await gB.readRecord('v-sync', 'k'), 'v0');

      // 2. Concurrent barrier activation race
      const hBar = await gB.begin('v-sync', {}, { fence: f1 });
      await gB.stage(hBar, { records: { k: 'v-bar' } }, { fence: f1 });
      await gB.sealStep(hBar, 5, { fence: f1 });

      let pubBarPromise!: Promise<unknown>;
      await pauseScheduler(() => {
        pubBarPromise = gB.publish(hBar, { metadata: 'barrier-in-flight' }, { fence: f1 });
        kernel.barriers!.activateBarrier(scope, 'v-sync', 'conc-sync-barrier');
      });
      await assert.rejects(
        () => pubBarPromise,
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'concurrent barrier activation rejects in-flight publish at critical section',
      );
      kernel.barriers!.clearBarrier(scope, 'v-sync');
      assert.equal(await gB.readRecord('v-sync', 'k'), 'v0');

      // 3. Concurrent fence rotation race
      let pubFencePromise!: Promise<unknown>;
      await pauseScheduler(() => {
        pubFencePromise = gB.publish(hBar, { metadata: 'fence-in-flight' }, { fence: f1 });
        kernel.rotateFence(scope, { fenceId: 'w-sync', epoch: '2' });
      });
      await assert.rejects(
        () => pubFencePromise,
        (error: unknown) => error instanceof StorageDeniedError && error.reason === undefined,
        'concurrent fence rotation rejects stale epoch in-flight publish at critical section',
      );
      assert.equal(await gB.readRecord('v-sync', 'k'), 'v0');

      // 4. Concurrent pin acquisition vs dispose / mandatory disposal race
      const f2 = { fenceId: 'w-sync', epoch: '2' };
      await gB.publish(hBar, { metadata: 'G1' }, { fence: f2 });
      const livePin = await v2B.pin(['v-sync'], 60_000);
      const hG2 = await gB.begin('v-sync', {}, { fence: f2 });
      await gB.stage(hG2, { records: { k: 'v2' } }, { fence: f2 });
      await gB.sealStep(hG2, 5, { fence: f2 });
      await gB.publish(hG2, { metadata: 'G2' }, { fence: f2 });

      await v2B.release(livePin);
      let releasePinGate!: () => void;
      const pinEntered = new Promise<void>((resolve) => {
        void kernel.scheduler!.schedule('hot', async () => {
          resolve();
          await new Promise<void>((done) => {
            releasePinGate = done;
          });
        });
      });
      await pinEntered;
      const reopenP = v2B.pin(['v-sync'], 60_000, { reopenBoundary: livePin.boundaryToken });
      const disposeP = gB.dispose('v-sync');
      releasePinGate();
      const [reopenOutcome, disposeOutcome] = await Promise.allSettled([reopenP, disposeP]);
      assert.equal(disposeOutcome.status, 'fulfilled');
      if (reopenOutcome.status !== 'fulfilled') {
        assert.fail(`first queued reopen should win safely before ordinary dispose: ${String(reopenOutcome.reason)}`);
      }

      await kernel.generations!.disposeGenerationsMandatory(
        {
          moduleId: 'engram-live',
          scope,
          storeIncarnation: incarnation,
          requiredOperation: 'maintain',
          fence: { fenceId: 'maint-sync', epoch: '1' },
          descriptorDigest: null,
          kernelClock: clock,
          assertCommitAuthority: async () => undefined,
        },
        'v-sync',
      );
      await assert.rejects(
        () => v2B.readPinned(reopenOutcome.value, 'v-sync', 'k'),
        (error: unknown) => error instanceof StorageDeniedError && error.reason === 'not-retained',
        'mandatory disposal invalidates reopened pin cleanly',
      );
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('recovers from SIGKILL crashes at every physical disposal phase and issues the unique outcome only after verified erasure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s3-purge-phases-'));
    const path = join(dir, 'purge-phases.db');
    const incarnation = 's3-purge-phases-inc-1';
    const scope = { tenantId: 't-pp', workspaceId: 'w-pp' };
    const grant = liveGrant({ token: 'g-pp-crash', scope });
    const clock = () => '2026-12-16T10:00:00.000Z';

    const openKernel = () =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        incarnation,
        cursorSecret: 's3-pp-crash-secret',
        now: clock,
        durable: { journal: true, fences: true, generations: true, lifecycle: true },
      });

    const tempFile = join(dir, 'phase-temp.tmp');
    writeFileSync(tempFile, 'PHASE-SECRET-TEMP-999');

    const kSeed = openKernel();
    try {
      const b = kSeed.bindNew(grant) as unknown as ScopedRuntime;
      await b.appendChain('phase-chain', { id: 'pc1', bytes: '{"secret":"phase"}', hash: 'hpc1' }, { kind: 'absent', allocation: '0' });
      kSeed.purge!.registerTempFile(scope, tempFile);
      kSeed.purge!.createPurgeJob(scope, 'job-phase-crash', 'phase-chain', 'private');
    } finally {
      kSeed.close();
    }

    const disposalInput = (k: ReturnType<typeof openKernel>) => ({
      scope,
      intentId: 'job-phase-crash',
      moduleId: 'engram-live',
      storeIncarnation: incarnation,
      targetViews: [],
      targetChains: ['phase-chain'],
      privacy: 'private' as const,
      backend: k.backend,
      ctx: {
        moduleId: 'engram-live',
        scope,
        storeIncarnation: incarnation,
        requiredOperation: 'maintain' as const,
        fence: null,
        descriptorDigest: null,
        kernelClock: clock,
        assertCommitAuthority: async () => undefined,
      },
    });

    // Crash after erasing_data, before scrubbing_temp
    const k1 = openKernel();
    k1.purge!.setPhaseHook((phase) => {
      if (phase === 'erasing_data') {
        killOwnerAndClose(k1);
      }
    });
    await assert.rejects(() => k1.purge!.executePhysicalDisposal(disposalInput(k1)));

    // Reopen: job must NOT be complete, temp file still exists, resume and crash after scrubbing_temp
    const k2 = openKernel();
    const afterErase = k2.purge!.inspectPurgeJob(scope, 'job-phase-crash');
    assert.ok(afterErase && afterErase.state !== 'complete', 'job not complete after erasing_data crash');
    assert.ok(existsSync(tempFile), 'temp file not yet unlinked');
    k2.purge!.setPhaseHook((phase) => {
      if (phase === 'scrubbing_temp') {
        killOwnerAndClose(k2);
      }
    });
    await assert.rejects(() => k2.purge!.executePhysicalDisposal(disposalInput(k2)));

    // Reopen: temp file now unlinked, job still NOT complete, crash during compacting_wal before completion
    const k3 = openKernel();
    const afterScrub = k3.purge!.inspectPurgeJob(scope, 'job-phase-crash');
    assert.ok(afterScrub && afterScrub.state !== 'complete', 'job not complete before WAL compaction finishes');
    assert.equal(existsSync(tempFile), false, 'temp file scrubbed & unlinked');
    k3.purge!.setPhaseHook((phase) => {
      if (phase === 'compacting_wal') {
        killOwnerAndClose(k3);
      }
    });
    await assert.rejects(() => k3.purge!.executePhysicalDisposal(disposalInput(k3)));

    // Final resume completes verification and issues unique outcomeId
    const k4 = openKernel();
    try {
      assert.notEqual(k4.purge!.inspectPurgeJob(scope, 'job-phase-crash')?.state, 'complete');
      const final1 = await k4.purge!.executePhysicalDisposal(disposalInput(k4));
      assert.equal(final1.state, 'complete');
      assert.equal(final1.payloadDisposition, 'erased');
      assert.ok(final1.outcomeId);
      const final2 = await k4.purge!.executePhysicalDisposal(disposalInput(k4));
      assert.equal(final2.outcomeId, final1.outcomeId, 'retry after completion returns unique outcomeId');
    } finally {
      k4.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
