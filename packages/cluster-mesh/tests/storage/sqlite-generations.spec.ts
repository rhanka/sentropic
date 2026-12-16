// Row 16 (S2g) — Durable SQLite generations, leased pins v1/v2, and engine guard.
// Astra GL2 first named RED:
//   "sqlite-reopen-preserves-active-generation"
// Plan/09 L3b-S named REDs & GUARD:
//   "the K5 generation corpus passes on real SQLite including the G0 G1 stale-base race"
//   "a crash between seal and publish leaves the previous generation readable and the staged one invisible"
//   "leased pins survive reopen and block disposal of their generation until release"
//   "the engine predicate is checked before WAL at every open and an unqualified engine refuses the profile"
// Plus SPEC_L3A §16.1 S2g obligations (v1 reason gate, v2 restart/reopening/integrity,
// B8/B9/B10/B11/R6-N06/R6-N11/M8/CTD-1, commit-before-response rebase recovery, opposite arrival order).

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  GENERATION_FAMILY_CATALOGUE,
  satisfiesClaimRequirements,
  satisfiesRequirements,
  type GenerationFamilyClaim,
} from '../../src/storage/profiles.js';
import type { GenerationDescriptorConfig } from '../../src/storage/descriptor.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import {
  ADVERTISED_SQLITE_NODE_LINES,
  createSqliteKernel,
  evaluateSqliteEnginePredicate,
  probeCurrentNodeSqliteLine,
  SQLITE_QUALIFIED_BACKPORT_VERSIONS,
  type SqliteKernel,
} from '../../src/storage/sqlite/index.js';
import { openSqliteEngine, SQLITE_MIN_ENGINE } from '../../src/storage/sqlite/engine.js';
import { CanonicalOwnershipError } from '../../src/storage/instance-ownership.js';
import { UnsupportedProfileError } from '../../src/storage/errors.js';
import { grantFor } from './authority-corpus.js';
import { expectCode } from './atomic-corpus.js';
import {
  beginCapturesBaseCase,
  expectReason,
  leasedPinCase,
  sealPublishAtomicCase,
  staleBaseRaceCase,
  type GenerationFixture,
  type GenerationTarget,
} from './generation-corpus.js';

const GEN_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')! as GenerationFamilyClaim;
const LEASE_V1_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v1')! as GenerationFamilyClaim;
const LEASE_V2_CLAIM = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v2')! as GenerationFamilyClaim;

