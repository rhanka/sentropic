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

  // MAJOR 2: Bounded displacement in both directions with already-aged backlog + queue & end-to-end rebase deadlines
  it('enforces bidirectional bounded displacement on an already-aged historical backlog and end-to-end deadlines with an injected clock', async () => {
    let clockMs = 1_000;
    const scheduler = new SqliteWriterScheduler({
      maxConsecutiveHot: 2,
      maxConsecutiveHistorical: 1,
      historicalAgeThresholdMs: 100,
      nowMs: () => clockMs,
    });

    const order: string[] = [];
    let releaseHold!: () => void;
    const holdStarted = new Promise<void>((resolve) => {
      void scheduler.schedule('hot', async () => {
        order.push('hold');
        resolve();
        await new Promise<void>((done) => {
          releaseHold = done;
        });
      });
    });
    await holdStarted;

    // Seed historical backlog and age it PAST historicalAgeThresholdMs before admitting hot work
    const work: Promise<void>[] = [];
    for (let i = 1; i <= 4; i++) {
      work.push(
        scheduler.schedule('historical', async () => {
          order.push(`hist-${i}`);
        }),
      );
    }
    clockMs += 500; // All 4 historical tasks are now aged (500ms >= 100ms)
    for (let i = 1; i <= 4; i++) {
      work.push(
        scheduler.schedule('hot', async () => {
          order.push(`hot-${i}`);
        }),
      );
    }

    releaseHold();
    await Promise.all(work);

    // Must interleave with bounded displacement in BOTH directions: never >1 consecutive aged historical, never >2 consecutive hot
    assert.deepEqual(order, ['hold', 'hist-1', 'hot-1', 'hist-2', 'hot-2', 'hist-3', 'hot-3', 'hist-4', 'hot-4']);

    // Verify maxConsecutiveHistorical > 1 (e.g. 2) bounds aged historical burst cleanly as well
    clockMs = 2_000;
    const scheduler2 = new SqliteWriterScheduler({
      maxConsecutiveHot: 2,
      maxConsecutiveHistorical: 2,
      historicalAgeThresholdMs: 100,
      nowMs: () => clockMs,
    });
    const order2: string[] = [];
    let releaseHoldB!: () => void;
    const holdBStarted = new Promise<void>((resolve) => {
      void scheduler2.schedule('hot', async () => {
        order2.push('hold');
        resolve();
        await new Promise<void>((done) => {
          releaseHoldB = done;
        });
      });
    });
    await holdBStarted;
    const work2: Promise<void>[] = [];
    for (let i = 1; i <= 3; i++) {
      work2.push(scheduler2.schedule('historical', async () => { order2.push(`hist-${i}`); }));
    }
    clockMs += 500;
    for (let i = 1; i <= 2; i++) {
      work2.push(scheduler2.schedule('hot', async () => { order2.push(`hot-${i}`); }));
    }
    releaseHoldB();
    await Promise.all(work2);
    assert.deepEqual(order2, ['hold', 'hist-1', 'hist-2', 'hot-1', 'hist-3', 'hot-2']);

    // Queue deadline rejection without executing body
    clockMs = 5_000;
    let releaseHold2!: () => void;
    const hold2Started = new Promise<void>((resolve) => {
      void scheduler.schedule('hot', async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseHold2 = done;
        });
      });
    });
    await hold2Started;

    let expiredBodyRan = false;
    const expiredPromise = scheduler.schedule(
      'historical',
      async () => {
        expiredBodyRan = true;
      },
      { deadlineMs: 50 },
    );
    const validPromise = scheduler.schedule('hot', async () => 'survived', { deadlineMs: 500 });
    clockMs += 100; // Exceeds expiredPromise's 50ms deadline while waiting in queue, stays within validPromise's 500ms
    releaseHold2();

    await assert.rejects(
      () => expiredPromise,
      (err: unknown) => err instanceof StorageCapacityExceededError && err.code === 'capacity-exceeded',
    );
    assert.equal(expiredBodyRan, false, 'expired queued task must be rejected before running body');
    assert.equal(await validPromise, 'survived');

    // End-to-end rebase deadline starts at submission/enqueue BEFORE admission through SQLite scheduler
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-sched-deadline-'));
    const path = join(dir, 'sched-deadline.db');
    let kClock = 10_000;
    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 'inc-sched-deadline',
      cursorSecret: 'sec-sched-deadline',
      now: () => new Date(kClock).toISOString(),
      durable: {
        journal: true,
        fences: true,
        scheduler: { nowMs: () => kClock },
        generations: {
          nowMs: () => kClock,
          rebaseMaxima: { maxTransactionDurationMs: 50 },
        },
      },
    });
    try {
      const bound = k.bindNew(liveGrant({ token: 'g-sched-dl' })) as unknown as ScopedRuntime;
      const g = bound.generationsExact(GEN_V1_CLAIM);

      const g1 = await g.begin('v-dl');
      await g.stage(g1, { records: { a: '1' } });
      await g.sealStep(g1, 5);
      await g.publish(g1, { metadata: 'G1' });

      const stale = await g.begin('v-dl');
      await g.stage(stale, { records: { b: '2' } });

      const g2 = await g.begin('v-dl');
      await g.stage(g2, { records: { c: '3' } });
      await g.sealStep(g2, 5);
      await g.publish(g2, { metadata: 'G2' });

      let releaseWriter!: () => void;
      const writerHeld = new Promise<void>((resolve) => {
        void k.scheduler!.schedule('hot', async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseWriter = done;
          });
        });
      });
      await writerHeld;

      const queuedRebase = g.rebase(stale, {});
      kClock += 100; // Wait duration already exceeds 50ms BEFORE rebase is even admitted to SQLite tx!
      releaseWriter();

      await assert.rejects(
        () => queuedRebase,
        (err: unknown) => err instanceof StorageCapacityExceededError && err.code === 'capacity-exceeded',
      );
      assert.equal(await g.state('v-dl', stale.generation), 'staging', 'deadline-expired rebase must never mutate DB');
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
