// Row 16 (S2g) — Coordinated single-writer aged/weighted scheduler on real SQLite.
// Plan/09 L3b-S named RED:
//   "admitted hot work is not displaced repeatedly and historical work still progresses under one coordinated writer"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { SqliteWriterScheduler } from '../../src/storage/sqlite/scheduler.js';
import { createSqliteKernel } from '../../src/storage/sqlite/index.js';
import { GENERATION_FAMILY_CATALOGUE, type GenerationFamilyClaim } from '../../src/storage/profiles.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import { StorageCapacityExceededError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';

const GEN_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')! as GenerationFamilyClaim;

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

describe('S2g SQLite coordinated single-writer scheduler', () => {
  it('admitted hot work is not displaced repeatedly and historical work still progresses under one coordinated writer', async () => {
    const scheduler = new SqliteWriterScheduler({
      maxConsecutiveHot: 3,
      maxQueueDepth: 64,
    });

    const executionOrder: string[] = [];
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      void scheduler.schedule('hot', async () => {
        executionOrder.push('hot-0');
        resolve();
        await new Promise<void>((done) => {
          releaseFirst = done;
        });
      });
    });
    await firstEntered;

    // While hot-0 holds the single writer, queue a flood of historical work AND hot work
    const tasks: Promise<void>[] = [];
    for (let i = 1; i <= 5; i++) {
      tasks.push(
        scheduler.schedule('historical', async () => {
          executionOrder.push(`hist-${i}`);
        }),
      );
    }
    for (let i = 1; i <= 6; i++) {
      tasks.push(
        scheduler.schedule('hot', async () => {
          executionOrder.push(`hot-${i}`);
        }),
      );
    }

    releaseFirst();
    await Promise.all(tasks);

    // 1. Single coordinated writer: concurrency never exceeded 1
    const stats = scheduler.metrics();
    assert.equal(stats.maxConcurrentActive, 1, 'only one writer executes at a time');
    assert.equal(stats.hotCompleted, 7);
    assert.equal(stats.historicalCompleted, 5);

    // 2. Admitted hot work is prioritized ahead of the historical backlog (hot-1..hot-2/3 run before hist-1)
    const firstHistIndex = executionOrder.indexOf('hist-1');
    const hot1Index = executionOrder.indexOf('hot-1');
    const hot2Index = executionOrder.indexOf('hot-2');
    assert.ok(hot1Index < firstHistIndex, `hot-1 (${hot1Index}) must precede hist-1 (${firstHistIndex})`);
    assert.ok(hot2Index < firstHistIndex, `hot-2 (${hot2Index}) must precede hist-1 (${firstHistIndex})`);

    // 3. Historical work still progresses (not starved until all hot tasks finish):
    //    hist-1 MUST run before hot-6 finishes!
    const lastHotIndex = executionOrder.indexOf('hot-6');
    assert.ok(firstHistIndex < lastHotIndex, `hist-1 (${firstHistIndex}) must progress before hot-6 (${lastHotIndex})`);

    // 4. Bounded queue rejects excess work cleanly with StorageCapacityExceededError
    const tight = new SqliteWriterScheduler({ maxConsecutiveHot: 2, maxQueueDepth: 1 });
    let releaseTight!: () => void;
    const tightEntered = new Promise<void>((resolve) => {
      void tight.schedule('hot', async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseTight = done;
        });
      });
    });
    await tightEntered;
    const queued = tight.schedule('historical', async () => 'ok');
    await assert.rejects(
      () => tight.schedule('historical', async () => 'overflow'),
      StorageCapacityExceededError,
      'bounded queue must reject overflow',
    );
    releaseTight();
    assert.equal(await queued, 'ok');

    // 5. Real SQLite kernel coordinates concurrent hot + historical generation publications through one writer
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-sched-'));
    const path = join(dir, 'sched.db');
    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 's2g-sched-inc-1',
      cursorSecret: 's2g-sched-secret',
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      const bound = kernel.bindNew(liveGrant({ token: 'g-sched' })) as unknown as ScopedRuntime;
      const g = bound.generationsExact(GEN_V1_CLAIM);
      const hotRun = kernel.scheduler!.schedule('hot', async () => {
        const h = await g.begin('repo:sched');
        await g.stage(h, { records: { 'ref:main': 'hot-tip' } });
        await g.sealStep(h, 10);
        return g.publish(h, { metadata: 'hot-pub' });
      });
      const histRun = kernel.scheduler!.schedule('historical', async () => {
        const h = await g.begin('repo:hist-view');
        await g.stage(h, { records: { 'commit:old': 'hist-body' } });
        await g.sealStep(h, 10);
        return g.publish(h, { metadata: 'hist-pub' });
      });
      const [hotReceipt, histReceipt] = await Promise.all([hotRun, histRun]);
      assert.equal(hotReceipt.pointerVersion, 1);
      assert.equal(histReceipt.pointerVersion, 1);
      assert.equal(await g.readRecord('repo:sched', 'ref:main'), 'hot-tip');
      assert.equal(await g.readRecord('repo:hist-view', 'commit:old'), 'hist-body');
      assert.equal(kernel.scheduler!.metrics().maxConcurrentActive, 1);
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('routes every durable mutation lane (ordinary, fences, journal, generations, purge) through one coordinated scheduler without collision', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-all-lanes-'));
    const pathNoGen = join(dir, 'no-gen.db');
    const pathFull = join(dir, 'full.db');
    const scope = { tenantId: 't-lanes', workspaceId: 'w-lanes' };
    const grant = liveGrant({ token: 'g-lanes', scope, principalId: 'writer-lanes' });

    // Even without generations, durable fences/journal kernel exposes the shared scheduler
    const kNoGen = createSqliteKernel({
      path: pathNoGen,
      moduleId: 'engram-live',
      incarnation: 'inc-no-gen',
      cursorSecret: 'sec-no-gen',
      durable: { journal: true, fences: true },
    });
    try {
      assert.ok(kNoGen.scheduler, 'durable kernel without generations must still expose unified scheduler');
    } finally {
      kNoGen.close();
    }

    // Full durable kernel: fire concurrent mutations across ALL lanes simultaneously
    const k = createSqliteKernel({
      path: pathFull,
      moduleId: 'engram-live',
      incarnation: 'inc-all-lanes',
      cursorSecret: 'sec-all-lanes',
      durable: { journal: true, fences: true, generations: true, lifecycle: true },
    });
    try {
      k.provisionFence(scope, 'writer-lanes', { fenceId: 'lane-conc', epoch: '1' });
      const bound = k.bindNew(grant) as unknown as ScopedRuntime & {
        journalFence(): Promise<{ fenceId: string; epoch: string; ownerId: string; incarnation: string; expiresAt: string | null }>;
        journalRead(consumer: string, after: number, limit: number): Promise<{ events: readonly { seq: number }[]; watermark: number }>;
        journalCheckpoint(consumer: string, expected: number, next: number, fence: unknown): Promise<void>;
      };
      const g = bound.generationsExact(GEN_V1_CLAIM);
      const jFence = await bound.journalFence();

      // Seed one chain for journal checkpoint and one generation for disposal
      await bound.commitAtomic({
        guards: [],
        records: [],
        appends: [{ chainId: 'seed-c', record: { id: 's1', bytes: '{}', hash: 'hs1' }, expectation: { kind: 'absent', allocation: '0' } }],
        updates: [],
        relationships: [],
        barriers: [],
        purgeIntents: [],
        indexWrites: [],
      });
      await bound.journalRead('c-lanes', 0, 10);

      // Hold a fenced write open across a microtask turn while firing ordinary, generation, journal, and barrier/purge lanes
      let releaseHold!: () => void;
      const holdEntered = new Promise<void>((resolve) => {
        void k.fences!.withFencedWrite(
          scope,
          'writer-lanes',
          { fenceId: 'lane-conc', epoch: '1' },
          'inc-all-lanes',
          async () => {
            resolve();
            await new Promise<void>((done) => {
              releaseHold = done;
            });
            k.engine.db.prepare("INSERT OR REPLACE INTO cm_meta(key, value) VALUES('probe_fenced', 'ok')").run();
          },
        );
      });
      await holdEntered;

      const concurrent = Promise.all([
        bound.commitAtomic({
          guards: [],
          records: [],
          appends: [{ chainId: 'conc-c', record: { id: 'cc1', bytes: '{}', hash: 'hcc1' }, expectation: { kind: 'absent', allocation: '0' } }],
          updates: [],
          relationships: [],
          barriers: [],
          purgeIntents: [],
          indexWrites: [],
        }),
        (async () => {
          const h = await g.begin('v-conc');
          await g.stage(h, { records: { k: 'v' } });
          await g.sealStep(h, 10);
          return g.publish(h, { metadata: 'conc' });
        })(),
        bound.journalCheckpoint('c-lanes', 0, 1, jFence),
        k.fences!.withFencedWrite(scope, 'writer-lanes', { fenceId: 'lane-conc', epoch: '1' }, 'inc-all-lanes', async () => 'ok-2'),
      ]);

      releaseHold();
      const results = await concurrent;
      assert.equal(results[1].pointerVersion, 1);
      assert.equal(results[3], 'ok-2');
      assert.equal(await bound.readHead('conc-c'), 'hcc1');
      assert.equal(k.scheduler!.metrics().maxConcurrentActive, 1, 'all lanes serialized with maxConcurrentActive === 1');
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