const liveGrant = (overrides: Partial<Parameters<typeof grantFor>[0]> = {}) =>
  grantFor({
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

const LIVE_DESCRIPTOR: GenerationDescriptorConfig = {
  recordRules: [
    {
      prefix: 'commit:',
      mutability: 'immutable-canonical',
      dependentMemberships: ['m:'],
      dependentProjections: ['summary:'],
    },
    {
      prefix: 'ref:',
      mutability: 'mutable-visibility',
      observationDomain: 'refs',
    },
    {
      prefix: 'wt:',
      mutability: 'mutable-visibility',
      observationDomain: 'worktree',
    },
  ],
  membershipRules: [
    { prefix: 'm:', allowRemoval: false },
    { prefix: 'ref:', allowRemoval: true, observationDomain: 'refs' },
  ],
  projectionRules: [
    { prefix: 'summary:', allowTombstone: false },
    { prefix: 'hot:', allowTombstone: true, observationDomain: 'refs' },
  ],
  relationshipRules: [
    { relationshipType: 'parent', mutability: 'immutable-canonical' },
    { relationshipType: 'points-to', mutability: 'mutable-visibility', observationDomain: 'refs' },
  ],
  observationDomains: ['refs', 'worktree'],
  privateViewPrefixes: ['priv:'],
  allowMutableProjectionTombstones: true,
};

const makeK5SqliteFixture = (
  kernel: SqliteKernel,
  advance: (ms: number) => void,
  scope = { tenantId: 'tenant-s2g', workspaceId: 'ws-s2g' },
): GenerationFixture => {
  const grant = liveGrant({ token: `s2g-k5-${scope.workspaceId}`, scope });
  const bound = kernel.bindNew(grant) as unknown as ScopedRuntime;
  const gen = bound.generationsExact(GEN_V1_CLAIM);
  const v1 = bound.leasedSnapshotsV1(LEASE_V1_CLAIM);
  const target: GenerationTarget = {
    begin: (view) => gen.begin(view),
    stage: (handle, input) => gen.stage(handle, input),
    sealStep: (handle, budget) => gen.sealStep(handle, budget),
    publish: (handle, input) => gen.publish(handle, input),
    abort: (handle) => gen.abort(handle),
    rebase: async (handle) => {
      const res = await gen.rebase(handle);
      assert.equal(res.outcome, 'rebased');
      return { view: res.view, generation: res.generation, base: res.base };
    },
    state: (view, id) => gen.state(view, id),
    pointer: (view) => gen.pointer(view),
    readRecord: (view, key) => gen.readRecord(view, key),
    readProjection: (view, key) => gen.readProjection(view, key),
    receipt: (view, id) => gen.receipt(view, id),
    journal: (view) => gen.journal(view),
    pin: (views, ttlMs) => v1.pin(views, ttlMs),
    readPinned: (pin, view, key) => v1.readPinned(pin, view, key),
    release: (pin) => v1.release(pin),
    dispose: (view) => gen.dispose(view),
  };
  return {
    capability: (profile) => bound.capability(profile),
    open: () => target,
    advance,
    failNextCommit: () => kernel.generations!.failNextCommit(),
    dropGeneration: (generation) => kernel.generations!.corruptGeneration(generation),
  };
};

describe('S2g durable SQLite generations and leased pins', () => {
  // Astra GL2 first named RED
  it('sqlite-reopen-preserves-active-generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-reopen-'));
    const path = join(dir, 'reopen-gen.db');
    const incarnation = 's2g-reopen-inc-1';
    const scope = { tenantId: 'tenant-reopen', workspaceId: 'ws-reopen' };
    const grant = liveGrant({ token: 'g-reopen', scope });
    const nowMs = Date.parse('2026-12-16T02:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    let publishedId = '';
    let receiptId = '';

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-reopen-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
      generation: { descriptor: LIVE_DESCRIPTOR },
    });
    try {
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g1 = b1.generationsExact(GEN_V1_CLAIM);
      const handle = await g1.begin('repo:main');
      await g1.stage(handle, {
        records: { 'commit:c1': 'payload-c1', 'ref:HEAD': 'c1' },
        projections: { 'summary:c1': 'sum-c1' },
        observationFrontier: { domains: { refs: '1' } },
      });
      const sealed = await g1.sealStep(handle, 10);
      assert.equal(sealed.state, 'sealed');
      const receipt = await g1.publish(handle, { metadata: 'active-gen-v1' });
      publishedId = handle.generation;
      receiptId = receipt.receipt;
      assert.equal(await g1.readRecord('repo:main', 'commit:c1'), 'payload-c1');
      assert.equal(await g1.readProjection('repo:main', 'summary:c1'), 'sum-c1');
    } finally {
      k1.close();
    }

    // Reopen fresh SQLite kernel on the same file
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-reopen-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
      generation: { descriptor: LIVE_DESCRIPTOR },
    });
    try {
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime;
      const g2 = b2.generationsExact(GEN_V1_CLAIM);
      const ptr = await g2.pointer('repo:main');
      assert.deepEqual(ptr, { generation: publishedId, version: 1, metadata: 'active-gen-v1' });
      assert.equal(await g2.state('repo:main', publishedId), 'published');
      assert.equal(await g2.readRecord('repo:main', 'commit:c1'), 'payload-c1');
      assert.equal(await g2.readRecord('repo:main', 'ref:HEAD'), 'c1');
      assert.equal(await g2.readProjection('repo:main', 'summary:c1'), 'sum-c1');
      const rec = await g2.receipt('repo:main', publishedId);
      assert.ok(rec);
      assert.equal(rec.receipt, receiptId);
      assert.equal(rec.pointerVersion, 1);
      const journal = await g2.journal('repo:main');
      assert.equal(journal.length, 1);
      assert.equal(journal[0]!.generation, publishedId);
      assert.equal(journal[0]!.receipt, receiptId);

      // Next begin captures the persisted active generation as base
      const next = await g2.begin('repo:main');
      assert.deepEqual({ ...next.base }, { generation: publishedId, pointerVersion: 1 });
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the K5 generation corpus passes on real SQLite including the G0 G1 stale-base race', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-k5-'));
    const path = join(dir, 'k5-corpus.db');
    let nowMs = Date.parse('2026-12-16T02:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const advance = (ms: number) => {
      nowMs += ms;
    };

    const kernel = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 's2g-k5-inc-1',
      cursorSecret: 's2g-k5-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      await beginCapturesBaseCase(makeK5SqliteFixture(kernel, advance, { tenantId: 't1', workspaceId: 'w-base' }));
      await staleBaseRaceCase(makeK5SqliteFixture(kernel, advance, { tenantId: 't1', workspaceId: 'w-race' }));
      await sealPublishAtomicCase(makeK5SqliteFixture(kernel, advance, { tenantId: 't1', workspaceId: 'w-atomic' }));
      await leasedPinCase(makeK5SqliteFixture(kernel, advance, { tenantId: 't1', workspaceId: 'w-pin' }));
    } finally {
      kernel.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a crash between seal and publish leaves the previous generation readable and the staged one invisible', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-crash-'));
    const path = join(dir, 'seal-publish-crash.db');
    const incarnation = 's2g-crash-inc-1';
    const scope = { tenantId: 't-crash', workspaceId: 'w-crash' };
    const grant = liveGrant({ token: 'g-crash', scope });

    let g1Id = '';
    let g2Handle!: { readonly view: string; readonly generation: string; readonly base: { readonly generation: string | null; readonly pointerVersion: number } };

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-crash-secret',
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g = b1.generationsExact(GEN_V1_CLAIM);

      const h1 = await g.begin('repo:crash');
      await g.stage(h1, { records: { 'ref:main': 'c1' }, projections: { summary: 'v1' } });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: 'G1' });
      g1Id = h1.generation;

      const h2 = await g.begin('repo:crash');
      await g.stage(h2, { records: { 'ref:main': 'c2', 'commit:c2': 'new-data' }, projections: { summary: 'v2' } });
      const sealed = await g.sealStep(h2, 10);
      assert.equal(sealed.state, 'sealed');
      g2Handle = h2;

      // Hard crash (SIGKILL the isolated SQLite owner process!) between seal and publish
      process.kill(k1.engine.receipt.ownerPid, 'SIGKILL');
      await assert.rejects(
        () => g.publish(h2, { metadata: 'G2-lost' }),
        (error: unknown) => error instanceof CanonicalOwnershipError && error.code === 'terminal-loss',
        'publish after owner SIGKILL must fail with terminal-loss',
      );
    } finally {
      try {
        k1.close();
      } catch {
        /* terminal-loss already closed */
      }
    }

    // Reopen: G1 must stay active and readable, G2 must remain invisible (still sealed, not published)
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-crash-secret',
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime;
      const g2 = b2.generationsExact(GEN_V1_CLAIM);
      assert.deepEqual(await g2.pointer('repo:crash'), { generation: g1Id, version: 1, metadata: 'G1' });
      assert.equal(await g2.readRecord('repo:crash', 'ref:main'), 'c1');
      assert.equal(await g2.readRecord('repo:crash', 'commit:c2'), null, 'staged generation must be invisible');
      assert.equal(await g2.readProjection('repo:crash', 'summary'), 'v1');
      assert.equal(await g2.receipt('repo:crash', g2Handle.generation), null);
      assert.equal(await g2.state('repo:crash', g2Handle.generation), 'sealed');

      // Resuming publication of the sealed generation after recovery succeeds cleanly
      const receipt = await g2.publish(g2Handle, { metadata: 'G2-recovered' });
      assert.equal(receipt.pointerVersion, 2);
      assert.equal(await g2.readRecord('repo:crash', 'ref:main'), 'c2');
      assert.equal(await g2.readProjection('repo:crash', 'summary'), 'v2');
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('leased pins survive reopen and block disposal of their generation until release', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-pins-'));
    const path = join(dir, 'pins-reopen.db');
    const incarnation = 's2g-pins-inc-1';
    const scope = { tenantId: 't-pins', workspaceId: 'w-pins' };
    const grant = liveGrant({ token: 'g-pins', scope });
    let nowMs = Date.parse('2026-12-16T03:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    let g1Id = '';
    let v1Pin!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV1']>['pin']>>;
    let v2Pin!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV2']>['pin']>>;

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-pins-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g = b1.generationsExact(GEN_V1_CLAIM);
      const v1 = b1.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = b1.leasedSnapshotsV2(LEASE_V2_CLAIM);

      const h1 = await g.begin('v-pin');
      await g.stage(h1, { records: { k: 'v1-data' } });
      await g.sealStep(h1, 10);
      await g.publish(h1, { metadata: 'G1' });
      g1Id = h1.generation;

      v1Pin = await v1.pin(['v-pin'], 60_000);
      v2Pin = await v2.pin(['v-pin'], 60_000);

      // Supersede G1 with G2
      const h2 = await g.begin('v-pin');
      await g.stage(h2, { records: { k: 'v2-data' } });
      await g.sealStep(h2, 10);
      await g.publish(h2, { metadata: 'G2' });

      // Both pins block disposal of G1
      assert.deepEqual([...(await g.dispose('v-pin'))], []);
    } finally {
      k1.close();
    }

    // Reopen: both v1 and v2 pins survive, read G1, and block disposal until BOTH are released
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-pins-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
    });
    try {
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime;
      const g2 = b2.generationsExact(GEN_V1_CLAIM);
      const v1 = b2.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = b2.leasedSnapshotsV2(LEASE_V2_CLAIM);

      assert.equal(await v1.readPinned(v1Pin, 'v-pin', 'k'), 'v1-data', 'v1 pin survives reopen');
      assert.equal(await v2.readPinned(v2Pin, 'v-pin', 'k'), 'v1-data', 'v2 pin survives reopen');
      assert.deepEqual([...(await g2.dispose('v-pin'))], [], 'pins still block disposal after reopen');

      // Provenance isolation (CTD-1)
      await expectCode(() => v1.readPinned(v2Pin as never, 'v-pin', 'k'), 'not-found', 'v1 rejects v2 pin id');
      await expectCode(() => v2.readPinned(v1Pin as never, 'v-pin', 'k'), 'denied', 'v2 rejects v1 pin id');

      // Releasing v1 alone is not enough because v2 still pins G1
      await v1.release(v1Pin);
      await expectReason(() => v1.readPinned(v1Pin, 'v-pin', 'k'), 'released', 'v1 released reason');
      assert.deepEqual([...(await g2.dispose('v-pin'))], [], 'v2 pin still blocks disposal');

      // Expire v2 pin -> v2 reports 'expired', can reopen while G1 is still retained, then after release/expiry dispose reclaims G1
      nowMs += 60_000;
      await expectReason(() => v2.readPinned(v2Pin, 'v-pin', 'k'), 'expired', 'v2 expired reason');

      // Reopen v2 boundary before disposal (Q2 A, survives restart!)
      const reopenedPin = await v2.pin(['v-pin'], 60_000, { reopenBoundary: v2Pin.boundaryToken });
      assert.equal(reopenedPin.generations['v-pin'], g1Id);
      assert.equal(await v2.readPinned(reopenedPin, 'v-pin', 'k'), 'v1-data');
      assert.deepEqual([...(await g2.dispose('v-pin'))], [], 'reopened v2 pin blocks disposal');

      await v2.release(reopenedPin);
      await expectReason(() => v2.readPinned(reopenedPin, 'v-pin', 'k'), 'released', 'reopened v2 released reason');
      assert.deepEqual([...(await g2.dispose('v-pin'))], [g1Id], 'releasing last pin allows disposal of G1');

      // Reopening after reclamation fails with typed reason 'not-retained'
      await expectReason(
        () => v2.pin(['v-pin'], 60_000, { reopenBoundary: v2Pin.boundaryToken }),
        'not-retained',
        'reopening reclaimed generation reports not-retained',
      );

      // Verify profile column DEFAULT 'leased-snapshots-v1' (R6-N06)
      k2.engine.db
        .prepare(
          `INSERT INTO cm_gen_pins(
             scope_key, pin, module_id, tenant_id, workspace_id, store_incarnation,
             generations_json, expires_at, released
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        )
        .run(
          JSON.stringify(['engram-live', incarnation, scope.tenantId, scope.workspaceId]),
          'pin-legacy-default',
          'engram-live',
          scope.tenantId,
          scope.workspaceId,
          incarnation,
          JSON.stringify({ 'v-pin': (await g2.pointer('v-pin')).generation }),
          new Date(nowMs + 60_000).toISOString(),
        );
      const legacyPin = {
        pin: 'pin-legacy-default',
        generations: { 'v-pin': (await g2.pointer('v-pin')).generation },
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      };
      assert.equal(await v1.readPinned(legacyPin, 'v-pin', 'k'), 'v2-data', 'legacy pin without profile defaults to v1');
      await expectCode(
        () => v2.readPinned({ ...legacyPin, profile: 'leased-snapshots-v2', storeIncarnation: incarnation, boundaryToken: { token: 'fake' } }, 'v-pin', 'k'),
        'denied',
        'v2 rejects legacy v1-defaulted pin row',
      );
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('supports commit-before-response rebase recovery across reopen, v2 integrity vs v1 not-retained, and opposite arrival order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-adv-'));
    const path = join(dir, 'adv.db');
    const incarnation = 's2g-adv-inc-1';
    const scope = { tenantId: 't-adv', workspaceId: 'w-adv' };
    const grant = liveGrant({ token: 'g-adv', scope });
    const nowMs = Date.parse('2026-12-16T04:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();

    let predHandle!: Awaited<ReturnType<ReturnType<ScopedRuntime['generationsExact']>['begin']>>;
    let firstRebaseGen = '';
    let activeGenForCorrupt = '';
    let v1PinForCorrupt!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV1']>['pin']>>;
    let v2PinForCorrupt!: Awaited<ReturnType<ReturnType<ScopedRuntime['leasedSnapshotsV2']>['pin']>>;

    const k1 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-adv-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
      generation: {
        descriptor: LIVE_DESCRIPTOR,
        fencing: 'required',
        maintenance: {
          maintenanceFence: () => ({ fenceId: 'maint-1', epoch: '1' }),
        },
      },
    });
    try {
      k1.provisionFence(scope, grant.principalId, { fenceId: 'writer-1', epoch: '1' });
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g = b1.generationsExact(GEN_V1_CLAIM);
      const v1 = b1.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = b1.leasedSnapshotsV2(LEASE_V2_CLAIM);
      const creds1 = { fence: { fenceId: 'writer-1', epoch: '1' } };

      // Publish G0
      const g0 = await g.begin('repo:adv', {}, creds1);
      await g.stage(
        g0,
        {
          records: { 'commit:c0': 'body-c0', 'ref:main': 'c0' },
          projections: { 'summary:c0': 's-c0' },
          observationFrontier: { domains: { refs: '1' } },
        },
        creds1,
      );
      await g.sealStep(g0, 20, creds1);
      await g.publish(g0, { metadata: 'G0' }, creds1);

      // Historical begins at G0 with producer binding, hot publishes G1
      predHandle = await g.begin('repo:adv', { producerGenerationId: 'prod-1' }, creds1);
      await g.stage(
        predHandle,
        {
          records: { 'commit:c0': 'body-c0', 'commit:c-hist': 'body-hist', 'ref:main': 'c-old' },
          projections: { 'summary:c-hist': 's-hist' },
          observationFrontier: { domains: { refs: '1' } },
        },
        creds1,
      );

      const g1 = await g.begin('repo:adv', {}, creds1);
      await g.stage(
        g1,
        {
          records: { 'commit:c1': 'body-c1', 'ref:main': 'c1' },
          projections: { 'summary:c1': 's-c1' },
          observationFrontier: { domains: { refs: '2' } },
        },
        creds1,
      );
      await g.sealStep(g1, 20, creds1);
      await g.publish(g1, { metadata: 'G1' }, creds1);
      activeGenForCorrupt = g1.generation;

      // Commit-before-response rebase: rebase commits to SQLite, then process restarts before caller receives response
      const rebased = await g.rebase(predHandle, { producerGenerationId: 'prod-1' }, creds1);
      assert.equal(rebased.outcome, 'rebased');
      firstRebaseGen = rebased.generation;
      assert.deepEqual([...rebased.droppedRecords], ['ref:main']);

      // Acquire v1 & v2 pins on G1
      v1PinForCorrupt = await v1.pin(['repo:adv'], 60_000);
      v2PinForCorrupt = await v2.pin(['repo:adv'], 60_000);

      // Rotate fence to epoch 2 (simulating renewed fence after restart)
      k1.rotateFence(scope, { fenceId: 'writer-1', epoch: '2' });
    } finally {
      k1.close();
    }

    // Reopen and retry rebase with renewed fence (epoch 2): MUST recover exact same successor without minting another
    const k2 = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-adv-secret',
      now: clock,
      durable: { journal: true, fences: true, generations: true },
      generation: {
        descriptor: LIVE_DESCRIPTOR,
        fencing: 'required',
        maintenance: {
          maintenanceFence: () => ({ fenceId: 'maint-1', epoch: '1' }),
        },
      },
    });
    try {
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime;
      const g2 = b2.generationsExact(GEN_V1_CLAIM);
      const v1 = b2.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = b2.leasedSnapshotsV2(LEASE_V2_CLAIM);
      const creds2 = { fence: { fenceId: 'writer-1', epoch: '2' } };

      const recovered = await g2.rebase(predHandle, { producerGenerationId: 'prod-1' }, creds2);
      assert.equal(recovered.outcome, 'rebased');
      assert.equal(recovered.generation, firstRebaseGen, 'commit-before-response retry recovers exact same successor across restart');

      // Inject corruption on retained G1 -> v1 reports 'not-retained', v2 throws operational integrity error!
      k2.generations!.corruptGeneration(activeGenForCorrupt);
      await expectReason(
        () => v1.readPinned(v1PinForCorrupt, 'repo:adv', 'commit:c1'),
        'not-retained',
        'v1 reports not-retained on missing/corrupt payload',
      );
      await assert.rejects(
        () => v2.readPinned(v2PinForCorrupt, 'repo:adv', 'commit:c1'),
        (error: unknown) =>
          error instanceof Error && /integrity/i.test(error.message) && (error as { code?: string }).code !== 'denied',
        'v2 throws operational integrity error on retained-but-corrupt payload',
      );

      // Opposite arrival order yields identical logical content on two views
      const publishPair = async (view: string, first: Record<string, string>, second: Record<string, string>) => {
        const a = await g2.begin(view, {}, creds2);
        await g2.stage(a, { records: first }, creds2);
        await g2.sealStep(a, 10, creds2);
        await g2.publish(a, { metadata: 'step-1' }, creds2);
        const b = await g2.begin(view, {}, creds2);
        await g2.stage(b, { records: second }, creds2);
        await g2.sealStep(b, 10, creds2);
        await g2.publish(b, { metadata: 'step-2' }, creds2);
      };
      await publishPair('order-ab', { 'commit:a': 'va' }, { 'commit:b': 'vb' });
      await publishPair('order-ba', { 'commit:b': 'vb' }, { 'commit:a': 'va' });
      assert.equal(await g2.readRecord('order-ab', 'commit:a'), await g2.readRecord('order-ba', 'commit:a'));
      assert.equal(await g2.readRecord('order-ab', 'commit:b'), await g2.readRecord('order-ba', 'commit:b'));
    } finally {
      k2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Plan/09 GUARD
  it('the engine predicate is checked before WAL at every open and an unqualified engine refuses the profile', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-engine-guard-'));
    const unqualPath = join(dir, 'unqualified.db');
    const plainPath = join(dir, 'plain-no-gen.db');

    // 1. Engine version guard executes BEFORE WAL: when floor exceeds linked engine, open refuses
    //    with open-refused AND no -wal/-shm files are created!
    try {
      assert.throws(
        () =>
          openSqliteEngine({
            path: unqualPath,
            moduleId: 'engram-live',
            minEngineVersion: '99.0.0',
          }),
        (error: unknown) =>
          error instanceof CanonicalOwnershipError &&
          error.code === 'open-refused' &&
          /refused engine/i.test(error.message),
        'unqualified SQLite engine must be refused at open',
      );
      assert.equal(existsSync(`${unqualPath}-wal`), false, 'WAL must not be created when engine predicate fails');
      assert.equal(existsSync(`${unqualPath}-shm`), false, 'SHM must not be created when engine predicate fails');

      // 2. createSqliteKernel propagates the engine refusal before advertising generation profiles
      assert.throws(
        () =>
          createSqliteKernel({
            path: unqualPath,
            moduleId: 'engram-live',
            open: { minEngineVersion: '99.0.0' },
            durable: { journal: true, fences: true, generations: true },
          }),
        (error: unknown) => error instanceof CanonicalOwnershipError && error.code === 'open-refused',
      );
      assert.equal(SQLITE_MIN_ENGINE, '3.51.3');

      // 3. A kernel without durable generations refuses generations-v1, leased-snapshots-v1 and leased-snapshots-v2
      const plain = createSqliteKernel({
        path: plainPath,
        moduleId: 'engram-live',
        incarnation: 's2g-plain-guard',
        cursorSecret: 's2g-guard-secret',
      });
      try {
        const profiles = plain.profiles(true).map((c) => c.profile);
        assert.ok(!profiles.includes('generations-v1'));
        assert.ok(!profiles.includes('leased-snapshots-v1'));
        assert.ok(!profiles.includes('leased-snapshots-v2'));
        const bound = plain.bindNew(liveGrant({ token: 'g-plain-s2g' })) as unknown as ScopedRuntime;
        assert.throws(() => bound.generationsExact(GEN_V1_CLAIM), UnsupportedProfileError);
        assert.throws(() => bound.leasedSnapshotsV1(LEASE_V1_CLAIM), UnsupportedProfileError);
        assert.throws(() => bound.leasedSnapshotsV2(LEASE_V2_CLAIM), UnsupportedProfileError);
      } finally {
        plain.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Plan/09 Row 24 (L3b-S gate) named RED: engine predicate & advertised Node lines
  it('node:sqlite passes the engine predicate on each advertised Node line or that line is not advertised', () => {
    // 1. Live node:sqlite runtime probe against D-9 A predicate (>= 3.51.3 or documented 3.44.6 / 3.50.7 backports)
    const probe = probeCurrentNodeSqliteLine();
    assert.equal(probe.driver, 'node:sqlite');
    assert.ok(probe.nodeVersion.startsWith('v'));
    assert.ok(/^\d+\.\d+\.\d+/.test(probe.engineVersion));

    const advertisedMajors = ADVERTISED_SQLITE_NODE_LINES
      .filter((line) => line.status === 'advertised')
      .map((line) => line.major);
    const notAdvertisedMajors = ADVERTISED_SQLITE_NODE_LINES
      .filter((line) => line.status === 'not-advertised')
      .map((line) => line.major);

    // Node 24 is advertised and its embedded node:sqlite MUST pass the predicate;
    // Node 22 (measured SQLite 3.46.1) MUST NOT be advertised for local SQLite.
    assert.ok(advertisedMajors.includes(24), 'Node 24 line is advertised for local SQLite');
    assert.ok(!advertisedMajors.includes(22), 'Node 22 line must NOT be advertised (embeds SQLite 3.46.1)');
    assert.ok(notAdvertisedMajors.includes(22), 'Node 22 must be explicitly recorded as not-advertised');

    if (advertisedMajors.includes(probe.nodeMajor)) {
      assert.equal(
        probe.predicate.qualified,
        true,
        `advertised Node ${probe.nodeMajor} (${probe.nodeVersion}) MUST pass SQLite predicate, got ${probe.engineVersion}`,
      );
    } else {
      assert.equal(probe.advertised, false, 'non-advertised Node line reports advertised=false');
    }

    // 2. Exact D-9 A predicate truth table
    assert.deepEqual([...SQLITE_QUALIFIED_BACKPORT_VERSIONS], ['3.44.6', '3.50.7']);
    assert.equal(evaluateSqliteEnginePredicate('3.51.3').qualified, true);
    assert.equal(evaluateSqliteEnginePredicate('3.53.1').qualified, true);
    assert.equal(evaluateSqliteEnginePredicate('3.51.2').qualified, false);
    assert.equal(evaluateSqliteEnginePredicate('3.46.1').qualified, false);
    assert.equal(evaluateSqliteEnginePredicate('3.44.6').qualified, false, '3.44.6 requires explicit backport qualification');
    assert.equal(evaluateSqliteEnginePredicate('3.50.7').qualified, false, '3.50.7 requires explicit backport qualification');

    const validBackport3446 = {
      version: '3.44.6',
      imageDigest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      note: 'Debian corrected backport CVE-verified',
    };
    assert.equal(evaluateSqliteEnginePredicate('3.44.6', { qualifiedBackport: validBackport3446 }).qualified, true);
    assert.equal(
      evaluateSqliteEnginePredicate('3.50.7', {
        qualifiedBackport: { ...validBackport3446, version: '3.50.7' },
      }).qualified,
      true,
    );
    // Undocumented backport version (e.g. Node 22's 3.46.1) MUST be refused even with backport metadata!
    assert.equal(
      evaluateSqliteEnginePredicate('3.46.1', {
        qualifiedBackport: { ...validBackport3446, version: '3.46.1' },
      }).qualified,
      false,
      'unlisted backport version 3.46.1 must never pass the D-9 A predicate',
    );
    // Unreadable engine version string is refused
    assert.equal(evaluateSqliteEnginePredicate('not-a-version').qualified, false);

    // 3. Full durable SQLite kernel durably advertises ALL five local-live profiles & ratified claims
    const dir = mkdtempSync(join(tmpdir(), 'cm-l3bs-gate-profiles-'));
    const dbPath = join(dir, 'local-live-profiles.db');
    try {
      const k = createSqliteKernel({
        path: dbPath,
        moduleId: 'engram-live',
        incarnation: 'l3bs-profiles-inc',
        cursorSecret: 's-l3bs-profiles',
        durable: { journal: true, fences: true, generations: true, lifecycle: true },
      });
      try {
        const claims = k.profiles(true);
        const ids = claims.map((c) => c.profile);
        assert.equal(satisfiesRequirements(ids, 'local-live'), true, 'all five local-live profiles must be durably advertised');
        const genClaims = claims.filter(
          (c): c is GenerationFamilyClaim =>
            c.profile === 'generations-v1' ||
            c.profile === 'leased-snapshots-v1' ||
            c.profile === 'leased-snapshots-v2',
        );
        assert.equal(satisfiesClaimRequirements(genClaims, 'local-live'), true, 'ratified local-live generation claims must match');
      } finally {
        k.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
