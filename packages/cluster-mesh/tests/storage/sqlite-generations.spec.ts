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
import { createHash } from 'node:crypto';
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
import type { GenerationHandle } from '../../src/storage/generations.js';
import type { ScopedRuntime } from '../../src/storage/scope-runtime.js';
import {
  ADVERTISED_SQLITE_NODE_LINES,
  createInMemoryPrivateKeyProvider,
  createSqliteKernel,
  evaluateSqliteEnginePredicate,
  probeCurrentNodeSqliteLine,
  SQLITE_QUALIFIED_BACKPORT_VERSIONS,
  type SqliteKernel,
  type SqlitePrivateKeyProvider,
} from '../../src/storage/sqlite/index.js';
import { openSqliteEngine, SQLITE_MIN_ENGINE } from '../../src/storage/sqlite/engine.js';
import { generationDescriptorDigest } from '../../src/storage/descriptor.js';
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
    let committedBeforeDropGen = '';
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

      // Actual commit-before-response loss: SQLite COMMIT succeeds, then post-commit hook drops response before caller sees it
      k1.generations!.setPostCommitHook(() => {
        k1.generations!.setPostCommitHook(undefined);
        const e1l = k1.engine.db
          .prepare('SELECT tip FROM cm_gen_e1l WHERE lineage = ?')
          .get(predHandle.generation) as { tip: string } | undefined;
        committedBeforeDropGen = e1l?.tip ?? '';
        throw new Error('connection dropped before rebase response');
      });
      await assert.rejects(
        () => g.rebase(predHandle, { producerGenerationId: 'prod-1' }, creds1),
        /connection dropped before rebase response/,
        'caller must see error when response is lost after SQLite COMMIT',
      );
      assert.ok(committedBeforeDropGen.startsWith('gen-'), 'rebase successor committed durably before response loss');

      // Acquire v1 & v2 pins on G1
      v1PinForCorrupt = await v1.pin(['repo:adv'], 60_000);
      v2PinForCorrupt = await v2.pin(['repo:adv'], 60_000);

      // Rotate fence to epoch 2 (simulating renewed fence after restart)
      k1.rotateFence(scope, { fenceId: 'writer-1', epoch: '2' });
    } finally {
      k1.close();
    }

    // Reopen and retry rebase with renewed fence (epoch 2): MUST recover exact committed successor without minting another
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
      assert.equal(recovered.generation, committedBeforeDropGen, 'commit-before-response retry recovers exact committed successor across restart');
      assert.deepEqual([...recovered.droppedRecords], ['ref:main']);
      const e2Count = Number(
        (k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_e2 WHERE predecessor = ?').get(predHandle.generation) as { c: number }).c,
      );
      assert.equal(e2Count, 1, 'recovery must not re-execute or duplicate E2');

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
          error.message.includes('minimum is 99.0.0') &&
          !error.message.includes('Node.js'),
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
    assert.match(
      evaluateSqliteEnginePredicate('3.51.2').reason ?? '',
      /minimum is 3\.51\.3 \(Node\.js 24\.15\.0 or 25\.9\.0\) \(or qualified 3\.44\.6\/3\.50\.7 backport\)/,
    );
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

  // BLOCKER 8 & Engram L4b ruling: External disposable-key provider seam for private E2, E3, and metadata
  // (keys remain strictly outside SQLite; Row 22 L4b-H in h2a supplies the host provider)
  it('protects private E2 digest, effective producer, E3 report, and metadata under an external disposable key provider and verifies destruction on private purge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-disposable-key-'));
    const path = join(dir, 'disposable-key.db');
    const incarnation = 's2g-priv-key-1';
    const scope = { tenantId: 'tenant-s2g', workspaceId: 'ws-priv-key' };
    const grant = liveGrant({ token: 's2g-priv-key-grant', scope });
    const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const canonicalJcs = (value: unknown): string => {
      if (value === null || typeof value !== 'object') return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJcs(v)).join(',')}]`;
      const rec = value as Record<string, unknown>;
      return `{${Object.keys(rec)
        .filter((k) => rec[k] !== undefined)
        .sort(cmp)
        .map((k) => `${JSON.stringify(k)}:${canonicalJcs(rec[k])}`)
        .join(',')}}`;
    };

    // External test key provider (simulating h2a Row 22 L4b-H outside SQLite)
    const innerKeyProvider = createInMemoryPrivateKeyProvider();
    let blockDestroy = false;
    const externalKeyProvider: SqlitePrivateKeyProvider = {
      getKey: (sk, vr) => innerKeyProvider.getKey(sk, vr),
      ensureKey: (sk, vr) => innerKeyProvider.ensureKey(sk, vr),
      listScopeKeys: (sk) => innerKeyProvider.listScopeKeys(sk),
      destroyKey: (sk, vr) => (blockDestroy ? false : innerKeyProvider.destroyKey(sk, vr)),
      hasKey: (sk, vr) => innerKeyProvider.hasKey(sk, vr),
    };

    const openKernel = (provider: SqlitePrivateKeyProvider = externalKeyProvider) =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        incarnation,
        cursorSecret: 's2g-priv-secret',
        durable: { journal: true, fences: true, generations: true, privateKeyProvider: provider },
        generation: {
          descriptor: LIVE_DESCRIPTOR,
          fencing: 'none',
        },
      });

    let privPredecessor!: GenerationHandle;
    let privRebasedGen = '';
    const coupled = [[{ kind: 'record' as const, key: 'ref:main' }, { kind: 'projection' as const, key: 'hot:main' }]];
    const rebaseOpts = {
      producerGenerationId: 'prod-priv-secret-77',
      guardedRecords: ['commit:other'],
      coupledGroups: coupled,
    };
    const privMetadata = 'private-pointer-secret-meta-99';

    const k1 = openKernel();
    try {
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime;
      const g1 = b1.generationsExact(GEN_V1_CLAIM);

      // Publish initial committed + private view generations
      const initPub = await g1.begin('pub:v', {});
      await g1.stage(initPub, { records: { 'ref:main': 'r0' }, projections: { 'hot:main': 'h0' }, observationFrontier: { domains: { refs: '1' } } });
      await g1.sealStep(initPub, 10);
      await g1.publish(initPub, { metadata: 'public-pointer-meta-11' });

      const initPriv = await g1.begin('priv:v', {});
      await g1.stage(initPriv, { records: { 'ref:main': 'r0' }, projections: { 'hot:main': 'h0' }, observationFrontier: { domains: { refs: '1' } } });
      await g1.sealStep(initPriv, 10);
      await g1.publish(initPriv, { metadata: privMetadata });

      // Stage stale-base private work bound to a secret producer, then advance priv:v to force rebase
      privPredecessor = await g1.begin('priv:v', { producerGenerationId: 'prod-priv-secret-77' });
      await g1.stage(privPredecessor, {
        records: { 'commit:k-priv': 'val-priv', 'ref:main': 'stale-ref' },
        projections: { 'hot:main': 'stale-hot' },
        observationFrontier: { domains: { refs: '2' } },
      });

      const advPriv = await g1.begin('priv:v', {});
      await g1.stage(advPriv, { records: { 'ref:main': 'r2' }, projections: { 'hot:main': 'h2' }, observationFrontier: { domains: { refs: '3' } } });
      await g1.sealStep(advPriv, 10);
      await g1.publish(advPriv, { metadata: privMetadata });

      const rebased = await g1.rebase(privPredecessor, rebaseOpts);
      assert.equal(rebased.outcome, 'rebased');
      privRebasedGen = rebased.generation;
      assert.deepEqual([...rebased.droppedRecords], ['ref:main']);
      assert.deepEqual([...rebased.droppedProjections], ['hot:main']);

      // Inspect raw SQLite storage:
      // 1) NO key-store table exists inside SQLite; disposable key lives strictly in the external provider
      const keyTables = k1.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
        .all();
      assert.equal(keyTables.length, 0, 'cluster-mesh must never persist a key store table inside SQLite');
      assert.equal(innerKeyProvider.keyCount(), 1, 'external provider must hold the single disposable key for priv:v');

      // 2) Private E2 semantic_options_digest must NOT match unkeyed SHA-256 and must not store plaintext effective_producer
      const unkeyedDigest = createHash('sha256')
        .update(
          canonicalJcs({
            base: { generation: privPredecessor.base.generation, pointerVersion: privPredecessor.base.pointerVersion },
            coupledGroups: [[{ kind: 'projection', key: 'hot:main' }, { kind: 'record', key: 'ref:main' }]],
            guardedRecords: ['commit:other'],
            maxLineageSteps: 16,
            predecessor: privPredecessor.generation,
            producer: 'prod-priv-secret-77',
          }),
        )
        .digest('hex');
      const e2Row = k1.engine.db
        .prepare('SELECT semantic_options_digest, effective_producer FROM cm_gen_e2 WHERE predecessor = ?')
        .get(privPredecessor.generation) as { semantic_options_digest: string; effective_producer: string | null } | undefined;
      assert.ok(e2Row, 'E2 row must exist for rebased predecessor');
      assert.notEqual(e2Row.semantic_options_digest, unkeyedDigest, 'private E2 digest must be keyed HMAC, not unkeyed SHA-256');
      assert.notEqual(e2Row.effective_producer, 'prod-priv-secret-77', 'private E2 must not expose plaintext effective_producer');

      // 3) Private E3 must not store plaintext dropped record/projection keys
      const e3Row = k1.engine.db
        .prepare('SELECT dropped_records_json, dropped_projections_json FROM cm_gen_e3 WHERE predecessor = ?')
        .get(privPredecessor.generation) as { dropped_records_json: string; dropped_projections_json: string } | undefined;
      assert.ok(e3Row, 'E3 row must exist for rebased predecessor');
      assert.equal(e3Row.dropped_records_json.includes('ref:main'), false, 'private E3 must not store plaintext dropped records');
      assert.equal(e3Row.dropped_projections_json.includes('hot:main'), false, 'private E3 must not store plaintext dropped projections');

      // 4) Private view metadata in cm_gen_views must not be stored in plaintext, while committed metadata remains readable
      const privViewRow = k1.engine.db
        .prepare('SELECT metadata FROM cm_gen_views WHERE view_name = ?')
        .get('priv:v') as { metadata: string | null } | undefined;
      assert.ok(privViewRow?.metadata, 'private view row must persist sealed metadata');
      assert.equal(privViewRow.metadata.includes(privMetadata), false, 'private view metadata must be encrypted at rest');
    } finally {
      k1.close();
    }

    // Reopen WITHOUT the external key provider -> unsealing private metadata & E2/E3 MUST fail (keys stay outside DB!)
    const kWithoutKey = openKernel(createInMemoryPrivateKeyProvider());
    try {
      const bNoKey = kWithoutKey.bindNew(grant) as unknown as ScopedRuntime;
      const gNoKey = bNoKey.generationsExact(GEN_V1_CLAIM);
      assert.equal((await gNoKey.pointer('pub:v')).metadata, 'public-pointer-meta-11');
      await expectCode(
        () => gNoKey.pointer('priv:v'),
        'unavailable',
        'reopening without external disposable key must refuse to unseal private metadata',
      );
      await expectCode(
        () => gNoKey.rebase(privPredecessor, rebaseOpts),
        'unavailable',
        'reopening without external disposable key must refuse to unseal private E2/E3 evidence',
      );
    } finally {
      kWithoutKey.close();
    }

    // Restart WITH the external key provider BEFORE private purge: restart-safe recovery must unseal E2, E3, and metadata cleanly
    const k2 = openKernel();
    try {
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime;
      const g2 = b2.generationsExact(GEN_V1_CLAIM);

      assert.equal((await g2.pointer('priv:v')).metadata, privMetadata, 'private pointer metadata recovers across restart');
      assert.equal((await g2.pointer('pub:v')).metadata, 'public-pointer-meta-11');

      const recovered = await g2.rebase(privPredecessor, rebaseOpts);
      assert.equal(recovered.outcome, 'rebased');
      assert.equal(recovered.generation, privRebasedGen);
      assert.deepEqual([...recovered.droppedRecords], ['ref:main']);
      assert.deepEqual([...recovered.droppedProjections], ['hot:main']);

      // Private purge must verify external disposable key destruction; if external destruction fails, purge fails & rolls back SQLite cleanly
      blockDestroy = true;
      const purgeCtx = {
        moduleId: 'engram-live',
        scope,
        storeIncarnation: incarnation,
        requiredOperation: 'maintain' as const,
        fence: null,
        descriptorDigest: generationDescriptorDigest(LIVE_DESCRIPTOR),
        descriptor: LIVE_DESCRIPTOR,
        kernelClock: () => new Date().toISOString(),
        assertCommitAuthority: async () => undefined,
      };
      await assert.rejects(() => k2.generations!.purgeViewGenerations(purgeCtx, 'priv:v', 'private'));
      blockDestroy = false;
      assert.equal(innerKeyProvider.keyCount(), 1, 'failed private purge must leave external key and roll back SQLite cleanly');
      assert.equal(
        Number((k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_views WHERE view_name = ?').get('priv:v') as { c: number }).c),
        1,
        'failed private purge must roll back SQLite view deletion cleanly',
      );

      // Now execute real private purge -> verifies external key + E2 + E3 + registry + metadata destruction
      await k2.generations!.purgeViewGenerations(purgeCtx, 'priv:v', 'private');
      assert.equal(innerKeyProvider.keyCount(), 0, 'private purge must destroy external disposable key');
      assert.equal(Number((k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_e2').get() as { c: number }).c), 0);
      assert.equal(Number((k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_e3').get() as { c: number }).c), 0);
      assert.equal(
        Number((k2.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_views WHERE view_name = ?').get('priv:v') as { c: number }).c),
        0,
      );
    } finally {
      k2.close();
    }

    // Reopen AFTER private purge -> returns retired-unavailable / private-disposed and never leaks
    const k3 = openKernel();
    try {
      const b3 = k3.bindNew(grant) as unknown as ScopedRuntime;
      const g3 = b3.generationsExact(GEN_V1_CLAIM);
      const afterPurge = await g3.rebase(privPredecessor, rebaseOpts);
      assert.equal(afterPurge.outcome, 'retired-unavailable');
      assert.equal(afterPurge.retiredReason, 'private-disposed');
    } finally {
      k3.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F1: without an injected provider the backend must fail closed, never fabricate an ephemeral key.
  it('fails closed without an injected private key provider and refuses to mint over sealed rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-f1-'));
    const path = join(dir, 'f1.db');
    const incarnation = 's2g-f1-inc-1';
    const scope = { tenantId: 'tenant-f1', workspaceId: 'ws-f1' };
    const grant = liveGrant({ token: 's2g-f1-grant', scope });
    const openKernel = (provider?: SqlitePrivateKeyProvider) =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        incarnation,
        cursorSecret: 's2g-f1-secret',
        durable: {
          journal: true,
          fences: true,
          generations: true,
          ...(provider ? { privateKeyProvider: provider } : {}),
        },
        generation: { descriptor: LIVE_DESCRIPTOR, fencing: 'none' },
      });
    const genOf = (k: SqliteKernel) =>
      (k.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);

    const kNo = openKernel();
    try {
      const g = genOf(kNo);
      await expectCode(
        () => g.begin('priv:v', {}),
        'unavailable',
        'private begin without an injected provider must refuse instead of minting an ephemeral key',
      );
      const pub = await g.begin('pub:v', {});
      await g.stage(pub, { records: { 'ref:main': 'r0' }, observationFrontier: { domains: { refs: '1' } } });
      await g.sealStep(pub, 10);
      await g.publish(pub, { metadata: 'public-meta-f1' });
      assert.equal((await g.pointer('pub:v')).metadata, 'public-meta-f1', 'committed views keep working without a provider');
    } finally {
      kNo.close();
    }

    const providerA = createInMemoryPrivateKeyProvider();
    const kA = openKernel(providerA);
    try {
      const g = genOf(kA);
      const h = await g.begin('priv:v', { producerGenerationId: 'prod-f1-old' });
      await g.stage(h, { records: { 'commit:k-old': 'v-old' } });
    } finally {
      kA.close();
    }

    const providerB = createInMemoryPrivateKeyProvider();
    const kB = openKernel(providerB);
    try {
      const g = genOf(kB);
      await expectCode(
        () => g.begin('priv:v', { producerGenerationId: 'prod-f1-new' }),
        'unavailable',
        'must refuse to mint a fresh key for a view_ref that already has sealed rows',
      );
      assert.equal(providerB.keyCount(), 0, 'no key may be minted over existing sealed rows');
    } finally {
      kB.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F8: sealed values are AAD-bound to their row; swapping within one view must be refused.
  it('binds sealed producer values to their row so an in-view swap fails authentication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-f8-'));
    const path = join(dir, 'f8.db');
    const incarnation = 's2g-f8-inc-1';
    const scope = { tenantId: 'tenant-f8', workspaceId: 'ws-f8' };
    const grant = liveGrant({ token: 's2g-f8-grant', scope });
    const provider = createInMemoryPrivateKeyProvider();
    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation,
      cursorSecret: 's2g-f8-secret',
      durable: { journal: true, fences: true, generations: true, privateKeyProvider: provider },
      generation: { descriptor: LIVE_DESCRIPTOR, fencing: 'none' },
    });
    try {
      const g = (k.bindNew(grant) as unknown as ScopedRuntime).generationsExact(GEN_V1_CLAIM);
      const init = await g.begin('priv:v', {});
      await g.stage(init, { records: { 'ref:main': 'r0' }, observationFrontier: { domains: { refs: '1' } } });
      await g.sealStep(init, 10);
      await g.publish(init, { metadata: 'meta-f8' });
      const hA = await g.begin('priv:v', { producerGenerationId: 'prod-f8-a' });
      await g.stage(hA, { records: { 'commit:k-a': 'va' } });
      const hB = await g.begin('priv:v', { producerGenerationId: 'prod-f8-b' });
      await g.stage(hB, { records: { 'commit:k-b': 'vb' } });
      const adv = await g.begin('priv:v', {});
      await g.stage(adv, { records: { 'ref:main': 'r2' }, observationFrontier: { domains: { refs: '2' } } });
      await g.sealStep(adv, 10);
      await g.publish(adv, { metadata: 'meta-f8' });

      const rows = k.engine.db
        .prepare('SELECT producer_id AS producerId, sealed_producer AS sealedProducer FROM cm_gen_producers WHERE sealed_producer IS NOT NULL')
        .all() as unknown as readonly { producerId: string; sealedProducer: string }[];
      assert.equal(rows.length, 2, 'both producer lineages must carry sealed producer values');
      const upd = k.engine.db.prepare('UPDATE cm_gen_producers SET sealed_producer = ? WHERE producer_id = ?');
      upd.run(rows[1]!.sealedProducer, rows[0]!.producerId);
      upd.run(rows[0]!.sealedProducer, rows[1]!.producerId);

      await expectCode(
        () => g.rebase(hA, { producerGenerationId: 'prod-f8-a' }),
        'unavailable',
        'swapped sealed_producer within one view must fail AAD authentication, not silently rebind',
      );
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // MAJOR 1: Indexed base+overlay storage without full-map JSON materialization + work accounting & deadline enforcement through commit
  it('stores published and staged entries via indexed base-plus-overlay without full-map JSON materialization and enforces rebase deadlines through commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-indexed-overlay-'));
    const path = join(dir, 'indexed-overlay.db');
    let clockMs = 1_770_000_000_000;
    const scope = { tenantId: 'tenant-s2g', workspaceId: 'ws-overlay' };
    const grant = liveGrant({ token: 's2g-overlay-grant', scope });
    const k = createSqliteKernel({
      path,
      moduleId: 'engram-live',
      incarnation: 's2g-overlay-1',
      cursorSecret: 's2g-overlay-secret',
      now: () => new Date(clockMs).toISOString(),
      durable: {
        journal: true,
        fences: true,
        scheduler: { nowMs: () => clockMs },
        generations: {
          rebaseMaxima: {
            maxExaminedRows: 8,
            maxExaminedBytes: 1024,
            maxComparisonBytes: 1024,
            maxDependencyEdges: 32,
            maxOutputBytes: 1024,
            maxTransactionDurationMs: 50,
          },
        },
      },
      generation: {
        descriptor: LIVE_DESCRIPTOR,
        fencing: 'none',
      },
    });

    try {
      const bound = k.bindNew(grant) as unknown as ScopedRuntime;
      const g = bound.generationsExact(GEN_V1_CLAIM);
      const v1 = bound.leasedSnapshotsV1(LEASE_V1_CLAIM);
      const v2 = bound.leasedSnapshotsV2(LEASE_V2_CLAIM);

      // Publish 300 immutable historical records (~30 KB) + 1 mutable ref + 1 dependent projection
      const histRecords: Record<string, string> = { 'ref:hot': 'hot-0' };
      for (let i = 0; i < 300; i += 1) {
        histRecords[`commit:hist-${String(i).padStart(3, '0')}`] = `payload-value-${String(i).padStart(3, '0')}-${'x'.repeat(64)}`;
      }
      const g1 = await g.begin('v-large', {});
      await g.stage(g1, {
        records: histRecords,
        projections: { 'summary:hist-000': 'sum-0' },
        observationFrontier: { domains: { refs: '1' } },
      });
      await g.sealStep(g1, 500);
      await g.publish(g1, { metadata: 'G1-300' });

      // Must NOT materialize entire historical JSON maps into cm_gen_generations
      const g1Row = k.engine.db
        .prepare(
          'SELECT content_json, content_projections_json, content_memberships_json, content_relationships_json FROM cm_gen_generations WHERE generation = ?',
        )
        .get(g1.generation) as
        | {
            content_json: string | null;
            content_projections_json: string | null;
            content_memberships_json: string | null;
            content_relationships_json: string | null;
          }
        | undefined;
      assert.ok(g1Row, 'G1 row must exist');
      assert.equal(g1Row.content_json, null, 'G1 must not materialize content_json');
      assert.equal(g1Row.content_projections_json, null, 'G1 must not materialize content_projections_json');
      assert.equal(g1Row.content_memberships_json, null, 'G1 must not materialize content_memberships_json');
      assert.equal(g1Row.content_relationships_json, null, 'G1 must not materialize content_relationships_json');

      const indexedCount = Number(
        (k.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_published_entries').get() as { c: number }).c,
      );
      assert.ok(indexedCount >= 302, 'indexed base-plus-overlay rows must be populated');

      // Stage stale 1-key delta against G1 BEFORE G2 publishes
      const stale = await g.begin('v-large', {});
      await g.stage(stale, {
        records: { 'ref:stale': 's-1' },
        observationFrontier: { domains: { refs: '2' } },
      });

      // Publish 1-key delta G2 updating ref:hot = 'hot-1'
      const g2 = await g.begin('v-large', {});
      await g.stage(g2, {
        records: { 'ref:hot': 'hot-1' },
        observationFrontier: { domains: { refs: '2' } },
      });
      await g.sealStep(g2, 5);
      await g.publish(g2, { metadata: 'G2-delta' });

      const pinG2v1 = await v1.pin(['v-large'], 60_000);
      const pinG2v2 = await v2.pin(['v-large'], 60_000);

      // Tombstone ref:hot in G3 while pins keep 'hot-1'
      const g3 = await g.begin('v-large', {});
      await g.stage(g3, {
        records: { 'ref:hot': null },
        observationFrontier: { domains: { refs: '3' } },
      });
      await g.sealStep(g3, 5);
      await g.publish(g3, { metadata: 'G3-tombstone' });

      // Point reads over base + overlay + pins
      assert.equal(await g.readRecord('v-large', 'commit:hist-123'), histRecords['commit:hist-123']);
      assert.equal(await g.readRecord('v-large', 'ref:hot'), null);
      assert.equal(await g.readProjection('v-large', 'summary:hist-000'), 'sum-0');
      assert.equal(await v1.readPinned(pinG2v1, 'v-large', 'ref:hot'), 'hot-1');
      assert.equal(await v2.readPinned(pinG2v2, 'v-large', 'ref:hot'), 'hot-1');
      assert.equal(await v2.readPinned(pinG2v2, 'v-large', 'commit:hist-299'), histRecords['commit:hist-299']);

      // Rebase the 1-key delta across G2 & G3 under tight bounds (8 rows, 1024 bytes) -> must succeed without touching 300 historical keys!
      const rebased = await g.rebase(stale, {});
      assert.equal(rebased.outcome, 'rebased');

      // Now stage another 1-key delta at G1-like stale base (at G2), publish G4, and inject clock overrun RIGHT BEFORE COMMIT
      const beforeDeadline = await g.begin('v-large', {});
      await g.stage(beforeDeadline, {
        records: { 'ref:late': 'v-late' },
        observationFrontier: { domains: { refs: '4' } },
      });
      const g4 = await g.begin('v-large', {});
      await g.stage(g4, { records: { 'ref:other': 'o4' }, observationFrontier: { domains: { refs: '4' } } });
      await g.sealStep(g4, 5);
      await g.publish(g4, { metadata: 'G4-advance' });

      const tipBeforeCount = Number((k.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_e2').get() as { c: number }).c);
      k.generations!.setPreCommitHook(() => {
        clockMs += 100;
      });
      try {
        await expectCode(
          () => g.rebase(beforeDeadline, {}),
          'capacity-exceeded',
          'rebase overrun right before commit must abort with capacity-exceeded',
        );
      } finally {
        k.generations!.setPreCommitHook(undefined);
      }
      assert.equal(
        Number((k.engine.db.prepare('SELECT COUNT(*) AS c FROM cm_gen_e2').get() as { c: number }).c),
        tipBeforeCount,
        'deadline-aborted rebase must leave zero E2/successor mutation',
      );
      assert.equal(await g.state('v-large', beforeDeadline.generation), 'staging');
    } finally {
      k.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // MAJOR 4: Persist and recover file store incarnation without explicit incarnation + reject incompatible reopenings
  it('persists and recovers store incarnation when reopened without an explicit incarnation and rejects mismatched reopenings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-s2g-incarnation-'));
    const path = join(dir, 'incarnation.db');
    const scope = { tenantId: 'tenant-s2g', workspaceId: 'ws-inc-default' };
    const grant = liveGrant({ token: 'g-inc-default', scope });

    const openDefault = (incarnation?: string) =>
      createSqliteKernel({
        path,
        moduleId: 'engram-live',
        ...(incarnation !== undefined ? { incarnation } : {}),
        cursorSecret: 's2g-inc-secret',
        durable: { journal: true, fences: true, generations: true, lifecycle: true },
        generation: {
          descriptor: LIVE_DESCRIPTOR,
          fencing: 'none',
        },
      });

    let firstIncarnation = '';
    const k1 = openDefault();
    try {
      firstIncarnation = k1.incarnation;
      assert.ok(firstIncarnation.length > 0);
      const b1 = k1.bindNew(grant) as unknown as ScopedRuntime & {
        journalRead(consumer: string, after: number, limit: number): Promise<{ events: readonly { seq: number; eventId: string }[]; watermark: number }>;
      };
      const g1 = b1.generationsExact(GEN_V1_CLAIM);
      const h1 = await g1.begin('v-inc');
      await g1.stage(h1, { records: { 'commit:inc-1': 'val-inc-1' } });
      await g1.sealStep(h1, 5);
      await g1.publish(h1, { metadata: 'M-inc-1' });

      await b1.commitAtomic({
        guards: [],
        records: [],
        appends: [{ chainId: 'inc-chain', record: { id: 'e1', bytes: '{}', hash: 'he1' }, expectation: { kind: 'absent', allocation: '0' } }],
        updates: [],
        relationships: [],
        barriers: [],
        purgeIntents: [],
        indexWrites: [],
      });
    } finally {
      k1.close();
    }

    // Reopen WITHOUT explicit incarnation -> MUST recover exact persisted store incarnation, generations, and journal stream!
    const k2 = openDefault();
    try {
      assert.equal(k2.incarnation, firstIncarnation, 'reopen without explicit incarnation must recover persisted file incarnation');
      const b2 = k2.bindNew(grant) as unknown as ScopedRuntime & {
        journalRead(consumer: string, after: number, limit: number): Promise<{ events: readonly { seq: number; eventId: string }[]; watermark: number }>;
      };
      const g2 = b2.generationsExact(GEN_V1_CLAIM);
      assert.equal(await g2.readRecord('v-inc', 'commit:inc-1'), 'val-inc-1');
      assert.equal((await g2.pointer('v-inc')).version, 1);

      const j2 = await b2.journalRead('c-inc', 0, 10);
      assert.equal(j2.events.length, 1);
      assert.equal(j2.events[0]!.seq, 1);

      // Mismatched journal appendSegment must reject rather than reusing the existing scope stream under a foreign incarnation
      assert.throws(
        () =>
          k2.journal!.appendSegment(scope, 'foreign-inc-999', {
            commitId: 'c-bad',
            committedAt: new Date().toISOString(),
            segmentCount: 1,
          }),
        CanonicalOwnershipError,
      );
    } finally {
      k2.close();
    }

    // Reopen WITH mismatched explicit incarnation -> MUST reject loudly!
    try {
      assert.throws(
        () => openDefault('incompatible-incarnation-999'),
        (error: unknown) => error instanceof CanonicalOwnershipError && error.code === 'open-refused',
        'mismatched explicit incarnation on reopen must be refused',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
