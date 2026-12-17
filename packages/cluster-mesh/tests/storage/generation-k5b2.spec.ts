// K5b-2 (row 14b-2) composition, binding, advertisement, acquisition, indexed runtime
// and discriminating shared corpus (SPEC_L3A v4.2 §§8.3, 12.2, 15, 16.1; plan/09 L3b-S;
// Astra GL1 named RED: generation-pin-survives-rebase).

import assert from 'node:assert/strict';
import { describe, expect, it } from 'vitest';
import { createKernel, type ScopedRuntime } from '../../src/storage/index.js';
import { MemoryBackend, createIndexedBackendScopeState, type GenerationBackendPort } from '../../src/storage/backend.js';
import { RootMutationCoordinator } from '../../src/storage/mutation-coordinator.js';
import { createRootStagedKernel } from '../../src/storage/staged-factory.js';
import {
  DEFAULT_REBASE_BACKEND_MAXIMA,
  type GenerationCompositionOptions,
  type GenerationPinV2,
  type GenerationsPort,
  type LeasedSnapshotsV1Port,
  type LeasedSnapshotsV2Port,
  type QualifiedAuthorityCommitContext,
  type QualifiedAuthorityReadContext,
  type RebasedGenerationHandle,
  type RetiredGenerationRebaseResult,
  type WriterFence,
} from '../../src/storage/contracts.js';
import { generationDescriptorDigest, type GenerationDescriptorConfig } from '../../src/storage/descriptor.js';
import { IndexedGenerationRuntime, type IndexedGenerationAccess } from '../../src/storage/generations-indexed.js';
import {
  isStorageDeniedReason,
  isStorageError,
  StorageDeniedError,
} from '../../src/storage/errors.js';
import {
  CONSUMER_CLAIM_REQUIREMENTS,
  CONSUMER_REQUIREMENTS,
  GENERATION_FAMILY_CATALOGUE,
  PROFILE_IDS,
  satisfiesClaimRequirements,
  type GenerationFamilyClaim,
} from '../../src/storage/profiles.js';
import { expectCode } from './atomic-corpus.js';
import { grantFor } from './authority-corpus.js';
import {
  beginCapturesBaseCase,
  expectReason,
  leasedPinCase,
  sealAll,
  sealPublishAtomicCase,
  staleBaseRaceCase,
  type GenerationFixture,
  type GenerationHandleShape,
  type GenerationTarget,
} from './generation-corpus.js';
import { TestGenerationStore } from './reference-store.js';
import {
  DEFAULT_LEASE_POLICY_V2,
  TestIndexedGenerationBackend,
  type TestIndexedGenerationBackendOptions,
} from './reference-indexed-generations.js';

const CLAIM_GEN = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'generations-v1')!;
const CLAIM_V1 = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v1')!;
const CLAIM_V2 = GENERATION_FAMILY_CATALOGUE.find((c) => c.profile === 'leased-snapshots-v2')!;

const expectDeniedNoReason = async (operation: () => unknown, message: string): Promise<void> => {
  try {
    await operation();
  } catch (error) {
    assert.ok(isStorageError(error), `${message}: expected storage error, got ${String(error)}`);
    assert.equal(error.code, 'denied', message);
    assert.equal((error as { readonly reason?: unknown }).reason, undefined, `${message}: reason must be undefined`);
    return;
  }
  assert.fail(`${message}: expected denied with undefined reason, but succeeded`);
};

/** Rule 1.1 denials must name the barrier that denied: an unasserted message
 * lets "unavailable", "invalid" and "stale" all pass the same test. */
const expectDeniedMessage = async (operation: () => unknown, expected: string, message: string): Promise<void> => {
  try {
    await operation();
  } catch (error) {
    assert.ok(isStorageError(error), `${message}: expected storage error, got ${String(error)}`);
    assert.equal(error.code, 'denied', message);
    assert.equal(error.message, expected, `${message}: denial message`);
    return;
  }
  assert.fail(`${message}: expected denied, but succeeded`);
};

const expectSyncCode = (operation: () => unknown, code: string, message: string): void => {
  try {
    operation();
  } catch (error) {
    assert.ok(isStorageError(error), `${message}: expected storage error, got ${String(error)}`);
    assert.equal(error.code, code, message);
    return;
  }
  assert.fail(`${message}: expected synchronous ${code}`);
};

const makeGrant = (overrides: Parameters<typeof grantFor>[0] = {}) =>
  grantFor({
    token: `tok-${Math.random().toString(36).slice(2)}`,
    moduleId: 'engram-live',
    operations: ['read', 'write', 'publish', 'maintain'],
    ...overrides,
  });

const sealAllPort = async (g: GenerationsPort, handle: GenerationHandleShape, fence?: WriterFence): Promise<number> => {
  const creds = fence ? { fence } : undefined;
  for (let steps = 1; steps <= 64; steps++) {
    if ((await g.sealStep(handle, 1, creds)).state === 'sealed') return steps;
  }
  return assert.fail('sealing did not converge');
};

const createIndexedFixture = (opts: {
  backendOptions?: TestIndexedGenerationBackendOptions;
  generation?: GenerationCompositionOptions;
  moduleId?: string;
  incarnation?: string;
  startIso?: string;
  separateBackendClock?: boolean;
  /** Composition fence registry: fenced generations require one (kernel.ts). */
  fence?: (fence: WriterFence) => void;
} = {}) => {
  let kernelNow = Date.parse(opts.startIso ?? '2026-12-10T00:00:00.000Z');
  let backendNow = kernelNow;
  const backend = new TestIndexedGenerationBackend({
    ...opts.backendOptions,
    ...(opts.separateBackendClock ? { backendClock: () => new Date(backendNow).toISOString() } : {}),
  });
  const mem = new MemoryBackend(undefined, undefined, backend);
  const kernel = createKernel({
    moduleId: opts.moduleId ?? 'engram-live',
    incarnation: opts.incarnation ?? 'inc-k5b2-1',
    backend: mem,
    now: () => new Date(kernelNow).toISOString(),
    generation: opts.generation,
    ...(opts.fence ? { coordinator: new RootMutationCoordinator(mem, { fence: (_grant, fence) => opts.fence!(fence) }) } : {}),
  });
  const grant = makeGrant({ moduleId: opts.moduleId ?? 'engram-live' });
  const bound = kernel.bindNew(grant);

  const descDigest = opts.generation?.descriptor ? generationDescriptorDigest(opts.generation.descriptor) : null;
  const commitCtx = (op: 'write' | 'publish' | 'maintain' = 'maintain', fence: WriterFence | null = null): QualifiedAuthorityCommitContext => ({
    moduleId: kernel.moduleId,
    scope: bound.scope,
    storeIncarnation: kernel.incarnation,
    requiredOperation: op,
    fence,
    descriptorDigest: descDigest,
    descriptor: opts.generation?.descriptor ?? null,
    kernelClock: () => new Date(kernelNow).toISOString(),
    assertCommitAuthority: async () => { bound.requireOperation(op); },
  });

  const fixture: GenerationFixture = {
    capability: (profile) => bound.capability(profile),
    open: (): GenerationTarget => {
      const gen = bound.generationsExact(CLAIM_GEN);
      const v1 = bound.leasedSnapshotsV1();
      return {
        begin: (view) => gen.begin(view),
        stage: (h, input) => gen.stage(h, input),
        sealStep: (h, budget) => gen.sealStep(h, budget),
        publish: (h, input) => gen.publish(h, input),
        abort: (h) => gen.abort(h),
        rebase: async (h) => {
          const res = await gen.rebase(h);
          assert.equal(res.outcome, 'rebased');
          return res;
        },
        state: (v, id) => gen.state(v, id),
        pointer: (v) => gen.pointer(v),
        readRecord: (v, k) => gen.readRecord(v, k),
        readProjection: (v, k) => gen.readProjection(v, k),
        receipt: (v, id) => gen.receipt(v, id),
        journal: (v) => gen.journal(v),
        dispose: (v) => gen.dispose(v),
        pin: (views, ttlMs) => v1.pin(views, ttlMs),
        readPinned: (pin, v, k) => v1.readPinned(pin, v, k),
        release: (pin) => v1.release(pin),
      };
    },
    advance: (ms) => {
      kernelNow += ms;
      backendNow += ms;
    },
    failNextCommit: () => backend.failNextCommit(),
    dropGeneration: (id) => backend.corruptGeneration(id),
  };

  return {
    kernel,
    mem,
    backend,
    bound,
    grant,
    fixture,
    commitCtx,
    nowIso: () => new Date(kernelNow).toISOString(),
    backendNowIso: () => new Date(backendNow).toISOString(),
    advanceKernel: (ms: number) => { kernelNow += ms; },
    advanceBackend: (ms: number) => { backendNow += ms; },
    advanceBoth: (ms: number) => { kernelNow += ms; backendNow += ms; },
  };
};

const createLegacyFixture = (qualified?: readonly string[]) => {
  let now = Date.parse('2026-12-10T00:00:00.000Z');
  const store = new TestGenerationStore(qualified);
  const kernel = createKernel({
    moduleId: 'engram-live',
    backend: new MemoryBackend(undefined, store),
    now: () => new Date(now).toISOString(),
  });
  const bound = kernel.bindNew(makeGrant());
  return {
    kernel,
    store,
    bound,
    advance: (ms: number) => { now += ms; },
  };
};

// ============================================================================
// Astra GL1 first named RED + K5/E0 corpus on indexed fixture
// ============================================================================

describe('Astra GL1 named RED', () => {
  it('generation-pin-survives-rebase', async () => {
    const ctx = createIndexedFixture({
      generation: {
        descriptor: {
          recordRules: [
            { prefix: 'commit:', mutability: 'immutable-canonical' },
            { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
          ],
          observationDomains: ['refs'],
          privateViewPrefixes: [],
          allowMutableProjectionTombstones: true,
        },
        requiredClaims: CONSUMER_CLAIM_REQUIREMENTS['local-live'],
      },
    });
    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    // Publish G0
    const g0 = await gen.begin('repo:main');
    await gen.stage(g0, {
      records: { 'ref:main': 'c0', 'commit:c0': 'body-c0' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });

    // Reader acquires a leased-snapshots-v2 pin on G0
    const pinG0 = await v2.pin(['repo:main'], 60_000);
    expect(pinG0.profile).toBe('leased-snapshots-v2');
    expect(pinG0.generations['repo:main']).toBe(g0.generation);
    expect(Object.isFrozen(pinG0)).toBe(true);
    expect(Object.isFrozen(pinG0.boundaryToken)).toBe(true);

    // Historical & hot writers both begin at G0
    const historical = await gen.begin('repo:main');
    const hot = await gen.begin('repo:main');
    await gen.stage(historical, {
      records: { 'commit:c-1': 'body-old', 'ref:main': 'c-stale' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(gen, historical);

    // Hot publishes G1
    await gen.stage(hot, {
      records: { 'ref:main': 'c1', 'commit:c1': 'body-c1' },
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(gen, hot);
    await gen.publish(hot, { metadata: 'G1' });

    // Historical publish against G0 fails, rebases onto G1, seals and publishes G2
    await expectCode(() => gen.publish(historical, { metadata: 'H' }), 'cas-conflict', 'stale base rejected');
    const rebased = await gen.rebase(historical);
    assert.equal(rebased.outcome, 'rebased');
    expect(rebased.base.generation).toBe(hot.generation);
    expect(rebased.droppedRecords).toEqual(['ref:main']);
    await sealAllPort(gen, rebased);
    await gen.publish(rebased, { metadata: 'G2' });

    // Pin on G0 is untouched by rebase and still reads G0 consistently; G0 is protected from disposal
    expect(await v2.readPinned(pinG0, 'repo:main', 'ref:main')).toBe('c0');
    expect(await v2.readPinned(pinG0, 'repo:main', 'commit:c-1')).toBeNull();
    expect(await gen.readRecord('repo:main', 'ref:main')).toBe('c1');
    expect(await gen.readRecord('repo:main', 'commit:c-1')).toBe('body-old');
    const disposedWhilePinned = await gen.dispose('repo:main');
    expect(disposedWhilePinned).not.toContain(g0.generation);
    expect(disposedWhilePinned).toContain(historical.generation);
    expect(disposedWhilePinned).toContain(hot.generation);

    // Pin expires -> denied 'expired', but authenticated reopening recovers exact G0 while G0 is still retained
    ctx.advanceBoth(60_000);
    await expectReason(() => v2.readPinned(pinG0, 'repo:main', 'ref:main'), 'expired', 'expired v2 pin');
    const reopened = await v2.pin(['repo:main'], 60_000, { reopenBoundary: pinG0.boundaryToken });
    expect(reopened.generations['repo:main']).toBe(g0.generation);
    expect(await v2.readPinned(reopened, 'repo:main', 'ref:main')).toBe('c0');

    // Release -> G0 can now be reclaimed, and a subsequent reopen reports 'not-retained'
    await v2.release(reopened);
    expect(await gen.dispose('repo:main')).toContain(g0.generation);
    await expectReason(
      () => v2.pin(['repo:main'], 60_000, { reopenBoundary: reopened.boundaryToken }),
      'not-retained',
      'reopening reclaimed G0 reports not-retained',
    );
  });
});

// ============================================================================
// E0-1..E0-7 on Indexed Fixture (+ Legacy parity for v1 & memory)
// ============================================================================

describe('K5b-2 E0 shared corpus on indexed fixture', () => {
  it('E0-1: begin captures generation and pointer version and the caller cannot refresh the base', async () => {
    await beginCapturesBaseCase(createIndexedFixture().fixture);
  });

  it('E0-2: hot work published as G1 makes a historical publication against G0 fail and a rebase keeps the newer observations (descriptor-less + immutable/mutable twins)', async () => {
    // Byte-identical E0-2 on descriptor-less indexed fixture
    await staleBaseRaceCase(createIndexedFixture().fixture);

    // Immutable twin (SF-3): commit: is immutable-canonical -> byte conflict gives idempotency-conflict
    const immDesc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      observationDomains: ['refs'],
      privateViewPrefixes: [],
      allowMutableProjectionTombstones: false,
    };
    const imm = createIndexedFixture({ generation: { descriptor: immDesc } });
    const gImm = imm.bound.generationsExact(CLAIM_GEN);
    const g0 = await gImm.begin('v-imm');
    await gImm.stage(g0, { records: { 'ref:main': 'c0', 'commit:c0': 'old' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gImm, g0);
    await gImm.publish(g0, { metadata: 'G0' });
    const hist = await gImm.begin('v-imm');
    const hot = await gImm.begin('v-imm');
    await gImm.stage(hist, { records: { 'commit:c-1': 'history', 'ref:main': 'c-stale', 'commit:c0': 'old-revalidated' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gImm, hist);
    await gImm.stage(hot, { records: { 'ref:main': 'c1', 'commit:c1': 'new' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gImm, hot);
    await gImm.publish(hot, { metadata: 'G1' });
    await expectCode(() => gImm.rebase(hist), 'idempotency-conflict', 'immutable commit byte change fails rebase');
    expect(await gImm.state('v-imm', hist.generation)).toBe('sealed');

    // Mutable twin: commit: classified mutable-visibility -> passes and reads 'old-revalidated'
    const mutDesc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'mutable-visibility', observationDomain: 'refs' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      observationDomains: ['refs'],
      privateViewPrefixes: [],
      allowMutableProjectionTombstones: false,
    };
    const mut = createIndexedFixture({ generation: { descriptor: mutDesc } });
    const gMut = mut.bound.generationsExact(CLAIM_GEN);
    const mg0 = await gMut.begin('v-mut');
    await gMut.stage(mg0, { records: { 'ref:main': 'c0', 'commit:c0': 'old' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(gMut, mg0);
    await gMut.publish(mg0, { metadata: 'G0' });
    const mHist = await gMut.begin('v-mut');
    const mHot = await gMut.begin('v-mut');
    await gMut.stage(mHist, { records: { 'commit:c-1': 'history', 'ref:main': 'c-stale', 'commit:c0': 'old-revalidated' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gMut, mHist);
    await gMut.stage(mHot, { records: { 'ref:main': 'c1', 'commit:c1': 'new' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(gMut, mHot);
    await gMut.publish(mHot, { metadata: 'G1' });
    const mReb = await gMut.rebase(mHist);
    assert.equal(mReb.outcome, 'rebased');
    await sealAllPort(gMut, mReb);
    await gMut.publish(mReb, { metadata: 'G2' });
    expect(await gMut.readRecord('v-mut', 'commit:c0')).toBe('old-revalidated');
    expect(await gMut.readRecord('v-mut', 'ref:main')).toBe('c1');
  });

  it('E0-3: sealing freezes input and publication changes pointer metadata projections receipt and journal visibility atomically', async () => {
    await sealPublishAtomicCase(createIndexedFixture().fixture);
  });

  it('E0-4 & E0-5: a leased pin keeps a retained generation readable until release or expiry and never extends a superseded writer (v1 contract on both fixtures + mandatory disposal/purge twins)', async () => {
    await leasedPinCase(createIndexedFixture().fixture);

    // leasedPinV1ContractCase on BOTH legacy and indexed fixtures
    const runV1Contract = async (kind: 'legacy' | 'indexed') => {
      const noV1 = kind === 'legacy'
        ? createLegacyFixture(['generations-v1']).bound
        : createIndexedFixture({ backendOptions: { claims: [CLAIM_GEN] } }).bound;
      expectSyncCode(() => noV1.leasedSnapshotsV1(), 'unsupported-profile', `${kind}: leasedSnapshotsV1 throws synchronously without v1`);

      const full = kind === 'legacy' ? createLegacyFixture() : createIndexedFixture();
      const v1: LeasedSnapshotsV1Port = full.bound.leasedSnapshotsV1();
      await expectCode(() => v1.readPinned({ pin: 'pin-missing', generations: { v: null }, expiresAt: '2099-01-01T00:00:00.000Z' }, 'v', 'k'), 'not-found', `${kind}: unknown pin`);
      await expectCode(() => v1.release({ pin: 'pin-missing', generations: { v: null }, expiresAt: '2099-01-01T00:00:00.000Z' }), 'not-found', `${kind}: unknown pin release`);

      // v1 has NO 7-day TTL ceiling
      const longPin = await v1.pin(['v-long'], 604_800_001);
      expect(longPin.generations['v-long']).toBeNull();
      await v1.release(longPin);

      // Ordinary auth denial -> denied with reason === undefined
      const writeOnly = full.kernel.bindNew(makeGrant({ operations: ['write'] }));
      const wV1 = writeOnly.leasedSnapshotsV1();
      await expectDeniedNoReason(() => wV1.pin(['v-long'], 1_000), `${kind}: ordinary auth denial has reason undefined`);
    };
    await runV1Contract('legacy');
    await runV1Contract('indexed');

    // E0-5 v1 twins on indexed backend: mandatory disposal -> 'not-retained', view purge -> 'not-retained'
    const idx = createIndexedFixture();
    const gen = idx.bound.generationsExact(CLAIM_GEN);
    const v1 = idx.bound.leasedSnapshotsV1();
    const g0 = await gen.begin('v-disp');
    await gen.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });
    const pin0 = await v1.pin(['v-disp'], 60_000);
    const g1 = await gen.begin('v-disp');
    await gen.stage(g1, { records: { k: 'v1' } });
    await sealAllPort(gen, g1);
    await gen.publish(g1, { metadata: 'G1' });
    await idx.backend.disposeGenerationsMandatory(idx.commitCtx('maintain'), 'v-disp');
    await expectReason(() => v1.readPinned(pin0, 'v-disp', 'k'), 'not-retained', 'v1 mandatory disposal -> not-retained');

    const pin1 = await v1.pin(['v-disp'], 60_000);
    await idx.backend.purgeViewGenerations(idx.commitCtx('maintain'), 'v-disp', 'committed');
    await expectReason(() => v1.readPinned(pin1, 'v-disp', 'k'), 'not-retained', 'v1 view purge -> not-retained');
  });

  it('E0-6 & E0-7: refusal matrix, exact claim negotiation, and memory-shaped v1 runtime compatibility', async () => {
    // E0-6: old consumer / new runtime refusal
    const idx = createIndexedFixture();
    expectSyncCode(() => idx.bound.generations(), 'unsupported-profile', 'generations() refused on indexed-only backend');
    expectSyncCode(() => idx.bound.generationsExact({ profile: 'generations-v1', version: '1', digest: '0'.repeat(64) }), 'unsupported-profile', 'wrong digest refused');
    expectSyncCode(() => idx.bound.generationsExact({ profile: 'generations-v1', version: '2', digest: CLAIM_GEN.digest }), 'unsupported-profile', 'wrong version refused');

    // Legacy store never satisfies generationsExact
    const leg = createLegacyFixture();
    expectSyncCode(() => leg.bound.generationsExact(CLAIM_GEN), 'unsupported-profile', 'legacy store never satisfies generationsExact');

    // Backend declaring wrong digest/version claim is not advertised
    const badClaims = createIndexedFixture({
      backendOptions: {
        claims: [
          { profile: 'generations-v1', version: '1', digest: 'deadbeef'.repeat(8) },
          { profile: 'leased-snapshots-v2', version: '1', digest: CLAIM_V2.digest },
        ],
      },
    });
    expect(badClaims.bound.profiles.map((c) => c.profile)).toEqual(['atomic-units-v1', 'immutable-chains-v1', 'immutable-boundaries-v1']);
    expectSyncCode(() => badClaims.bound.leasedSnapshotsV2(CLAIM_V2), 'unsupported-profile', 'v2 refused without valid declared v2 claim');

    // v2 refused without leasePolicyV2 (not advertised)
    const noPolicy = createIndexedFixture({ backendOptions: { leasePolicyV2: undefined } });
    expect(noPolicy.bound.profiles.map((c) => c.profile)).not.toContain('leased-snapshots-v2');
    expectSyncCode(() => noPolicy.bound.leasedSnapshotsV2(CLAIM_V2), 'unsupported-profile', 'v2 refused without leasePolicyV2');

    // Backend with BOTH legacy and indexed stores -> invalid-command at createKernel
    const both = new MemoryBackend(undefined, new TestGenerationStore(), new TestIndexedGenerationBackend());
    expectSyncCode(() => createKernel({ moduleId: 'engram-live', backend: both }), 'invalid-command', 'both stores refused');

    // E0-7: memory-shaped v1 runtime compatibility on BOTH legacy and indexed fixtures
    const runMemoryV1 = async (kind: 'legacy' | 'indexed') => {
      let now = Date.parse('2026-12-10T00:00:00.000Z');
      const store = kind === 'legacy' ? new TestGenerationStore() : undefined;
      const idxBackend = kind === 'indexed' ? new TestIndexedGenerationBackend() : undefined;
      const kernel = createKernel({
        moduleId: 'engram-memory',
        backend: new MemoryBackend(undefined, store, idxBackend),
        now: () => new Date(now).toISOString(),
      });
      const bound = kernel.bindNew(makeGrant({ moduleId: 'engram-memory' }));
      expect(bound.capability('leased-snapshots-v1').digest).toBe('fa8c5d8bafe904a7be33b9826c0a061d068b5d13ba4754f9e4e3f3135bd5c058');

      // Seed one generation
      const gPort = kind === 'legacy' ? bound.generations() : bound.generationsExact(CLAIM_GEN);
      const h0 = await gPort.begin('mem-view');
      await gPort.stage(h0, { records: { m: 'val' } });
      await gPort.sealStep(h0, 10);
      await gPort.publish(h0, { metadata: 'M0' });

      const v1 = bound.leasedSnapshotsV1();
      const pinA = await v1.pin(['mem-view'], 10_000);
      expect(await v1.readPinned(pinA, 'mem-view', 'm')).toBe('val');
      await v1.release(pinA);
      await expectReason(() => v1.readPinned(pinA, 'mem-view', 'm'), 'released', `memory ${kind}: released`);

      const pinB = await v1.pin(['mem-view'], 10_000);
      now += 10_000;
      await expectReason(() => v1.readPinned(pinB, 'mem-view', 'm'), 'expired', `memory ${kind}: expired`);

      const pinC = await v1.pin(['mem-view'], 10_000);
      if (store) store.dropGeneration(h0.generation);
      else idxBackend!.corruptGeneration(h0.generation);
      await expectReason(() => v1.readPinned(pinC, 'mem-view', 'm'), 'not-retained', `memory ${kind}: not-retained`);
      await expectCode(() => v1.readPinned({ pin: 'pin-nope', generations: {}, expiresAt: '2099-01-01T00:00:00.000Z' }, 'mem-view', 'm'), 'not-found', `memory ${kind}: unknown pin`);

      if (kind === 'legacy') {
        const gLegacy = bound.generations();
        const pinD = await gLegacy.pin(['mem-view'], 5_000);
        await gLegacy.release(pinD);
        await expectReason(() => gLegacy.readPinned(pinD, 'mem-view', 'm'), 'released', 'memory legacy generations() v1');
      }
    };
    await runMemoryV1('legacy');
    await runMemoryV1('indexed');
  });
});

// ============================================================================
// Composition, Negotiation, Descriptor Registration, Input Validation (R6-N05/N07, SF-2, Rule 7.4)
// ============================================================================

describe('K5b-2 composition, negotiation, applied descriptor and input validation', () => {
  it('updates PROFILE_IDS, CONSUMER_REQUIREMENTS, CONSUMER_CLAIM_REQUIREMENTS and satisfiesClaimRequirements', () => {
    expect(PROFILE_IDS[PROFILE_IDS.length - 1]).toBe('leased-snapshots-v2');
    expect(Object.isFrozen(PROFILE_IDS)).toBe(true);
    expect(CONSUMER_REQUIREMENTS['local-live']).toContain('leased-snapshots-v2');
    expect(CONSUMER_REQUIREMENTS['local-live']).not.toContain('leased-snapshots-v1');
    expect(CONSUMER_REQUIREMENTS['product-live']).toContain('leased-snapshots-v2');
    expect(CONSUMER_REQUIREMENTS['product-live']).not.toContain('leased-snapshots-v1');
    expect(Object.isFrozen(CONSUMER_CLAIM_REQUIREMENTS)).toBe(true);
    expect(Object.isFrozen(CONSUMER_CLAIM_REQUIREMENTS['local-live'])).toBe(true);
    expect(Object.isFrozen(CONSUMER_CLAIM_REQUIREMENTS['product-live'])).toBe(true);
    expect(satisfiesClaimRequirements([CLAIM_GEN, CLAIM_V2], 'local-live')).toBe(true);
    expect(satisfiesClaimRequirements([CLAIM_GEN, CLAIM_V1], 'local-live')).toBe(false);
    expect(satisfiesClaimRequirements([{ ...CLAIM_GEN, digest: '1'.repeat(64) }, CLAIM_V2], 'product-live')).toBe(false);
  });

  it('enforces createKernel & bind composition rules (R6-N05/N07, R6-N04, R6-N11)', async () => {
    // Invalid descriptor (ambiguous prefixes)
    expectSyncCode(
      () =>
        createKernel({
          moduleId: 'engram-live',
          backend: new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend()),
          generation: {
            descriptor: {
              recordRules: [
                { prefix: 'a:', mutability: 'immutable-canonical' },
                { prefix: 'a:b:', mutability: 'mutable-visibility' },
              ],
              privateViewPrefixes: [],
              observationDomains: [],
              allowMutableProjectionTombstones: false,
            },
          },
        }),
      'invalid-command',
      'ambiguous prefixes rejected at createKernel',
    );

    // fencing: 'required' without maintenance authority
    expectSyncCode(
      () =>
        createKernel({
          moduleId: 'engram-live',
          backend: new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend()),
          generation: { fencing: 'required' },
        }),
      'invalid-command',
      'fencing without maintenance refused',
    );

    // fencing: 'required' without a fence registry: the linearization-point
    // gate could only check the fence shape, so the composition is refused.
    expectSyncCode(
      () =>
        createKernel({
          moduleId: 'engram-live',
          backend: new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend()),
          generation: { fencing: 'required', maintenance: { maintenanceFence: () => null } },
        }),
      'invalid-command',
      'fencing without a fence authority refused',
    );

    // Unmet requiredClaims at createKernel
    expectSyncCode(
      () =>
        createKernel({
          moduleId: 'engram-live',
          backend: new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend({ claims: [CLAIM_GEN] })),
          generation: { requiredClaims: [CLAIM_GEN, CLAIM_V2] },
        }),
      'unsupported-profile',
      'unmet requiredClaims refused at createKernel',
    );

    // bind & bindNew re-check requiredClaims — withdrawing a claim after createKernel must refuse both
    let activeClaims: readonly GenerationFamilyClaim[] = [CLAIM_GEN, CLAIM_V2];
    const dynBase = new TestIndexedGenerationBackend({ claims: activeClaims });
    const dynBackend = Object.create(dynBase) as GenerationBackendPort;
    Object.defineProperty(dynBackend, 'claims', {
      enumerable: true,
      get: () => activeClaims,
    });
    const k = createKernel({
      moduleId: 'engram-live',
      backend: new MemoryBackend(undefined, undefined, dynBackend),
      generation: { requiredClaims: [CLAIM_GEN, CLAIM_V2] },
    });
    const g = makeGrant();
    k.bindNew(g);
    expect(k.bind(g).capability('leased-snapshots-v2')).toEqual(CLAIM_V2);
    activeClaims = [CLAIM_GEN];
    expectSyncCode(() => k.bind(g), 'unsupported-profile', 'bind refuses after required claim is withdrawn');
    expectSyncCode(() => k.bindNew(makeGrant()), 'unsupported-profile', 'bindNew refuses after required claim is withdrawn');

    // Applied registration: same input accepted descriptor-less, rejected with descriptor; changing descriptor on same incarnation fails
    const desc1: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'commit:', mutability: 'immutable-canonical' }],
      privateViewPrefixes: [],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const desc2: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'commit:', mutability: 'mutable-visibility' }],
      privateViewPrefixes: [],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const noDesc = createIndexedFixture();
    const ndG = noDesc.bound.generationsExact(CLAIM_GEN);
    const ndH = await ndG.begin('v');
    await ndG.stage(ndH, { records: { 'unclassified:x': 'ok' } });

    const sharedBackend = new TestIndexedGenerationBackend();
    const k1 = createKernel({
      moduleId: 'engram-live',
      incarnation: 'inc-fixed',
      backend: new MemoryBackend(undefined, undefined, sharedBackend),
      generation: { descriptor: desc1 },
    });
    const b1 = k1.bindNew(makeGrant());
    const g1 = b1.generationsExact(CLAIM_GEN);
    const h1 = await g1.begin('v');
    await expectCode(() => g1.stage(h1, { records: { 'unclassified:x': 'no' } }), 'invalid-command', 'unclassified key rejected with descriptor');
    await g1.stage(h1, { records: { 'commit:1': 'a' } });

    // Reopening same (moduleId, incarnation) with a different descriptor digest fails inside backend commit
    const k2 = createKernel({
      moduleId: 'engram-live',
      incarnation: 'inc-fixed',
      backend: new MemoryBackend(undefined, undefined, sharedBackend),
      generation: { descriptor: desc2 },
    });
    const b2 = k2.bindNew(makeGrant());
    await expectCode(() => b2.generationsExact(CLAIM_GEN).begin('v'), 'invalid-command', 'changed descriptor digest on same incarnation refused');
  });

  it('enforces executable input validation (SF-2, Rules 3.3 & 6.1) and Q1-A tombstones', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      membershipRules: [
        { prefix: 'm:imm:', allowRemoval: false },
        { prefix: 'm:mut:', allowRemoval: true, observationDomain: 'refs' },
      ],
      projectionRules: [
        { prefix: 'p:no:', allowTombstone: false },
        { prefix: 'p:ok:', allowTombstone: true, observationDomain: 'refs' },
      ],
      relationshipRules: [
        { relationshipType: 'parent', mutability: 'immutable-canonical' },
        { relationshipType: 'tip', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: true,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    // Seed G0
    const g0 = await g.begin('v-tomb');
    await g.stage(g0, {
      records: { 'ref:main': 'c0', 'commit:c0': 'body' },
      projections: { 'p:ok:s': 'sum0' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });
    const pin0 = await v2.pin(['v-tomb'], 60_000);

    const h = await g.begin('v-tomb');
    // Unauthorized null on immutable record & non-tombstone projection
    await expectCode(() => g.stage(h, { records: { 'commit:c0': null } }), 'invalid-command', 'null on immutable record refused');
    await expectCode(() => g.stage(h, { projections: { 'p:no:x': null } }), 'invalid-command', 'null on disallow-tombstone projection refused');
    // Unauthorized membership removal
    await expectCode(() => g.stage(h, { memberships: { 'm:imm:x': false } }), 'invalid-command', 'unauthorized membership removal refused');
    // Immutable relationship removal & unregistered relation
    await expectCode(() => g.stage(h, { relationships: [{ kind: 'remove', relation: 'parent', from: 'commit:a', to: 'commit:b' }] }), 'invalid-command', 'immutable relationship removal refused');
    await expectCode(() => g.stage(h, { relationships: [{ kind: 'add', relation: 'unknown-rel', from: 'commit:a', to: 'commit:b' }] }), 'invalid-command', 'unregistered relation refused');
    // Undeclared domain
    await expectCode(() => g.stage(h, { records: { 'ref:main': 'c1' }, observationFrontier: { domains: { bogus: '2' } } }), 'invalid-command', 'undeclared domain refused');

    // Authorized tombstones + authorized membership/relationship removals succeed and hide key on publish while pin keeps G0
    await g.stage(h, {
      records: { 'ref:main': null },
      projections: { 'p:ok:s': null },
      memberships: { 'm:mut:x': false },
      relationships: [{ kind: 'remove', relation: 'tip', from: 'ref:main', to: 'commit:c0' }],
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(g, h);
    await g.publish(h, { metadata: 'G1-tomb' });
    expect(await g.readRecord('v-tomb', 'ref:main')).toBeNull();
    expect(await g.readProjection('v-tomb', 'p:ok:s')).toBeNull();
    expect(await v2.readPinned(pin0, 'v-tomb', 'ref:main')).toBe('c0');

    // Descriptor-less refuses memberships, relationships, observationFrontier
    const noDesc = createIndexedFixture();
    const gNd = noDesc.bound.generationsExact(CLAIM_GEN);
    const hNd = await gNd.begin('v-nd');
    await expectCode(() => gNd.stage(hNd, { memberships: { a: true } }), 'invalid-command', 'memberships require descriptor');
    await expectCode(() => gNd.stage(hNd, { relationships: [{ kind: 'add', relation: 'r', from: 'a', to: 'b' }] }), 'invalid-command', 'relationships require descriptor');
    await expectCode(() => gNd.stage(hNd, { observationFrontier: { domains: { d: '1' } } }), 'invalid-command', 'frontier requires descriptor');
  });
});

// ============================================================================
// B13, Typed Seal (R6-N02), Maintenance Fence (R6-N04), Precedence (R6-N08)
// ============================================================================

describe('K5b-2 B13, typed seal (R6-N02), maintenance fence (R6-N04) and precedence (R6-N08)', () => {
  it('B13 & R6-N02: rejects invalid sealStep budgets before authority and detects any frozen entry tampering', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'r:', mutability: 'mutable-visibility' }],
      membershipRules: [{ prefix: 'm:', allowRemoval: true }],
      projectionRules: [{ prefix: 'p:', allowTombstone: false }],
      relationshipRules: [{ relationshipType: 'rel', mutability: 'mutable-visibility' }],
      privateViewPrefixes: [],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const readOnly = ctx.kernel.bindNew(makeGrant({ operations: ['read'] })).generationsExact(CLAIM_GEN);
    const dummyHandle = { view: 'v', generation: 'gen-x', base: { generation: null, pointerVersion: 0 } };
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expectCode(() => readOnly.sealStep(dummyHandle, bad), 'invalid-command', `budget ${String(bad)} rejected before authority`);
    }

    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h = await g.begin('v-seal');
    await g.stage(h, {
      records: { 'r:1': 'v1' },
      projections: { 'p:1': 'pv1' },
      memberships: { 'm:1': true, 'm:2': false },
      relationships: [
        { kind: 'add', relation: 'rel', from: 'r:1', to: 'r:2' },
        { kind: 'remove', relation: 'rel', from: 'r:2', to: 'r:3' },
      ],
    });
    // Seal 1 of 6 entries
    expect(await g.sealStep(h, 1)).toEqual({ state: 'sealing', remaining: 5 });
    // Finish cleanly on a copy? First seal to completion on a clean handle
    const hClean = await g.begin('v-seal-clean');
    await g.stage(hClean, {
      records: { 'r:1': 'v1' },
      projections: { 'p:1': 'pv1' },
      memberships: { 'm:1': true, 'm:2': false },
      relationships: [
        { kind: 'add', relation: 'rel', from: 'r:1', to: 'r:2' },
        { kind: 'remove', relation: 'rel', from: 'r:2', to: 'r:3' },
      ],
    });
    expect(await sealAllPort(g, hClean)).toBe(6);

    // Mutate unsealed entries between steps -> 'sealed input changed', zero progress committed
    // Frozen sorted order: l:[rel,r:1,r:2] (sealed in step 1), l:[rel,r:2,r:3], m:1, m:2, p:1, r:1
    ctx.backend.tamperStaged(h.generation, (d) => { d.records['r:1'] = 'tampered'; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'string mutation detected');
    ctx.backend.tamperStaged(h.generation, (d) => { d.records['r:1'] = 'v1'; d.memberships['m:1'] = false; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'membership true->false detected');
    const secondRelKey = JSON.stringify(['rel', 'r:2', 'r:3']);
    ctx.backend.tamperStaged(h.generation, (d) => {
      d.memberships['m:1'] = true;
      d.relationships[secondRelKey] = { ...d.relationships[secondRelKey]!, kind: 'add' };
    });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'relationship remove->add detected');
    ctx.backend.tamperStaged(h.generation, (d) => {
      d.relationships[secondRelKey] = { ...d.relationships[secondRelKey]!, kind: 'remove' };
      delete d.projections['p:1'];
    });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'entry removal detected');
    ctx.backend.tamperStaged(h.generation, (d) => { d.projections['p:1'] = null; });
    await expectCode(() => g.sealStep(h, 5), 'invalid-command', 'unauthorized null detected');
    // Restore clean value -> remaining 5 entries still need sealing (zero progress committed on any failed step)
    ctx.backend.tamperStaged(h.generation, (d) => { d.projections['p:1'] = 'pv1'; });
    expect(await g.sealStep(h, 5)).toEqual({ state: 'sealed', remaining: 0 });
  });

  it('R6-N04 & dispose: enforces caller and maintenance fences and preserves receipt/journal after reclamation', async () => {
    let activeMaintFence: WriterFence | null = { fenceId: 'maint-1', epoch: '1' };
    const ctx = createIndexedFixture({
      generation: {
        fencing: 'required',
        maintenance: { maintenanceFence: () => activeMaintFence },
      },
      fence: (fence) => {
        if (fence.epoch === '0') throw new StorageDeniedError('stale caller fence');
      },
    });

    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);
    const goodFence: WriterFence = { fenceId: 'w-1', epoch: '1' };
    const staleFence: WriterFence = { fenceId: 'w-1', epoch: '0' };

    // Caller write without fence or with stale fence -> denied / undefined
    await expectDeniedNoReason(() => g.begin('v-f'), 'missing caller fence');
    await expectDeniedNoReason(() => g.begin('v-f', undefined, { fence: staleFence }), 'stale caller fence');

    const g0 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g0, { records: { a: '0' } }, { fence: goodFence });
    await sealAllPort(g, g0, goodFence);
    const r0 = await g.publish(g0, { metadata: 'G0' }, { fence: goodFence });
    const pinV1 = await v1.pin(['v-f'], 60_000);

    const g1 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g1, { records: { a: '1' } }, { fence: goodFence });
    await sealAllPort(g, g1, goodFence);
    await g.publish(g1, { metadata: 'G1' }, { fence: goodFence });
    const pinV2 = await v2.pin(['v-f'], 60_000);

    const g2 = await g.begin('v-f', undefined, { fence: goodFence });
    await g.stage(g2, { records: { a: '2' } }, { fence: goodFence });
    await sealAllPort(g, g2, goodFence);
    await g.publish(g2, { metadata: 'G2' }, { fence: goodFence });

    // Both v1 and v2 live pins protect g0 and g1
    expect(await g.dispose('v-f')).toEqual([]);

    // Null maintenance fence -> denied with reason undefined
    activeMaintFence = null;
    await expectDeniedNoReason(() => g.dispose('v-f'), 'null maintenance fence denied');

    // A maintenance fence that rotates between the entry read and the
    // linearization point is denied as stale. The blocker op holds the scope
    // lane so the rotation lands strictly between the two reads.
    activeMaintFence = { fenceId: 'maint-1', epoch: '1' };
    const blocker = g.begin('v-f', undefined, { fence: goodFence });
    const rotated = expectDeniedMessage(() => g.dispose('v-f'), 'stale maintenance fence', 'rotated maintenance fence denied');
    activeMaintFence = { fenceId: 'maint-1', epoch: '3' };
    await blocker;
    await rotated;

    // Release both pins and restore valid maintenance fence -> disposed sorted & frozen; state() null; receipt & journal survive
    await v1.release(pinV1);
    await v2.release(pinV2);
    activeMaintFence = { fenceId: 'maint-1', epoch: '2' };
    const disposed = await g.dispose('v-f');
    expect(Object.isFrozen(disposed)).toBe(true);
    expect([...disposed]).toEqual([g0.generation, g1.generation].sort());
    expect(await g.state('v-f', g0.generation)).toBeNull();
    expect(await g.receipt('v-f', g0.generation)).toEqual(r0);
    expect((await g.journal('v-f')).length).toBe(3);

    // maintain-only enforcement on dispose
    const noMaintain = ctx.kernel.bindNew(makeGrant({ operations: ['read', 'write', 'publish'] })).generationsExact(CLAIM_GEN);
    await expectDeniedNoReason(() => noMaintain.dispose('v-f'), 'dispose requires maintain');
  });

  it('R6-N08: enforces handle resolution precedence', async () => {
    const ctx = createIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h = await g.begin('v-prec');
    await g.abort(h);
    await g.dispose('v-prec');

    // Reclaimed handle with mismatched base -> not-found on stage/sealStep/publish/abort
    const badBase = { ...h, base: { generation: 'gen-other', pointerVersion: 99 } };
    await expectCode(() => g.stage(badBase, { records: { a: '1' } }), 'not-found', 'reclaimed stage mismatched base -> not-found');
    await expectCode(() => g.sealStep(badBase, 1), 'not-found', 'reclaimed sealStep mismatched base -> not-found');
    await expectCode(() => g.publish(badBase, { metadata: 'm' }), 'not-found', 'reclaimed publish mismatched base -> not-found');
    await expectCode(() => g.abort(badBase), 'not-found', 'reclaimed abort mismatched base -> not-found');

    // '' and '__proto__' -> invalid generation
    for (const badId of ['', '__proto__']) {
      await expectCode(() => g.stage({ view: 'v-prec', generation: badId, base: h.base }, { records: { a: '1' } }), 'invalid-command', `bad id ${badId}`);
    }

    // rebase of reclaimed explicitly aborted generation -> not-found
    await expectCode(() => g.rebase(h), 'not-found', 'rebase of reclaimed aborted generation -> not-found');
  });
});

// ============================================================================
// B8: Observation Frontiers, Untouched Domains, Typed Closures
// ============================================================================

describe('K5b-2 B8 observation frontiers and typed closure consistency', () => {
  const b8Descriptor: GenerationDescriptorConfig = {
    recordRules: [
      { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs', dependentProjections: ['p:ref:'] },
      { prefix: 'tag:', mutability: 'mutable-visibility', observationDomain: 'tags' },
      { prefix: 'commit:', mutability: 'immutable-canonical' },
    ],
    membershipRules: [
      { prefix: 'm:ref:', allowRemoval: true, observationDomain: 'refs' },
      { prefix: 'm:imm:', allowRemoval: false },
    ],
    projectionRules: [
      { prefix: 'p:ref:', allowTombstone: true, observationDomain: 'refs' },
    ],
    relationshipRules: [
      { relationshipType: 'points', mutability: 'mutable-visibility', observationDomain: 'refs' },
      { relationshipType: 'parent', mutability: 'immutable-canonical' },
    ],
    privateViewPrefixes: [],
    observationDomains: ['refs', 'tags'],
    allowMutableProjectionTombstones: true,
  };

  it('B8 (a1, a2, b, c, d, e, f, g, h): enforces seal-time & publish-time frontiers, stamps across rebase, untouched domains and closure consistency', async () => {
    const ctx = createIndexedFixture({ generation: { descriptor: b8Descriptor } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // Seed frontier refs=7, tags=3
    const g0 = await g.begin('v-b8');
    await g.stage(g0, {
      records: { 'ref:a': '1', 'ref:b': '1', 'tag:v1': 't1', 'commit:c1': 'body' },
      projections: { 'p:ref:a': 'pa1', 'p:ref:b': 'pb1' },
      observationFrontier: { domains: { refs: '7', tags: '3' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    // (a1) seal-time: A@8 and B@11 staged against frontier 7; publication raises frontier to 10 before sealing -> sealStep cas-conflict on A
    const hA1 = await g.begin('v-b8');
    await g.stage(hA1, { records: { 'ref:a': 'a8' }, observationFrontier: { domains: { refs: '8' } } });
    await g.stage(hA1, { records: { 'ref:b': 'b11' }, observationFrontier: { domains: { refs: '11' } } });

    const g1 = await g.begin('v-b8');
    await g.stage(g1, { records: { 'ref:other': 'o10' }, observationFrontier: { domains: { refs: '10' } } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'G1-f10' });
    await expectCode(() => g.sealStep(hA1, 10), 'cas-conflict', 'B8 (a1): seal-time stale frontier on A@8');

    // (f) untouched-domain preservation: tags=3 survived G1 (which only wrote refs=10)
    const hTagStale = await g.begin('v-b8');
    await g.stage(hTagStale, { records: { 'tag:v1': 'old' }, observationFrontier: { domains: { tags: '2' } } });
    await expectCode(() => g.sealStep(hTagStale, 5), 'cas-conflict', 'B8 (f): untouched domain tags=3 preserved');

    // (a2) publish-time: A@10 sealed against frontier 10; raiseObservationFrontier raises refs to 12 WITHOUT changing pointer -> publish cas-conflict 'stale observation frontier'
    const hA2 = await g.begin('v-b8');
    await g.stage(hA2, { records: { 'ref:a': 'a10' }, observationFrontier: { domains: { refs: '10' } } });
    await sealAllPort(g, hA2);
    ctx.backend.raiseObservationFrontier('v-b8', 'refs', '12');
    const ptrBefore = await g.pointer('v-b8');
    try {
      await g.publish(hA2, { metadata: 'should-fail' });
      assert.fail('B8 (a2): expected publish-time stale observation frontier');
    } catch (err) {
      assert.ok(isStorageError(err));
      assert.equal(err.code, 'cas-conflict');
      assert.equal(err.message, 'stale observation frontier');
    }
    expect(await g.pointer('v-b8')).toEqual(ptrBefore);

    // (b) ordinary publish, no rebase, of stale capture on post-G1 base -> cas-conflict
    const hOrd = await g.begin('v-b8');
    await g.stage(hOrd, { records: { 'ref:c': 'stale' }, observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hOrd, 5), 'cas-conflict', 'B8 (b): ordinary stale capture');

    // (c) explicit membership removal with stale stamp -> cas-conflict; unauthorized -> invalid-command
    const hMem = await g.begin('v-b8');
    await g.stage(hMem, { memberships: { 'm:ref:x': false }, observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hMem, 5), 'cas-conflict', 'B8 (c): stale membership removal');
    await expectCode(() => g.stage(hMem, { memberships: { 'm:imm:x': false } }), 'invalid-command', 'B8 (c): unauthorized membership removal');

    // (d) relationship stamps validated; immutable removal -> invalid-command
    const hRel = await g.begin('v-b8');
    await g.stage(hRel, { relationships: [{ kind: 'add', relation: 'points', from: 'ref:a', to: 'commit:c1' }], observationFrontier: { domains: { refs: '11' } } });
    await expectCode(() => g.sealStep(hRel, 5), 'cas-conflict', 'B8 (d): stale relationship stamp');
    await expectCode(() => g.stage(hRel, { relationships: [{ kind: 'remove', relation: 'parent', from: 'commit:c1', to: 'commit:c0' }] }), 'invalid-command', 'B8 (d): immutable relationship removal');

    // (e) per-entry stamps preserved across rebase and never upgraded by a later stage
    const hReb = await g.begin('v-b8');
    await g.stage(hReb, { records: { 'ref:stay': 's12' }, observationFrontier: { domains: { refs: '12' } } });
    const hHot2 = await g.begin('v-b8');
    await g.stage(hHot2, { records: { 'ref:hot2': 'h15' }, observationFrontier: { domains: { refs: '15' } } });
    await sealAllPort(g, hHot2);
    await g.publish(hHot2, { metadata: 'G2-f15' });
    const rebE = await g.rebase(hReb);
    assert.equal(rebE.outcome, 'rebased');
    // Stage another key at 20 — must NOT upgrade 'ref:stay' (still stamped at 12 < 15)
    await g.stage(rebE, { records: { 'ref:fresh': 'f20' }, observationFrontier: { domains: { refs: '20' } } });
    await expectCode(() => g.sealStep(rebE, 10), 'cas-conflict', 'B8 (e): old stamp 12 not upgraded by later stage@20');

    // (g) lower-stamp replacement, undeclared domain, missing stamp (invalid-command on initial domain, cas-conflict with published frontier)
    const hG = await g.begin('v-b8');
    await g.stage(hG, { records: { 'ref:x': 'v1' }, observationFrontier: { domains: { refs: '20' } } });
    await expectCode(() => g.stage(hG, { records: { 'ref:x': 'v2' }, observationFrontier: { domains: { refs: '19' } } }), 'invalid-command', 'B8 (g): lower-stamp replacement');
    await expectCode(() => g.stage(hG, { records: { 'ref:x': 'v2' }, observationFrontier: { domains: { unknown: '21' } } }), 'invalid-command', 'B8 (g): undeclared domain');
    // Missing stamp with published frontier -> cas-conflict
    const hMissPub = await g.begin('v-b8');
    await g.stage(hMissPub, { records: { 'ref:nostamp': 'v' } });
    await expectCode(() => g.sealStep(hMissPub, 5), 'cas-conflict', 'B8 (g): missing stamp with published frontier -> cas-conflict');
    // Missing stamp on fresh view (initial domain) -> invalid-command
    const hMissInit = await g.begin('v-b8-fresh');
    await g.stage(hMissInit, { records: { 'ref:nostamp': 'v' } });
    await expectCode(() => g.sealStep(hMissInit, 5), 'invalid-command', 'B8 (g): missing stamp on initial domain -> invalid-command');

    // (h) typed closure eviction over record/membership/projection + seal rejection of inconsistent surviving projection
    const hClos = await g.begin('v-b8');
    await g.stage(hClos, {
      records: { 'ref:a': 'a20' },
      memberships: { 'm:ref:a': true },
      projections: { 'p:ref:a': 'pa20' },
      observationFrontier: { domains: { refs: '20' } },
    });
    const hHot3 = await g.begin('v-b8');
    await g.stage(hHot3, { records: { 'ref:a': 'hot-a' }, observationFrontier: { domains: { refs: '20' } } });
    await sealAllPort(g, hHot3);
    await g.publish(hHot3, { metadata: 'G3' });
    const rebH = await g.rebase(hClos, {
      coupledGroups: [[
        { kind: 'record', key: 'ref:a' },
        { kind: 'membership', key: 'm:ref:a' },
        { kind: 'projection', key: 'p:ref:a' },
      ]],
    });
    assert.equal(rebH.outcome, 'rebased');
    expect(rebH.droppedRecords).toEqual(['ref:a']);
    expect(rebH.droppedMemberships).toEqual(['m:ref:a']);
    expect(rebH.droppedProjections).toEqual(['p:ref:a']);

    // Inconsistent surviving projection (projection for tombstoned/missing record) rejected at sealStep
    const hIncons = await g.begin('v-b8');
    await g.stage(hIncons, {
      records: { 'ref:gone': null },
      projections: { 'p:ref:gone': 'dangling' },
      observationFrontier: { domains: { refs: '25' } },
    });
    await expectCode(() => g.sealStep(hIncons, 10), 'invalid-command', 'B8 (h): inconsistent surviving projection rejected at seal');
  });
});

// ============================================================================
// B9 (a..m): Lineage-tip Recovery, Producer Binding, Private Purge, 64-hop Limit
// ============================================================================

describe('K5b-2 B9 rebase recovery, lineage tip, producer binding and view purge', () => {
  const publish = async (g: GenerationsPort, view: string, rec: Record<string, string>, meta: string, fence?: WriterFence) => {
    const creds = fence ? { fence } : undefined;
    const h = await g.begin(view, undefined, creds);
    await g.stage(h, { records: rec }, creds);
    await sealAllPort(g, h, fence);
    return g.publish(h, { metadata: meta }, creds);
  };

  it('B9 (a, b, c, d, e, f, g, h, j, k, l, m): covers all recovery outcomes and producer lifecycle', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'k:', mutability: 'mutable-visibility' }],
      privateViewPrefixes: ['priv:'],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({
      generation: {
        descriptor: desc,
        fencing: 'required',
        maintenance: { maintenanceFence: () => ({ fenceId: 'm', epoch: '1' }) },
      },
      fence: (fence) => {
        if (fence.fenceId !== 'w1' && fence.fenceId !== 'w2') throw new StorageDeniedError('unknown fence lane');
      },
    });
    const f1: WriterFence = { fenceId: 'w1', epoch: '1' };
    const f2: WriterFence = { fenceId: 'w2', epoch: '2' };
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // (a) Retry under renewed fence & fresh grant returns successor unmodified in staging/sealing/sealed/published/superseded/aborted
    await publish(g, 'v-a', { 'k:0': '0' }, 'G0', f1);
    const predA = await g.begin('v-a', { producerGenerationId: 'prod-A' }, { fence: f1 });
    await g.stage(predA, { records: { 'k:1': '1', 'k:2': '2' } }, { fence: f1 });
    await publish(g, 'v-a', { 'k:hot': 'h' }, 'G1', f1);
    const reb1 = await g.rebase(predA, {}, { fence: f1 });
    assert.equal(reb1.outcome, 'rebased');

    // Fresh grant + renewed fence
    const fresh = ctx.kernel.bindNew(makeGrant()).generationsExact(CLAIM_GEN);
    const checkRetry = async (expectedState: string) => {
      const r = await fresh.rebase(predA, { producerGenerationId: 'prod-A' }, { fence: f2 });
      assert.equal(r.outcome, 'rebased');
      expect(r.generation).toBe(reb1.generation);
      expect(r.state).toBe(expectedState);
    };
    await checkRetry('staging');
    await fresh.sealStep(reb1, 1, { fence: f2 });
    await checkRetry('sealing');
    await sealAllPort(fresh, reb1, f2);
    await checkRetry('sealed');
    await fresh.publish(reb1, { metadata: 'G2' }, { fence: f2 });
    // (j) already-published recovery: verify Rule 2.5 caller procedure performs ZERO sealStep/publish/abort/begin calls
    const makeSpyPort = (target: GenerationsPort) => {
      const calls = { begin: 0, stage: 0, sealStep: 0, publish: 0, rebase: 0, abort: 0, receipt: 0 };
      const spy: GenerationsPort = {
        begin: (...a) => { calls.begin += 1; return target.begin(...a); },
        stage: (...a) => { calls.stage += 1; return target.stage(...a); },
        sealStep: (...a) => { calls.sealStep += 1; return target.sealStep(...a); },
        publish: (...a) => { calls.publish += 1; return target.publish(...a); },
        rebase: (...a) => { calls.rebase += 1; return target.rebase(...a); },
        abort: (...a) => { calls.abort += 1; return target.abort(...a); },
        state: (...a) => target.state(...a),
        pointer: (...a) => target.pointer(...a),
        readRecord: (...a) => target.readRecord(...a),
        readProjection: (...a) => target.readProjection(...a),
        receipt: (...a) => { calls.receipt += 1; return target.receipt(...a); },
        journal: (...a) => target.journal(...a),
        dispose: (...a) => target.dispose(...a),
      };
      return { spy, calls };
    };
    const runRule25Recovery = async (
      port: GenerationsPort,
      predecessor: GenerationHandleShape,
      options: Parameters<GenerationsPort['rebase']>[1],
      fence: WriterFence,
      mode: 'continue' | 'abandon',
    ) => {
      const res = await port.rebase(predecessor, options, { fence });
      const tipState = res.outcome === 'rebased' ? res.state : res.tip.state;
      const tipGen = res.outcome === 'rebased' ? res.generation : res.tip.generation;
      const tipHandle = res.outcome === 'rebased' ? res : res.tip.handle;
      if (tipState === 'published' || tipState === 'superseded') {
        const rec = await port.receipt(predecessor.view, tipGen);
        return { action: 'committed' as const, res, receipt: rec };
      }
      if (mode === 'abandon' && tipHandle && (tipState === 'staging' || tipState === 'sealing' || tipState === 'sealed')) {
        try {
          await port.abort(tipHandle, { fence });
          return { action: 'aborted' as const, res };
        } catch (err) {
          if (isStorageError(err) && (err.code === 'invalid-command' || err.code === 'denied')) {
            return { action: 'recover-again' as const, res, error: err };
          }
          throw err;
        }
      }
      return { action: 'other' as const, res };
    };

    const jSpy = makeSpyPort(fresh);
    const jOutcome = await runRule25Recovery(jSpy.spy, predA, { producerGenerationId: 'prod-A' }, f2, 'continue');
    expect(jOutcome.action).toBe('committed');
    assert.equal(jOutcome.res.outcome, 'rebased');
    expect(jOutcome.res.state).toBe('published');
    expect(jOutcome.receipt?.generation).toBe(reb1.generation);
    expect(jSpy.calls.sealStep).toBe(0);
    expect(jSpy.calls.publish).toBe(0);
    expect(jSpy.calls.abort).toBe(0);
    expect(jSpy.calls.begin).toBe(0);
    await publish(fresh, 'v-a', { 'k:next': 'n' }, 'G3', f2);
    await checkRetry('superseded');

    // (f) producer binding checks: omitted === explicit-equal; mismatch -> idempotency-conflict; unbound -> invalid-command
    const rOmit = await fresh.rebase(predA, {}, { fence: f2 });
    assert.equal(rOmit.outcome, 'rebased');
    await expectCode(() => fresh.rebase(predA, { producerGenerationId: 'prod-OTHER' }, { fence: f2 }), 'idempotency-conflict', 'B9 (f): producer mismatch');
    await expectCode(() => fresh.rebase(predA, { guardedRecords: ['k:diff'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (b): mismatched options');

    const unboundPred = await g.begin('v-a', undefined, { fence: f1 });
    await publish(g, 'v-a', { 'k:u': 'u' }, 'G4', f1);
    await expectCode(() => g.rebase(unboundPred, { producerGenerationId: 'prod-X' }, { fence: f1 }), 'invalid-command', 'B9 (f): producer on unbound predecessor');

    // (g) retired predecessor refused on stage/sealStep/publish/abort; repeated rebase never mints second successor
    await expectCode(() => g.stage(predA, { records: { 'k:z': 'z' } }, { fence: f1 }), 'invalid-command', 'B9 (g): stage on retired');
    await expectCode(() => g.sealStep(predA, 1, { fence: f1 }), 'invalid-command', 'B9 (g): sealStep on retired');
    await expectCode(() => g.publish(predA, { metadata: 'x' }, { fence: f1 }), 'invalid-command', 'B9 (g): publish on retired');
    await expectCode(() => g.abort(predA, { fence: f1 }), 'invalid-command', 'B9 (g): abort on retired');

    // (b) report-pruned -> retired-unavailable with complete tip.handle that write-only grant can abort
    await publish(g, 'v-b', { 'k:0': '0' }, 'G0', f1);
    const predB = await g.begin('v-b', undefined, { fence: f1 });
    await publish(g, 'v-b', { 'k:1': '1' }, 'G1', f1);
    const rebB = await g.rebase(predB, {}, { fence: f1 });
    assert.equal(rebB.outcome, 'rebased');
    ctx.backend.pruneReport(predB.generation);
    const pruned = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(pruned.outcome, 'retired-unavailable');
    expect(pruned.retiredReason).toBe('report-pruned');
    assert.ok(pruned.tip.handle !== null);
    const writeOnly = ctx.kernel.bindNew(makeGrant({ operations: ['write'] })).generationsExact(CLAIM_GEN);
    await writeOnly.abort(pruned.tip.handle, { fence: f2 });
    await expectCode(() => g.rebase(predB, { guardedRecords: ['k:diff'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (b): mismatched options still idempotency-conflict after prune');

    // (a) aborted state retry (before reclamation) & (c) reclaimed -> successor-reclaimed (never not-found)
    const afterAbort = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(afterAbort.outcome, 'retired-unavailable');
    expect(afterAbort.tip.state).toBe('aborted');
    await g.dispose('v-b');
    const reclaimed = await g.rebase(predB, {}, { fence: f2 });
    assert.equal(reclaimed.outcome, 'retired-unavailable');
    expect(reclaimed.retiredReason).toBe('successor-reclaimed');
    expect(reclaimed.tip.handle).toBeNull();
    // Reclaimed predecessor -> stage gives not-found (g)
    await expectCode(() => g.stage(predB, { records: { 'k:x': '1' } }, { fence: f1 }), 'not-found', 'B9 (g): reclaimed predecessor stage -> not-found');

    // (d) mandatory disposal -> successor-disposed
    await publish(g, 'v-d', { 'k:0': '0' }, 'G0', f1);
    const predD = await g.begin('v-d', undefined, { fence: f1 });
    await publish(g, 'v-d', { 'k:1': '1' }, 'G1', f1);
    const rebD = await g.rebase(predD, {}, { fence: f1 });
    assert.equal(rebD.outcome, 'rebased');
    await g.abort(rebD, { fence: f1 });
    await ctx.backend.disposeGenerationsMandatory(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), 'v-d');
    const dispD = await g.rebase(predD, {}, { fence: f2 });
    assert.equal(dispD.outcome, 'retired-unavailable');
    expect(dispD.retiredReason).toBe('successor-disposed');

    // (e) private purge -> private-disposed, no digest comparison, E1/E1L free of view name & private strings
    const privView = 'priv:secret-worktree-alpha';
    await publish(g, privView, { 'k:0': 'secret-payload-xyz' }, 'priv-meta-xyz', f1);
    const predE = await g.begin(privView, { producerGenerationId: 'priv-prod-xyz' }, { fence: f1 });
    await publish(g, privView, { 'k:1': 'secret-1' }, 'priv-meta-1', f1);
    await g.rebase(predE, {}, { fence: f1 });
    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), privView, 'private');
    // Even with DIFFERENT options -> private-disposed without digest comparison!
    const privRec = await g.rebase(predE, { guardedRecords: ['k:totally-different'] }, { fence: f2 });
    assert.equal(privRec.outcome, 'retired-unavailable');
    expect(privRec.retiredReason).toBe('private-disposed');
    expect(privRec.view).toBe(privView); // echo of caller input only
    expect(ctx.backend.serializedStateContains('secret-worktree-alpha')).toBe(false);
    expect(ctx.backend.serializedStateContains('secret-payload-xyz')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-prod-xyz')).toBe(false);

    // (h) race: successor published between recovery and abort -> abort invalid-command; recovery reports tip published; no begin;
    //     and denied/fenced abort leads to recovery with zero begin calls
    await publish(g, 'v-h', { 'k:0': '0' }, 'G0', f1);
    const predH = await g.begin('v-h', { producerGenerationId: 'prod-H' }, { fence: f1 });
    await publish(g, 'v-h', { 'k:1': '1' }, 'G1', f1);
    const rebH = await g.rebase(predH, {}, { fence: f1 });
    assert.equal(rebH.outcome, 'rebased');
    // Subcase 1: concurrent publish before caller's abort
    await sealAllPort(g, rebH, f1);
    await g.publish(rebH, { metadata: 'G2' }, { fence: f1 });
    const hSpy = makeSpyPort(g);
    await expectCode(() => hSpy.spy.abort(rebH, { fence: f1 }), 'invalid-command', 'B9 (h): abort of published successor fails');
    const hRec = await runRule25Recovery(hSpy.spy, predH, {}, f2, 'continue');
    expect(hRec.action).toBe('committed');
    assert.equal(hRec.res.outcome, 'rebased');
    expect(hRec.res.state).toBe('published');
    expect(hSpy.calls.begin).toBe(0);
    expect(hSpy.calls.sealStep).toBe(0);
    expect(hSpy.calls.publish).toBe(0);

    // Subcase 2: denied/fenced abort leads to renewed recovery with ZERO begin calls
    await publish(g, 'v-h2', { 'k:0': '0' }, 'G0', f1);
    const predH2 = await g.begin('v-h2', { producerGenerationId: 'prod-H2' }, { fence: f1 });
    await publish(g, 'v-h2', { 'k:1': '1' }, 'G1', f1);
    await g.rebase(predH2, {}, { fence: f1 });
    ctx.backend.setFenceValidator((_s, fence, op) => {
      if (op !== 'maintain' && fence?.epoch === '1') throw new StorageDeniedError('stale caller fence');
    });
    const h2Spy = makeSpyPort(g);
    const fencedAbandon = await runRule25Recovery(h2Spy.spy, predH2, {}, f1, 'abandon').catch((err) => err);
    assert.ok(isStorageError(fencedAbandon) && fencedAbandon.code === 'denied', 'B9 (h): fenced abort/rebase denied');
    // Caller renews fence to f2 and recovers — never calls begin
    const recoveredH2 = await runRule25Recovery(h2Spy.spy, predH2, {}, f2, 'abandon');
    expect(recoveredH2.action).toBe('aborted');
    expect(h2Spy.calls.begin).toBe(0);
    ctx.backend.setFenceValidator(undefined);

    // (k) subsequent rebase: P -> S -> S2; retry on P -> successor-rebased with tip = S2, steps = 2, usable tip.handle
    await publish(g, 'v-k', { 'k:0': '0' }, 'G0', f1);
    const pK = await g.begin('v-k', { producerGenerationId: 'prod-K' }, { fence: f1 });
    await publish(g, 'v-k', { 'k:1': '1' }, 'G1', f1);
    const sK = await g.rebase(pK, {}, { fence: f1 });
    assert.equal(sK.outcome, 'rebased');
    await publish(g, 'v-k', { 'k:2': '2' }, 'G2', f1);
    const s2K = await g.rebase(sK, {}, { fence: f1 });
    assert.equal(s2K.outcome, 'rebased');
    const retryP = await g.rebase(pK, {}, { fence: f2 });
    assert.equal(retryP.outcome, 'retired-unavailable');
    expect(retryP.retiredReason).toBe('successor-rebased');
    expect(retryP.tip.generation).toBe(s2K.generation);
    expect(retryP.tip.steps).toBe(2);
    assert.ok(retryP.tip.handle !== null);
    await sealAllPort(g, retryP.tip.handle, f2);
    await g.publish(retryP.tip.handle, { metadata: 'G3' }, { fence: f2 });
    const retryPAfterPub = await g.rebase(pK, {}, { fence: f2 });
    assert.equal(retryPAfterPub.outcome, 'retired-unavailable');
    expect(retryPAfterPub.tip.state).toBe('published');
    expect(retryPAfterPub.tip.binding).toBe('consumed');

    // (l) restart after explicit abort; begin active / consumed conflicts
    const pL = await g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 });
    await expectCode(() => g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 }), 'idempotency-conflict', 'B9 (l): active producer conflict');
    await g.abort(pL, { fence: f1 });
    const pL2 = await g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 });
    expect(pL2.generation).not.toBe(pL.generation);
    await sealAllPort(g, pL2, f1);
    await g.publish(pL2, { metadata: 'L-pub' }, { fence: f1 });
    await expectCode(() => g.begin('v-l', { producerGenerationId: 'prod-L' }, { fence: f1 }), 'idempotency-conflict', 'B9 (l): consumed producer conflict');

    // (m) committed view purge: in-flight tip -> aborted/purged, disposed; recovery -> successor-disposed with digest compared & binding released
    await publish(g, 'v-m', { 'k:0': '0' }, 'G0', f1);
    const pM = await g.begin('v-m', { producerGenerationId: 'prod-M' }, { fence: f1 });
    await publish(g, 'v-m', { 'k:1': '1' }, 'G1', f1);
    await g.rebase(pM, {}, { fence: f1 });
    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain', { fenceId: 'm', epoch: '1' }), 'v-m', 'committed');
    await expectCode(() => g.rebase(pM, { guardedRecords: ['k:wrong'] }, { fence: f2 }), 'idempotency-conflict', 'B9 (m): committed purge still compares digest');
    const recM = await g.rebase(pM, {}, { fence: f2 });
    assert.equal(recM.outcome, 'retired-unavailable');
    expect(recM.retiredReason).toBe('successor-disposed');
    expect(recM.tip.retirement).toEqual({ kind: 'purged' });
    expect(recM.tip.binding).toBe('released');
  });

  it('B9 (i): supports null-sentinel lineage up to 64 hops and rejects 65 cleanly', async () => {
    const ctx = createIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const h64 = await g.begin('v-64'); // base = { null, 0 }
    const h65 = await g.begin('v-64');
    for (let i = 1; i <= 64; i++) {
      const p = await g.begin('v-64');
      await g.stage(p, { records: { [`k:${i}`]: String(i) } });
      await sealAllPort(g, p);
      await g.publish(p, { metadata: `G${i}` });
    }
    const ok64 = await g.rebase(h64);
    assert.equal(ok64.outcome, 'rebased');
    expect(ok64.advancedSteps).toBe(64);

    // Publish 65th generation -> h65 has 65 hops from null sentinel -> invalid-command, h65 unchanged
    const p65 = await g.begin('v-64');
    await g.stage(p65, { records: { 'k:65': '65' } });
    await sealAllPort(g, p65);
    await g.publish(p65, { metadata: 'G65' });
    await expectCode(() => g.rebase(h65), 'invalid-command', '65 hops rejected');
    expect(await g.state('v-64', h65.generation)).toBe('staging');
  });
});

// ============================================================================
// B10 (R6-N03): Canonical Dedup Before Closure Eviction & Membership Reconciliation
// ============================================================================

describe('K5b-2 B10 (R6-N03) rebase pipeline order', () => {
  const b10Desc: GenerationDescriptorConfig = {
    recordRules: [
      { prefix: 'commit:', mutability: 'immutable-canonical', dependentMemberships: ['m:commit:'], dependentProjections: ['p:summary:'] },
    ],
    membershipRules: [{ prefix: 'm:commit:', allowRemoval: false }],
    projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
    relationshipRules: [{ relationshipType: 'parent', mutability: 'immutable-canonical' }],
    privateViewPrefixes: [],
    observationDomains: [],
    allowMutableProjectionTombstones: false,
  };

  it('B10 (i, ii, iii, iv): payload-redundant closure carried, genuine intersection evicts whole closure, already-published membership elided, byte conflict fails', async () => {
    // (i) payload-redundant, no genuine intersection
    const c1 = createIndexedFixture({ generation: { descriptor: b10Desc } });
    const g1 = c1.bound.generationsExact(CLAIM_GEN);
    const seed1 = await g1.begin('v-1');
    await g1.stage(seed1, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g1, seed1);
    await g1.publish(seed1, { metadata: 'G0' });

    const hist1 = await g1.begin('v-1');
    await g1.stage(hist1, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:X', to: 'commit:W' }],
      projections: { 'p:summary:X': 'sum-X' },
    });
    const hot1 = await g1.begin('v-1');
    await g1.stage(hot1, { records: { 'commit:X': 'body-X' } });
    await sealAllPort(g1, hot1);
    await g1.publish(hot1, { metadata: 'G1' });

    const reb1 = await g1.rebase(hist1);
    assert.equal(reb1.outcome, 'rebased');
    expect(reb1.droppedRecords).toEqual([]);
    expect(reb1.droppedMemberships).toEqual([]);
    expect(reb1.droppedProjections).toEqual([]);
    // Payload-redundant commit:X is NOT re-inserted into successor records
    expect(c1.backend.stagedRecordKeys(reb1.generation)).not.toContain('commit:X');
    await sealAllPort(g1, reb1);
    await g1.publish(reb1, { metadata: 'G2' });
    expect(await g1.readRecord('v-1', 'commit:X')).toBe('body-X');
    expect(await g1.readProjection('v-1', 'p:summary:X')).toBe('sum-X');

    // (ii) genuine intersection: p:summary:X also written in Δ -> whole closure evicted & reported, canonical payload stays
    const c2 = createIndexedFixture({ generation: { descriptor: b10Desc } });
    const g2 = c2.bound.generationsExact(CLAIM_GEN);
    const seed2 = await g2.begin('v-2');
    await g2.stage(seed2, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g2, seed2);
    await g2.publish(seed2, { metadata: 'G0' });

    const hist2 = await g2.begin('v-2');
    await g2.stage(hist2, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:X', to: 'commit:W' }],
      projections: { 'p:summary:X': 'sum-X-hist' },
    });
    const hot2 = await g2.begin('v-2');
    await g2.stage(hot2, { records: { 'commit:X': 'body-X' }, projections: { 'p:summary:X': 'sum-X-hot' } });
    await sealAllPort(g2, hot2);
    await g2.publish(hot2, { metadata: 'G1' });

    const reb2 = await g2.rebase(hist2);
    assert.equal(reb2.outcome, 'rebased');
    expect(reb2.droppedRecords).toEqual(['commit:X']);
    expect(reb2.droppedMemberships).toEqual(['m:commit:X']);
    expect(reb2.droppedProjections).toEqual(['p:summary:X']);
    expect(c2.backend.hasCanonicalRecord('commit:X')).toBe('body-X');

    // (iii) already-published membership: m:commit:X published identically in Δ -> not carried, not reported, does not evict closure
    const c3 = createIndexedFixture({ generation: { descriptor: b10Desc } });
    const g3 = c3.bound.generationsExact(CLAIM_GEN);
    const seed3 = await g3.begin('v-3');
    await g3.stage(seed3, { records: { 'commit:W': 'body-W' } });
    await sealAllPort(g3, seed3);
    await g3.publish(seed3, { metadata: 'G0' });

    const hist3 = await g3.begin('v-3');
    await g3.stage(hist3, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      projections: { 'p:summary:X': 'sum-X' },
    });
    const hot3 = await g3.begin('v-3');
    await g3.stage(hot3, { records: { 'commit:X': 'body-X' }, memberships: { 'm:commit:X': true } });
    await sealAllPort(g3, hot3);
    await g3.publish(hot3, { metadata: 'G1' });

    const reb3 = await g3.rebase(hist3);
    assert.equal(reb3.outcome, 'rebased');
    expect(reb3.droppedRecords).toEqual([]);
    expect(reb3.droppedMemberships).toEqual([]);
    expect(reb3.droppedProjections).toEqual([]);
    await sealAllPort(g3, reb3);
    await g3.publish(reb3, { metadata: 'G2' });
    expect(await g3.readProjection('v-3', 'p:summary:X')).toBe('sum-X');

    // (iv) different bytes -> idempotency-conflict
    const c4 = createIndexedFixture({ generation: { descriptor: b10Desc } });
    const g4 = c4.bound.generationsExact(CLAIM_GEN);
    const hist4 = await g4.begin('v-4');
    await g4.stage(hist4, { records: { 'commit:X': 'bytes-A' } });
    const hot4 = await g4.begin('v-4');
    await g4.stage(hot4, { records: { 'commit:X': 'bytes-B' } });
    await sealAllPort(g4, hot4);
    await g4.publish(hot4, { metadata: 'G1' });
    await expectCode(() => g4.rebase(hist4), 'idempotency-conflict', 'B10 (iv): different canonical bytes -> idempotency-conflict');
  });
});

// ============================================================================
// B11 (v2), R6-N11 (Lease Policy & Horizon), R6-N06 (Legacy Row), M8, CTD-1
// ============================================================================

describe('K5b-2 B11 (v2), R6-N11, R6-N06, M8 and CTD-1', () => {
  it('B11 & CTD-1: enforces v2 authorization precedence, integrity vs not-retained, reopening, and v1/v2 isolation', async () => {
    const ctx = createIndexedFixture({ separateBackendClock: true });
    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    // Publish G0 on v-1, leave v-empty at pointerVersion 0 (historical null)
    const g0 = await gen.begin('v-1');
    await gen.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(gen, g0);
    await gen.publish(g0, { metadata: 'G0' });

    const pinV2 = await v2.pin(['v-1', 'v-empty'], 10_000);
    expect(pinV2.generations).toEqual({ 'v-1': g0.generation, 'v-empty': null });
    expect(await v2.readPinned(pinV2, 'v-1', 'k')).toBe('v0');
    expect(await v2.readPinned(pinV2, 'v-empty', 'k')).toBeNull();
    await expectCode(() => v2.readPinned(pinV2, 'v-unpinned', 'k'), 'invalid-command', 'unpinned view -> invalid-command');

    // CTD-1: v1 given a v2 pin id -> not-found; v2 given a v1 pin id -> denied / undefined
    const pinV1 = await v1.pin(['v-1'], 10_000);
    await expectCode(() => v1.readPinned({ pin: pinV2.pin, generations: pinV2.generations, expiresAt: pinV2.expiresAt }, 'v-1', 'k'), 'not-found', 'CTD-1: v1 rejects v2 pin');
    await expectDeniedNoReason(
      () => v2.readPinned({ ...pinV2, pin: pinV1.pin }, 'v-1', 'k'),
      'CTD-1: v2 rejects v1 pin with reason undefined',
    );

    // Forged, foreign scope, wrong incarnation, barrier -> denied with reason === undefined
    await expectDeniedNoReason(() => v2.readPinned({ ...pinV2, pin: 'pin-forged' }, 'v-1', 'k'), 'forged pin');
    await expectDeniedNoReason(() => v2.readPinned({ ...pinV2, storeIncarnation: 'wrong-inc' }, 'v-1', 'k'), 'wrong incarnation pin');
    await expectDeniedNoReason(() => v2.release({ ...pinV2, pin: 'pin-forged' }), 'forged release discloses nothing');
    const otherScopeBound = ctx.kernel.bindNew(makeGrant({ scope: { tenantId: 'other-t', workspaceId: 'other-w' } }));
    await expectDeniedNoReason(() => otherScopeBound.leasedSnapshotsV2(CLAIM_V2).readPinned(pinV2, 'v-1', 'k'), 'foreign scope pin');
    await expectDeniedNoReason(
      () => otherScopeBound.leasedSnapshotsV2(CLAIM_V2).pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: pinV2.boundaryToken }),
      'foreign scope reopen token',
    );
    await expectDeniedNoReason(
      () => v2.pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: { token: 'bdt-forged' } }),
      'forged reopen token',
    );
    await expectDeniedNoReason(
      () => v2.pin(['v-1'], 10_000, { reopenBoundary: pinV2.boundaryToken }),
      'view-set mismatch on reopen',
    );

    // Unpublished id & invalid historical-null tokens -> denied/undefined before retention check
    const unpub = await gen.begin('v-1');
    const unpubTok = ctx.backend.plantBoundaryTokenForTest(
      ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, ['v-1'], { 'v-1': unpub.generation }, {}, ctx.backendNowIso(),
    );
    await expectDeniedNoReason(() => v2.pin(['v-1'], 10_000, { reopenBoundary: { token: unpubTok } }), 'unpublished generation token refused');
    const badNullTok = ctx.backend.plantBoundaryTokenForTest(
      ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, ['v-1'], { 'v-1': null }, { 'v-1': false }, ctx.backendNowIso(),
    );
    await expectDeniedNoReason(() => v2.pin(['v-1'], 10_000, { reopenBoundary: { token: badNullTok } }), 'unauthenticated null token refused');

    // Barrier beats lifecycle reasons (released/expired/not-retained)
    ctx.backend.setViewBarrier('v-1', true);
    await expectDeniedNoReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'barrier beats lifecycle');
    ctx.backend.setViewBarrier('v-1', false);

    // Precedence: released -> expired -> unpinned -> not-retained; v2 uses backend clock (not kernel clock!)
    ctx.advanceKernel(20_000); // kernel clock advanced, backend clock did NOT -> v2 still live!
    expect(await v2.readPinned(pinV2, 'v-1', 'k')).toBe('v0');
    ctx.advanceBackend(10_000); // backend clock reaches expiresAt -> expired
    await expectReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'expired', 'v2 expired by backend clock');
    await v2.release(pinV2); // release on expired pin is idempotent & now released wins over expired!
    await v2.release(pinV2);
    await expectReason(() => v2.readPinned(pinV2, 'v-1', 'k'), 'released', 'released wins over expired');

    // Reopen historical-null vector after expiry works while retained
    const reopened = await v2.pin(['v-1', 'v-empty'], 10_000, { reopenBoundary: pinV2.boundaryToken });
    expect(await v2.readPinned(reopened, 'v-1', 'k')).toBe('v0');
    expect(await v2.readPinned(reopened, 'v-empty', 'k')).toBeNull();

    // Corrupt 'retained' payload -> operational integrity error (NOT StorageDeniedError, NOT isStorageError)
    ctx.backend.corruptGeneration(g0.generation);
    try {
      await v2.readPinned(reopened, 'v-1', 'k');
      assert.fail('expected operational integrity error on corrupt retained generation');
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.equal(isStorageError(err), false, 'corruption must not be a StorageError');
      assert.equal(err instanceof StorageDeniedError, false);
    }

    // Disposed / reclaimed -> 'not-retained' (distinct from corruption)
    const g1 = await gen.begin('v-2');
    await gen.stage(g1, { records: { x: '1' } });
    await sealAllPort(gen, g1);
    await gen.publish(g1, { metadata: 'G1' });
    const pDisp = await v2.pin(['v-2'], 10_000);
    const g2 = await gen.begin('v-2');
    await gen.stage(g2, { records: { x: '2' } });
    await sealAllPort(gen, g2);
    await gen.publish(g2, { metadata: 'G2' });
    await ctx.backend.disposeGenerationsMandatory(ctx.commitCtx('maintain'), 'v-2');
    await expectReason(() => v2.readPinned(pDisp, 'v-2', 'x'), 'not-retained', 'v2 disposed -> not-retained');
  });

  it('R6-N11, R6-N06 & M8: leasePolicyV2 bounds & horizon, legacy pin row without profile, and rebase maxima/budgets', async () => {
    // R6-N11: invalid policies rejected at createKernel
    for (const badPolicy of [
      { maxPinTtlMs: 0, pinMetadataRetentionMs: 1_000 },
      { maxPinTtlMs: 604_800_001, pinMetadataRetentionMs: 604_800_001 },
      { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 5_000 },
      { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 2_592_000_001 },
    ]) {
      expectSyncCode(
        () => createKernel({ moduleId: 'engram-live', backend: new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend({ leasePolicyV2: badPolicy })) }),
        'invalid-command',
        `invalid leasePolicyV2 ${JSON.stringify(badPolicy)}`,
      );
    }

    // ttlMs === maxPinTtlMs accepted; +1 rejected; horizon = expiresAt + pinMetadataRetentionMs, not extended by late release
    const ctx = createIndexedFixture({
      backendOptions: { leasePolicyV2: { maxPinTtlMs: 10_000, pinMetadataRetentionMs: 20_000 } },
    });
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);
    const maxPin = await v2.pin(['v-h'], 10_000);
    await expectCode(() => v2.pin(['v-h'], 10_001), 'invalid-command', 'ttlMs > maxPinTtlMs rejected');
    // Late release at t = 15_000 does NOT extend horizon beyond 10_000 + 20_000 = 30_000
    ctx.advanceBoth(15_000);
    await v2.release(maxPin);
    await expectReason(() => v2.readPinned(maxPin, 'v-h', 'k'), 'released', 'before horizon: released');
    ctx.advanceBoth(15_000); // t = 30_000 === horizon
    await expectDeniedNoReason(() => v2.readPinned(maxPin, 'v-h', 'k'), 'at horizon: denied with undefined reason');
    await expectDeniedNoReason(() => v2.pin(['v-h'], 5_000, { reopenBoundary: maxPin.boundaryToken }), 'at horizon: token denied');
    expect(ctx.backend.reclaimExpiredV2Metadata(ctx.nowIso())).toBeGreaterThanOrEqual(1);

    // R6-N06: legacy pin row WITHOUT profile resolves as v1 and is denied/undefined on v2
    const gen = ctx.bound.generationsExact(CLAIM_GEN);
    const h0 = await gen.begin('v-leg');
    await gen.stage(h0, { records: { k: 'leg-val' } });
    await sealAllPort(gen, h0);
    await gen.publish(h0, { metadata: 'G0' });
    ctx.backend.insertLegacyPinRow(ctx.kernel.moduleId, ctx.kernel.incarnation, ctx.bound.scope, 'pin-legacy-1', {
      generations: { 'v-leg': h0.generation },
      expiresAt: '2099-01-01T00:00:00.000Z',
      released: false,
    });
    const v1 = ctx.bound.leasedSnapshotsV1();
    expect(await v1.readPinned({ pin: 'pin-legacy-1', generations: { 'v-leg': h0.generation }, expiresAt: '2099-01-01T00:00:00.000Z' }, 'v-leg', 'k')).toBe('leg-val');
    await expectDeniedNoReason(
      () =>
        v2.readPinned(
          {
            profile: 'leased-snapshots-v2',
            pin: 'pin-legacy-1',
            storeIncarnation: ctx.kernel.incarnation,
            generations: { 'v-leg': h0.generation },
            expiresAt: '2099-01-01T00:00:00.000Z',
            boundaryToken: { token: 'bdt-none' },
          },
          'v-leg',
          'k',
        ),
      'R6-N06: legacy pin row denied with undefined reason on v2',
    );

    // M8: independent discriminators for ALL 8 maxima (no cross-limit masking), caller workBudget lowering & clean rollback
    // 1. maxDependencyEdges (records small so maxOutputBytes is never hit)
    const m8EdgeCtx = createIndexedFixture({
      backendOptions: { rebaseMaxima: { ...DEFAULT_REBASE_BACKEND_MAXIMA, maxDependencyEdges: 3 } },
    });
    const gEdge = m8EdgeCtx.bound.generationsExact(CLAIM_GEN);
    const predEdge = await gEdge.begin('v-m8-edge');
    await gEdge.stage(predEdge, { records: { a: '1', b: '2' } });
    const hotEdge = await gEdge.begin('v-m8-edge');
    await gEdge.stage(hotEdge, { records: { h: '1' } });
    await sealAllPort(gEdge, hotEdge);
    await gEdge.publish(hotEdge, { metadata: 'H' });
    // Attempting to raise workBudget above backend maxima -> invalid-command
    await expectCode(
      () => gEdge.rebase(predEdge, {}, { workBudget: { maxDependencyEdges: 4 } }),
      'invalid-command',
      'M8: workBudget cannot exceed backend maxima',
    );
    // 2-edge coupledGroup fails when lowered to 1, succeeds at 2 (proves failure is ONLY maxDependencyEdges)
    const twoEdgeOpts = {
      coupledGroups: [[
        { kind: 'record' as const, key: 'a' },
        { kind: 'record' as const, key: 'b' },
        { kind: 'record' as const, key: 'c' },
      ]],
    };
    try {
      await gEdge.rebase(predEdge, twoEdgeOpts, { workBudget: { maxDependencyEdges: 1 } });
      assert.fail('M8: expected maxDependencyEdges capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxDependencyEdges/);
    }
    expect(await gEdge.state('v-m8-edge', predEdge.generation)).toBe('staging');
    const okEdge = await gEdge.rebase(predEdge, twoEdgeOpts, { workBudget: { maxDependencyEdges: 2 } });
    expect(okEdge.outcome).toBe('rebased');

    // 2. maxInputBytes
    const m8InputCtx = createIndexedFixture();
    const gInput = m8InputCtx.bound.generationsExact(CLAIM_GEN);
    const predInput = await gInput.begin('v-m8-in');
    await gInput.stage(predInput, { records: { a: '1' } });
    const hotInput = await gInput.begin('v-m8-in');
    await gInput.stage(hotInput, { records: { h: '1' } });
    await sealAllPort(gInput, hotInput);
    await gInput.publish(hotInput, { metadata: 'H' });
    const bigOpts = { guardedRecords: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'] };
    try {
      await gInput.rebase(predInput, bigOpts, { workBudget: { maxInputBytes: 20 } });
      assert.fail('M8: expected maxInputBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxInputBytes/);
    }
    expect(await gInput.state('v-m8-in', predInput.generation)).toBe('staging');
    expect((await gInput.rebase(predInput, bigOpts, { workBudget: { maxInputBytes: 1024 } })).outcome).toBe('rebased');

    // 3. maxKeyBytes
    const m8KeyCtx = createIndexedFixture();
    const gKey = m8KeyCtx.bound.generationsExact(CLAIM_GEN);
    const predKey = await gKey.begin('v-m8-key');
    await gKey.stage(predKey, { records: { a: '1' } });
    const hotKey = await gKey.begin('v-m8-key');
    await gKey.stage(hotKey, { records: { h: '1' } });
    await sealAllPort(gKey, hotKey);
    await gKey.publish(hotKey, { metadata: 'H' });
    try {
      await gKey.rebase(predKey, { guardedRecords: ['k'.repeat(40)] }, { workBudget: { maxKeyBytes: 16 } });
      assert.fail('M8: expected maxKeyBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxKeyBytes/);
    }
    expect(await gKey.state('v-m8-key', predKey.generation)).toBe('staging');
    expect((await gKey.rebase(predKey, { guardedRecords: ['k'.repeat(16)] }, { workBudget: { maxKeyBytes: 16 } })).outcome).toBe('rebased');

    // 4. maxExaminedRows
    const m8RowsCtx = createIndexedFixture();
    const gRows = m8RowsCtx.bound.generationsExact(CLAIM_GEN);
    const predRows = await gRows.begin('v-m8-rows');
    await gRows.stage(predRows, { records: { a: '1' } });
    const hotRows = await gRows.begin('v-m8-rows');
    await gRows.stage(hotRows, { records: { h1: '1', h2: '2', h3: '3' } });
    await sealAllPort(gRows, hotRows);
    await gRows.publish(hotRows, { metadata: 'H' });
    try {
      await gRows.rebase(predRows, {}, { workBudget: { maxExaminedRows: 2 } });
      assert.fail('M8: expected maxExaminedRows capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxExaminedRows/);
    }
    expect(await gRows.state('v-m8-rows', predRows.generation)).toBe('staging');
    expect((await gRows.rebase(predRows, {}, { workBudget: { maxExaminedRows: 3 } })).outcome).toBe('rebased');

    // 5. maxExaminedBytes
    const m8ExBytesCtx = createIndexedFixture();
    const gExBytes = m8ExBytesCtx.bound.generationsExact(CLAIM_GEN);
    const predExBytes = await gExBytes.begin('v-m8-exb');
    await gExBytes.stage(predExBytes, { records: { a: '1' } });
    const hotExBytes = await gExBytes.begin('v-m8-exb');
    await gExBytes.stage(hotExBytes, { records: { h: 'z'.repeat(300) } });
    await sealAllPort(gExBytes, hotExBytes);
    await gExBytes.publish(hotExBytes, { metadata: 'H' });
    try {
      await gExBytes.rebase(predExBytes, {}, { workBudget: { maxExaminedBytes: 100 } });
      assert.fail('M8: expected maxExaminedBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxExaminedBytes/);
    }
    expect(await gExBytes.state('v-m8-exb', predExBytes.generation)).toBe('staging');
    expect((await gExBytes.rebase(predExBytes, {}, { workBudget: { maxExaminedBytes: 1024 } })).outcome).toBe('rebased');

    // 6. maxComparisonBytes
    const m8CmpCtx = createIndexedFixture({
      generation: {
        descriptor: {
          recordRules: [{ prefix: 'commit:', mutability: 'immutable-canonical' }],
          privateViewPrefixes: [],
          observationDomains: [],
          allowMutableProjectionTombstones: false,
        },
      },
    });
    const gCmp = m8CmpCtx.bound.generationsExact(CLAIM_GEN);
    const predCmp = await gCmp.begin('v-m8-cmp');
    await gCmp.stage(predCmp, { records: { 'commit:big': 'c'.repeat(200) } });
    const hotCmp = await gCmp.begin('v-m8-cmp');
    await gCmp.stage(hotCmp, { records: { 'commit:big': 'c'.repeat(200) } });
    await sealAllPort(gCmp, hotCmp);
    await gCmp.publish(hotCmp, { metadata: 'H' });
    try {
      await gCmp.rebase(predCmp, {}, { workBudget: { maxComparisonBytes: 100 } });
      assert.fail('M8: expected maxComparisonBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxComparisonBytes/);
    }
    expect(await gCmp.state('v-m8-cmp', predCmp.generation)).toBe('staging');
    expect((await gCmp.rebase(predCmp, {}, { workBudget: { maxComparisonBytes: 1024 } })).outcome).toBe('rebased');

    // 7. maxOutputBytes
    const m8OutCtx = createIndexedFixture({
      backendOptions: { rebaseMaxima: { ...DEFAULT_REBASE_BACKEND_MAXIMA, maxOutputBytes: 256 } },
    });
    const gOut = m8OutCtx.bound.generationsExact(CLAIM_GEN);
    const predOut = await gOut.begin('v-m8-out');
    await gOut.stage(predOut, { records: { a: 'x'.repeat(200), b: 'y'.repeat(200) } });
    const hotOut = await gOut.begin('v-m8-out');
    await gOut.stage(hotOut, { records: { h: '1' } });
    await sealAllPort(gOut, hotOut);
    await gOut.publish(hotOut, { metadata: 'H' });
    try {
      await gOut.rebase(predOut);
      assert.fail('M8: expected maxOutputBytes capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxOutputBytes/);
    }
    expect(await gOut.state('v-m8-out', predOut.generation)).toBe('staging');

    // 8. maxTransactionDurationMs
    const m8DurCtx = createIndexedFixture();
    const gDur = m8DurCtx.bound.generationsExact(CLAIM_GEN);
    const predDur = await gDur.begin('v-m8-dur');
    await gDur.stage(predDur, { records: { a: '1' } });
    const hotDur = await gDur.begin('v-m8-dur');
    await gDur.stage(hotDur, { records: { h: '1' } });
    await sealAllPort(gDur, hotDur);
    await gDur.publish(hotDur, { metadata: 'H' });
    m8DurCtx.backend.setCommitDelayHook(() => {
      const until = Date.now() + 20;
      while (Date.now() < until) { /* spin past 5ms workBudget */ }
    });
    try {
      await gDur.rebase(predDur, {}, { workBudget: { maxTransactionDurationMs: 5 } });
      assert.fail('M8: expected maxTransactionDurationMs capacity-exceeded');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxTransactionDurationMs/);
    }
    expect(await gDur.state('v-m8-dur', predDur.generation)).toBe('staging');
    m8DurCtx.backend.setCommitDelayHook(undefined);
    expect((await gDur.rebase(predDur, {}, { workBudget: { maxTransactionDurationMs: 500 } })).outcome).toBe('rebased');

    // Sanity check isStorageDeniedReason helper
    expect(isStorageDeniedReason('expired')).toBe(true);
    expect(isStorageDeniedReason(undefined)).toBe(false);
  });
});

// ============================================================================
// Astra #1224 Review Regression Discriminators (Findings 1–8)
// ============================================================================

describe('K5b-2 Astra #1224 review regressions (Findings 1-8)', () => {
  it('Finding 1: serializes concurrent CAS publications, pin/disposal races, and release/publish races', async () => {
    // 1a. Concurrent CAS publications against the same base G0
    const ctx = createIndexedFixture();
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await g.begin('v-conc');
    await g.stage(g0, { records: { base: '0' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    const h1 = await g.begin('v-conc');
    const h2 = await g.begin('v-conc');
    await g.stage(h1, { records: { winner: 'h1' } });
    await g.stage(h2, { records: { winner: 'h2' } });
    await sealAllPort(g, h1);
    await sealAllPort(g, h2);

    const casResults = await Promise.allSettled([
      g.publish(h1, { metadata: 'G1-a' }),
      g.publish(h2, { metadata: 'G1-b' }),
    ]);
    const fulfilled = casResults.filter((r) => r.status === 'fulfilled');
    const rejected = casResults.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    assert.ok(isStorageError(rejected[0]!.reason) && rejected[0]!.reason.code === 'cas-conflict', 'concurrent loser gets cas-conflict');
    expect((await g.pointer('v-conc')).version).toBe(2);
    expect((await g.journal('v-conc')).length).toBe(2);

    // 1b. Concurrent reopenBoundary pin vs dispose race on superseded G0
    const g1 = await g.begin('v-pin-race');
    await g.stage(g1, { records: { k: 'v0' } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'R0' });
    const pin0 = await v2.pin(['v-pin-race'], 60_000);
    const g2 = await g.begin('v-pin-race');
    await g.stage(g2, { records: { k: 'v1' } });
    await sealAllPort(g, g2);
    await g.publish(g2, { metadata: 'R1' });
    await v2.release(pin0);

    const [reopenRes, disposeRes] = await Promise.allSettled([
      v2.pin(['v-pin-race'], 60_000, { reopenBoundary: pin0.boundaryToken }),
      g.dispose('v-pin-race'),
    ]);
    assert.equal(disposeRes.status, 'fulfilled');
    const disposedIds = disposeRes.value;
    if (reopenRes.status === 'fulfilled') {
      expect(disposedIds).not.toContain(g1.generation);
      expect(await v2.readPinned(reopenRes.value, 'v-pin-race', 'k')).toBe('v0');
    } else {
      assert.ok(isStorageError(reopenRes.reason) && reopenRes.reason.code === 'denied');
      expect((reopenRes.reason as StorageDeniedError).reason).toBe('not-retained');
      expect(disposedIds).toContain(g1.generation);
    }

    // 1c. Concurrent releasePinV2 vs publish must never clobber the published generation
    const pubBase = await g.begin('v-rel-pub');
    await g.stage(pubBase, { records: { k: 'old' } });
    await sealAllPort(g, pubBase);
    await g.publish(pubBase, { metadata: 'P0' });
    const livePin = await v2.pin(['v-rel-pub'], 60_000);
    const nextGen = await g.begin('v-rel-pub');
    await g.stage(nextGen, { records: { k: 'new' } });
    await sealAllPort(g, nextGen);

    await Promise.all([v2.release(livePin), g.publish(nextGen, { metadata: 'P1' })]);
    expect((await g.pointer('v-rel-pub')).generation).toBe(nextGen.generation);
    expect(await g.readRecord('v-rel-pub', 'k')).toBe('new');
    await expectReason(() => v2.readPinned(livePin, 'v-rel-pub', 'k'), 'released', 'pin release persisted alongside publish');
  });

  it('Finding 2: enforces Rule 1.1 and §8.3 authorization at the linearization point (barriers, requiredViews, authorityBinding, stale fences, binding revisions)', async () => {
    let expectedBindingRevision = 1;
    let currentFenceEpoch = '1';
    let coordBlockedView: string | null = null;
    const activeMaintFence: WriterFence = { fenceId: 'maint-1', epoch: '1' };

    const backend = new TestIndexedGenerationBackend();
    const mem = new MemoryBackend(undefined, undefined, backend);
    const coordinator = new RootMutationCoordinator(mem, {
      viewAccessible: (_state, view) => view !== coordBlockedView,
      fence: (_grant, fence) => {
        if (fence.epoch !== currentFenceEpoch) {
          throw new StorageDeniedError('stale coordinator fence');
        }
      },
    });
    const kernel = createKernel({
      moduleId: 'engram-live',
      incarnation: 'inc-f2',
      backend: mem,
      coordinator,
      authority: {
        attest: (grant) => {
          const ma = grant.moduleAuthority as { readonly bindingRevision?: number } | null;
          if (ma?.bindingRevision !== undefined && ma.bindingRevision !== expectedBindingRevision) {
            throw new StorageDeniedError('stale L6a binding revision');
          }
        },
      },
      generation: {
        fencing: 'required',
        maintenance: { maintenanceFence: () => activeMaintFence },
      },
    });

    const triangleRev1 = {
      declarationId: 'decl:live-1',
      cloneId: 'clone:1',
      worktreeId: 'wt:1',
      declarationRevision: 1,
      bindingRevision: 1,
      serverWorkspaceId: 'sw-1',
      serverIssuer: 'si-1',
    };
    const triangleRev2 = { ...triangleRev1, bindingRevision: 2 };
    const grantRev1 = makeGrant({ moduleAuthority: triangleRev1 });
    const grantRev1Renewed = makeGrant({ moduleAuthority: triangleRev1 });
    const grantRev2 = makeGrant({ moduleAuthority: triangleRev2 });

    const b1 = kernel.bindNew(grantRev1);
    const b1Renewed = kernel.bindNew(grantRev1Renewed);
    const g1 = b1.generationsExact(CLAIM_GEN);
    const v1Port = b1.leasedSnapshotsV1();
    const v2Port = b1.leasedSnapshotsV2(CLAIM_V2);
    const v2Renewed = b1Renewed.leasedSnapshotsV2(CLAIM_V2);
    const f1: WriterFence = { fenceId: 'w-1', epoch: '1' };

    // Publish G0 cleanly
    const h0 = await g1.begin('v-auth', undefined, { fence: f1 });
    await g1.stage(h0, { records: { k: 'v0' } }, { fence: f1 });
    await sealAllPort(g1, h0, f1);
    await g1.publish(h0, { metadata: 'G0' }, { fence: f1 });
    const pinV2 = await v2Port.pin(['v-auth'], 60_000);

    // 2a. Backend view barrier (txBarrierSnapshot) blocks BOTH mutations and reads/pins
    backend.setViewBarrier('v-auth', true);
    await expectDeniedNoReason(() => g1.begin('v-auth', undefined, { fence: f1 }), 'barrier denies begin');
    await expectDeniedNoReason(() => g1.readRecord('v-auth', 'k'), 'barrier denies readRecord');
    await expectDeniedNoReason(() => g1.pointer('v-auth'), 'barrier denies pointer');
    await expectDeniedNoReason(() => v1Port.pin(['v-auth'], 10_000), 'barrier denies v1 pin');
    await expectDeniedNoReason(() => g1.dispose('v-auth'), 'barrier denies dispose');
    backend.setViewBarrier('v-auth', false);

    // 2b. Coordinator barrier enforces requiredViews & commit view
    coordBlockedView = 'v-auth';
    await expectDeniedNoReason(() => g1.begin('v-auth', undefined, { fence: f1 }), 'coordinator barrier denies begin');
    await expectDeniedNoReason(() => g1.readRecord('v-auth', 'k'), 'coordinator barrier denies readRecord');
    await expectDeniedNoReason(() => v2Port.pin(['v-auth'], 10_000), 'coordinator barrier denies v2 pin');
    coordBlockedView = null;

    // 2c. Authority binding: renewed grant with same binding succeeds; divergent binding revision denied
    expect(await v2Renewed.readPinned(pinV2, 'v-auth', 'k')).toBe('v0');
    const reopenedSame = await v2Renewed.pin(['v-auth'], 60_000, { reopenBoundary: pinV2.boundaryToken });
    expect(await v2Renewed.readPinned(reopenedSame, 'v-auth', 'k')).toBe('v0');

    expectedBindingRevision = 2;
    const b2 = kernel.bindNew(grantRev2);
    const v2Rev2 = b2.leasedSnapshotsV2(CLAIM_V2);
    // Old grant rev1 now fails L6a attestation at linearization point
    await expectDeniedNoReason(() => g1.begin('v-auth', undefined, { fence: f1 }), 'stale L6a binding revision denies begin');
    await expectDeniedNoReason(() => g1.readRecord('v-auth', 'k'), 'stale L6a binding revision denies readRecord');
    // New grant rev2 fails authorityBinding check against pinV2 bound to rev1
    await expectDeniedNoReason(() => v2Rev2.readPinned(pinV2, 'v-auth', 'k'), 'mismatched authorityBinding denies readPinnedV2');
    await expectDeniedNoReason(
      () => v2Rev2.pin(['v-auth'], 60_000, { reopenBoundary: pinV2.boundaryToken }),
      'mismatched authorityBinding denies reopenBoundary',
    );
    await expectDeniedNoReason(() => v2Rev2.release(pinV2), 'mismatched authorityBinding denies releasePinV2');

    // 2d. Stale caller fence caught by coordinator at linearization point
    const g2 = b2.generationsExact(CLAIM_GEN);
    currentFenceEpoch = '2';
    await expectDeniedNoReason(() => g2.begin('v-auth', undefined, { fence: f1 }), 'stale caller fence denied by coordinator');
    const f2: WriterFence = { fenceId: 'w-1', epoch: '2' };
    const hGood = await g2.begin('v-auth', undefined, { fence: f2 });
    expect(hGood.view).toBe('v-auth');
    await g2.stage(hGood, { records: { k: 'v-race' } }, { fence: f2 });
    await sealAllPort(g2, hGood, f2);

    // 2d-lin. Queued linearization-point race: the fence registry rotates while
    // op2 waits behind op1's critical section. The rotation is driven by the
    // backend seam, which only rotates and never denies, so the denial can only
    // come from the gate's caller-fence re-check.
    let rotateOnFirstCommit = true;
    backend.setFenceValidator(() => {
      if (rotateOnFirstCommit) {
        rotateOnFirstCommit = false;
        currentFenceEpoch = '3';
      }
    });
    const [op1Res, op2Res] = await Promise.allSettled([
      g2.begin('v-other', undefined, { fence: f2 }),
      g2.publish(hGood, { metadata: 'should-be-blocked-at-linearization' }, { fence: f2 }),
    ]);
    backend.setFenceValidator(undefined);
    expect(currentFenceEpoch).toBe('3');
    expect(op1Res.status).toBe('fulfilled');
    expect(op2Res.status).toBe('rejected');
    if (op2Res.status === 'rejected') {
      assert.ok(isStorageError(op2Res.reason) && op2Res.reason.code === 'denied');
      expect((op2Res.reason as StorageDeniedError).reason).toBeUndefined();
      expect((op2Res.reason as Error).message).toBe('stale writer fence');
    }
    // No barrier was raised, the view stays readable and the queued publish
    // never linearized.
    expect(await g2.readRecord('v-auth', 'k')).toBe('v0');
    expect((await g2.pointer('v-auth')).metadata).toBe('G0');

    // 2e. The maintenance authority is stable: two reads with no rotation in
    // between return the same fence, as GenerationMaintenanceAuthority requires.
    // The only difference between the two probes below is therefore the
    // rotation itself, not a fresh epoch per acquisition.
    let maintFence: WriterFence = { fenceId: 'maint-rot', epoch: '1' };
    const maintMem = new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend());
    const mKernel = createKernel({
      moduleId: 'engram-live',
      incarnation: 'inc-f2-maint',
      backend: maintMem,
      coordinator: new RootMutationCoordinator(maintMem, { fence: () => undefined }),
      generation: {
        fencing: 'required',
        maintenance: { maintenanceFence: () => maintFence },
      },
    });
    const mBound = mKernel.bindNew(makeGrant()).generationsExact(CLAIM_GEN);
    const maintWriter: WriterFence = { fenceId: 'w-m', epoch: '1' };
    const publishMaint = async (view: string, metadata: string): Promise<string> => {
      const held = await mBound.begin(view, undefined, { fence: maintWriter });
      await mBound.stage(held, { records: { k: 'm0' } }, { fence: maintWriter });
      await sealAllPort(mBound, held, maintWriter);
      await mBound.publish(held, { metadata }, { fence: maintWriter });
      return held.generation;
    };
    const m0 = await publishMaint('v-m', 'M0');
    const m1 = await publishMaint('v-m', 'M1');
    const n0 = await publishMaint('v-m2', 'N0');
    const n1 = await publishMaint('v-m2', 'N1');
    // Stable fence: entry and gate agree, so the disposal is authorized and reaps
    // the superseded generation, leaving the published head in place.
    expect(await mBound.dispose('v-m')).toEqual([m0]);
    expect((await mBound.pointer('v-m')).generation).toBe(m1);
    // Rotated fence: dispose captures '1' on entry, then the authority rotates
    // before the linearization point, so the gate must reject with staleness.
    const rotatingDispose = mBound.dispose('v-m2');
    maintFence = { fenceId: 'maint-rot', epoch: '2' };
    await expectDeniedMessage(
      () => rotatingDispose,
      'stale maintenance fence',
      'maintenance fence rotated between entry and linearization point denied',
    );
    expect((await mBound.pointer('v-m2')).generation).toBe(n1);
    // The denied attempt reclaimed nothing: the same disposal now succeeds.
    expect(await mBound.dispose('v-m2')).toEqual([n0]);
  });

  it('Finding 3: clears stamp on unstamped replacement and enforces Rule 3.5 for both missing-stamp variants', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // Variant 1: initial domain (no published frontier for 'refs') -> invalid-command at sealStep
    const hInit = await g.begin('v-f3-init');
    await g.stage(hInit, { records: { 'ref:a': 'v1' }, observationFrontier: { domains: { refs: '5' } } });
    await g.stage(hInit, { records: { 'ref:a': 'v2' } }); // unstamped replacement clears previous stamp
    await expectCode(() => g.sealStep(hInit, 5), 'invalid-command', 'Finding 3 (initial domain): unstamped replacement fails sealStep with invalid-command');

    // Variant 2: published frontier exists for 'refs' -> cas-conflict 'stale observation frontier' at sealStep
    const seed = await g.begin('v-f3-pub');
    await g.stage(seed, { records: { 'ref:seed': 's' }, observationFrontier: { domains: { refs: '5' } } });
    await sealAllPort(g, seed);
    await g.publish(seed, { metadata: 'G0' });

    const hPub = await g.begin('v-f3-pub');
    await g.stage(hPub, { records: { 'ref:a': 'v1' }, observationFrontier: { domains: { refs: '6' } } });
    await g.stage(hPub, { records: { 'ref:a': 'v2' } }); // unstamped replacement clears previous stamp
    try {
      await g.sealStep(hPub, 5);
      assert.fail('Finding 3 (published frontier): expected cas-conflict');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'cas-conflict');
      expect(err.message).toBe('stale observation frontier');
    }
  });

  it('Finding 4: enforces immutable canonical identity on ordinary publish and preserves cross-view logical visibility on rebase', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentProjections: ['p:summary:'] },
        { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // 4a. Ordinary publication byte conflict (same-view and cross-view)
    const gA0 = await g.begin('v-a');
    await g.stage(gA0, { records: { 'commit:c1': 'canonical-v1' } });
    await sealAllPort(g, gA0);
    await g.publish(gA0, { metadata: 'A0' });

    const gA1Bad = await g.begin('v-a');
    await g.stage(gA1Bad, { records: { 'commit:c1': 'tampered-same-view' } });
    await sealAllPort(g, gA1Bad);
    await expectCode(() => g.publish(gA1Bad, { metadata: 'A1-bad' }), 'idempotency-conflict', 'same-view immutable overwrite refused on publish');
    expect(await g.readRecord('v-a', 'commit:c1')).toBe('canonical-v1');
    expect(ctx.backend.hasCanonicalRecord('commit:c1')).toBe('canonical-v1');

    const gB0Bad = await g.begin('v-b');
    await g.stage(gB0Bad, { records: { 'commit:c1': 'tampered-cross-view' } });
    await sealAllPort(g, gB0Bad);
    await expectCode(() => g.publish(gB0Bad, { metadata: 'B0-bad' }), 'idempotency-conflict', 'cross-view immutable overwrite refused on publish');
    expect(await g.readRecord('v-b', 'commit:c1')).toBeNull();
    expect(ctx.backend.hasCanonicalRecord('commit:c1')).toBe('canonical-v1');

    // 4b. Cross-view canonical dedup during rebase preserves logical visibility in target view
    const gMain0 = await g.begin('v-main');
    await g.stage(gMain0, { records: { 'ref:main': 'r0' }, observationFrontier: { domains: { refs: '1' } } });
    await sealAllPort(g, gMain0);
    await g.publish(gMain0, { metadata: 'M0' });

    const hist = await g.begin('v-main');
    await g.stage(hist, {
      records: { 'commit:c1': 'canonical-v1' },
      projections: { 'p:summary:c1': 'sum-c1' },
    });

    const hot = await g.begin('v-main');
    await g.stage(hot, { records: { 'ref:main': 'r1' }, observationFrontier: { domains: { refs: '2' } } });
    await sealAllPort(g, hot);
    await g.publish(hot, { metadata: 'M1' });

    const reb = await g.rebase(hist);
    assert.equal(reb.outcome, 'rebased');
    expect(reb.droppedRecords).toEqual([]);
    expect(reb.droppedProjections).toEqual([]);
    // Physical payload skipped in successor staged records, yet logical visibility preserved on seal & publish!
    expect(ctx.backend.stagedRecordKeys(reb.generation)).not.toContain('commit:c1');
    await sealAllPort(g, reb);
    await g.publish(reb, { metadata: 'M2' });
    expect(await g.readRecord('v-main', 'commit:c1')).toBe('canonical-v1');
    expect(await g.readProjection('v-main', 'p:summary:c1')).toBe('sum-c1');
  });

  it('Finding 5: links relationship membership endpoints in Rule 4.1 closure graph so genuine membership intersection evicts entire closure', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentProjections: ['p:summary:'] },
      ],
      membershipRules: [
        { prefix: 'commit:', allowRemoval: true, observationDomain: 'refs' },
      ],
      projectionRules: [
        { prefix: 'p:summary:', allowTombstone: false },
      ],
      relationshipRules: [
        { relationshipType: 'parent', mutability: 'mutable-visibility', observationDomain: 'refs' },
      ],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // Seed G0 with commit:B and membership commit:B = true
    const g0 = await g.begin('v-rel-mem');
    await g.stage(g0, {
      records: { 'commit:B': 'body-B' },
      memberships: { 'commit:B': true },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    // Historical writer stages commit:A, memberships for A & B, projection p:summary:A, and relationship parent(commit:A -> commit:B)
    const hist = await g.begin('v-rel-mem');
    await g.stage(hist, {
      records: { 'commit:A': 'body-A' },
      memberships: { 'commit:A': true, 'commit:B': true },
      projections: { 'p:summary:A': 'sum-A' },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:A', to: 'commit:B' }],
      observationFrontier: { domains: { refs: '2' } },
    });

    // Hot writer publishes ONLY a genuine membership intersection on commit:B (false != true)
    const hot = await g.begin('v-rel-mem');
    await g.stage(hot, {
      memberships: { 'commit:B': false },
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(g, hot);
    await g.publish(hot, { metadata: 'G1' });

    const reb = await g.rebase(hist);
    assert.equal(reb.outcome, 'rebased');
    expect(reb.droppedRecords).toEqual(['commit:A']);
    expect(reb.droppedMemberships).toEqual(['commit:A', 'commit:B']);
    expect(reb.droppedProjections).toEqual(['p:summary:A']);
    // Confirm the relationship was evicted too (0 remaining items to seal)
    expect(await g.sealStep(reb, 10)).toEqual({ state: 'sealed', remaining: 0 });
  });

  it('Finding 6: applies descriptor privacy on pin-first registration and scrubs private view names & canonical payloads on private purge with live leases', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'k:', mutability: 'mutable-visibility' },
      ],
      privateViewPrefixes: ['priv:'],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v1 = ctx.bound.leasedSnapshotsV1();
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    // Also seed a committed view with a committed canonical payload to ensure it survives private purge
    const cPub = await g.begin('repo:committed');
    await g.stage(cPub, { records: { 'commit:committed-1': 'COMMITTED-BODY-SAFE' } });
    await sealAllPort(g, cPub);
    await g.publish(cPub, { metadata: 'C0' });

    const privView = 'priv:pin-first-secret-99';
    // Pin-first BEFORE any begin on privView
    const pinFirstV2 = await v2.pin([privView], 60_000);
    const pinFirstV1 = await v1.pin([privView], 60_000);
    expect(pinFirstV2.generations[privView]).toBeNull();
    expect(pinFirstV1.generations[privView]).toBeNull();

    // Publish immutable-canonical + mutable records on privView
    const g0 = await g.begin(privView);
    await g.stage(g0, { records: { 'commit:priv-only-99': 'SECRET-CANONICAL-BLOB-99', 'k:1': 'secret-val-99' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'priv-meta-99' });

    // Live v1 & v2 pins on G0
    const pinLiveV2 = await v2.pin([privView], 60_000);
    const pinLiveV1 = await v1.pin([privView], 60_000);

    // Rebase with producerGenerationId on privView
    const pred = await g.begin(privView, { producerGenerationId: 'priv-prod-99' });
    const g1 = await g.begin(privView);
    await g.stage(g1, { records: { 'k:1': 'secret-val-100' } });
    await sealAllPort(g, g1);
    await g.publish(g1, { metadata: 'priv-meta-100' });
    await g.rebase(pred);

    // Private purge while pins are live
    await ctx.backend.purgeViewGenerations(ctx.commitCtx('maintain'), privView, 'private');

    // Zero private view names, private keys, private canonical payloads, or private producer ids remain
    expect(ctx.backend.serializedStateContains('pin-first-secret-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('SECRET-CANONICAL-BLOB-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-only-99')).toBe(false);
    expect(ctx.backend.serializedStateContains('priv-prod-99')).toBe(false);

    // Committed canonical payload survived intact
    expect(await g.readRecord('repo:committed', 'commit:committed-1')).toBe('COMMITTED-BODY-SAFE');

    // Live leases report not-retained; reopening private token denied without disclosure
    await expectReason(() => v2.readPinned(pinLiveV2, privView, 'k:1'), 'not-retained', 'live v2 pin reads not-retained after private purge');
    await expectReason(() => v1.readPinned(pinLiveV1, privView, 'k:1'), 'not-retained', 'live v1 pin reads not-retained after private purge');
    await expectDeniedNoReason(
      () => v2.pin([privView], 60_000, { reopenBoundary: pinLiveV2.boundaryToken }),
      'reopening privately purged boundary token denied with undefined reason',
    );

    // Required lifecycle evidence (E1/E1L) preserved & recovery yields private-disposed without digest comparison
    const ev = await ctx.backend.lifecycleEvidence(ctx.commitCtx('maintain'), g0.generation);
    assert.ok(ev !== null);
    expect(ev.e1.retention).toBe('disposed');
    expect(ev.lineage.purged).toBe('private');
    const privRec = await g.rebase(pred, { guardedRecords: ['k:totally-different'] });
    assert.equal(privRec.outcome, 'retired-unavailable');
    expect(privRec.retiredReason).toBe('private-disposed');
  });

  it('Finding 7: binds each simultaneous v2 acquisition to a unique token and independent lifetime/horizon', async () => {
    const ctx = createIndexedFixture({
      backendOptions: { leasePolicyV2: { maxPinTtlMs: 60_000, pinMetadataRetentionMs: 60_000 } },
    });
    const g = ctx.bound.generationsExact(CLAIM_GEN);
    const v2 = ctx.bound.leasedSnapshotsV2(CLAIM_V2);

    const g0 = await g.begin('v-ttl');
    await g.stage(g0, { records: { k: 'v0' } });
    await sealAllPort(g, g0);
    await g.publish(g0, { metadata: 'G0' });

    // Simultaneous acquisitions in the exact same millisecond: long TTL (60s) and short TTL (1s)
    const [longPin, shortPin] = await Promise.all([
      v2.pin(['v-ttl'], 60_000),
      v2.pin(['v-ttl'], 1_000),
    ]);
    expect(longPin.boundaryToken.token).not.toBe(shortPin.boundaryToken.token);

    // Also reverse order (short then long) at the exact same millisecond
    const [shortPin2, longPin2] = await Promise.all([
      v2.pin(['v-ttl'], 1_000),
      v2.pin(['v-ttl'], 60_000),
    ]);
    expect(shortPin2.boundaryToken.token).not.toBe(longPin2.boundaryToken.token);

    // Advance to T0 + 1_000 + 60_000 = 61_000ms (past short horizon, still well inside long horizon of 120_000ms)
    ctx.advanceBoth(61_000);
    await expectDeniedNoReason(
      () => v2.pin(['v-ttl'], 10_000, { reopenBoundary: shortPin.boundaryToken }),
      'short-TTL token expired at its own horizon',
    );
    await expectDeniedNoReason(
      () => v2.pin(['v-ttl'], 10_000, { reopenBoundary: shortPin2.boundaryToken }),
      'short-TTL token not extended by simultaneous long-TTL token',
    );
    const reopenedLong = await v2.pin(['v-ttl'], 10_000, { reopenBoundary: longPin.boundaryToken });
    expect(await v2.readPinned(reopenedLong, 'v-ttl', 'k')).toBe('v0');
    const reopenedLong2 = await v2.pin(['v-ttl'], 10_000, { reopenBoundary: longPin2.boundaryToken });
    expect(await v2.readPinned(reopenedLong2, 'v-ttl', 'k')).toBe('v0');
  });

  it('Finding 8: sorts dropped keys in canonical UTF-8 byte order (supplementary-plane discriminator) and counts carried stamps in maxOutputBytes', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [{ prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs' }],
      membershipRules: [{ prefix: 'm:', allowRemoval: true, observationDomain: 'refs' }],
      projectionRules: [{ prefix: 'p:', allowTombstone: false, observationDomain: 'refs' }],
      privateViewPrefixes: [],
      observationDomains: ['refs'],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    // 8a. UTF-8 byte order: U+E000 (0xEE 0x80 0x80) < U+1F600 (0xF0 0x9F 0x98 0x80), whereas UTF-16 has 0xD83D < 0xE000
    const bmpHigh = '\uE000';
    const supp = '\u{1F600}';
    const histUtf8 = await g.begin('v-utf8');
    await g.stage(histUtf8, {
      records: { [`ref:${supp}`]: 'a', [`ref:${bmpHigh}`]: 'b' },
      memberships: { [`m:${supp}`]: true, [`m:${bmpHigh}`]: true },
      projections: { [`p:${supp}`]: 'a', [`p:${bmpHigh}`]: 'b' },
      observationFrontier: { domains: { refs: '1' } },
    });
    const hotUtf8 = await g.begin('v-utf8');
    await g.stage(hotUtf8, {
      records: { [`ref:${supp}`]: 'x', [`ref:${bmpHigh}`]: 'y' },
      memberships: { [`m:${supp}`]: false, [`m:${bmpHigh}`]: false },
      projections: { [`p:${supp}`]: 'x', [`p:${bmpHigh}`]: 'y' },
      observationFrontier: { domains: { refs: '2' } },
    });
    await sealAllPort(g, hotUtf8);
    await g.publish(hotUtf8, { metadata: 'G1' });

    const rebUtf8 = await g.rebase(histUtf8);
    assert.equal(rebUtf8.outcome, 'rebased');
    expect(rebUtf8.droppedRecords).toEqual([`ref:${bmpHigh}`, `ref:${supp}`]);
    expect(rebUtf8.droppedMemberships).toEqual([`m:${bmpHigh}`, `m:${supp}`]);
    expect(rebUtf8.droppedProjections).toEqual([`p:${bmpHigh}`, `p:${supp}`]);

    // 8b. Carried stamps counted in maxOutputBytes
    const histStamp = await g.begin('v-stamp-budget');
    const hugeStamp = '9'.repeat(300);
    await g.stage(histStamp, {
      records: { 'ref:a': '1' },
      observationFrontier: { domains: { refs: hugeStamp } },
    });
    const hotStamp = await g.begin('v-stamp-budget');
    await g.stage(hotStamp, {
      records: { 'ref:other': '2' },
      observationFrontier: { domains: { refs: '1' } },
    });
    await sealAllPort(g, hotStamp);
    await g.publish(hotStamp, { metadata: 'G1' });

    // Without stamps, payload is ~140 bytes; WITH the 300-digit carried stamp it exceeds 250 bytes
    try {
      await g.rebase(histStamp, {}, { workBudget: { maxOutputBytes: 250 } });
      assert.fail('Finding 8: expected maxOutputBytes capacity-exceeded due to carried stamps');
    } catch (err) {
      assert.ok(isStorageError(err) && err.code === 'capacity-exceeded');
      expect(err.message).toMatch(/maxOutputBytes/);
    }
    expect(await g.state('v-stamp-budget', histStamp.generation)).toBe('staging');
    expect((await g.rebase(histStamp, {}, { workBudget: { maxOutputBytes: 1024 } })).outcome).toBe('rebased');
  });

  it('Round-2 finding 1: the production staged composition enforces the view-barrier channel on every generation operation', async () => {
    // createRootStagedKernel is the production composition itself: real
    // StagedCore, real coordinator hooks. The only test-owned part is the
    // generation backend, which has no durable implementation yet.
    const backend = new TestIndexedGenerationBackend();
    const mem = new MemoryBackend(createIndexedBackendScopeState, undefined, backend);
    const kernel = createRootStagedKernel({ moduleId: 'comments', backend: mem });
    const bound = kernel.bindNew(makeGrant({ moduleId: 'comments' }));
    const g = bound.generationsExact(CLAIM_GEN);

    const h0 = await g.begin('v-held');
    await g.stage(h0, { records: { k: 'v0' } });
    await sealAllPort(g, h0);
    await g.publish(h0, { metadata: 'G0' });
    expect(await g.readRecord('v-held', 'k')).toBe('v0');

    // The production view barrier is the maintenance hold: administered by
    // holdTarget, it must deny generation operations on the held view. The
    // record-key hook (no barrier is registered on 'k' or 'v-held' there)
    // cannot express this.
    await bound.holdTarget('v-held', 'retention-hold-1');
    await expectDeniedNoReason(() => g.begin('v-held'), 'held view denies begin');
    await expectDeniedNoReason(() => g.readRecord('v-held', 'k'), 'held view denies readRecord');
    await expectDeniedNoReason(() => g.pointer('v-held'), 'held view denies pointer');
    await expectDeniedNoReason(() => g.dispose('v-held'), 'held view denies dispose');

    await bound.releaseHold('v-held');
    expect(await g.readRecord('v-held', 'k')).toBe('v0');
    expect((await g.begin('v-held')).view).toBe('v-held');
  });

  it('Round-2 finding 1 (fence channel): fenced generations without a fence registry fail closed', async () => {
    // The gate can only decide currency against a registry. Without one it
    // must deny rather than validate the fence shape and accept it.
    const grant = makeGrant();
    const runtime = new IndexedGenerationRuntime(new TestIndexedGenerationBackend(), {
      moduleId: 'engram-live',
      scope: { ...grant.scope },
      storeIncarnation: 'inc-fence-channel',
      grant,
      clock: () => '2026-12-10T00:00:00.000Z',
      descriptor: null,
      descriptorDigest: null,
      fencing: 'required',
      maintenance: { maintenanceFence: () => ({ fenceId: 'm', epoch: '1' }) },
      require: () => undefined,
    });
    await expectDeniedMessage(
      () => runtime.begin('v-gate', undefined, { fence: { fenceId: 'w-1', epoch: '1' } }),
      'writer fence unavailable',
      'fence gate fails closed without a fence registry',
    );
  });

  it('Round-2 finding 2: disposing a private view leaves no private payload and no phantom canonical claim', async () => {
    const desc: GenerationDescriptorConfig = {
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentMemberships: ['m:commit:'], dependentProjections: ['p:summary:'] },
        { prefix: 'k:', mutability: 'mutable-visibility' },
      ],
      membershipRules: [{ prefix: 'm:commit:', allowRemoval: false }],
      projectionRules: [{ prefix: 'p:summary:', allowTombstone: false }],
      relationshipRules: [{ relationshipType: 'parent', mutability: 'immutable-canonical' }],
      privateViewPrefixes: ['priv:'],
      observationDomains: [],
      allowMutableProjectionTombstones: false,
    };
    const ctx = createIndexedFixture({ generation: { descriptor: desc } });
    const g = ctx.bound.generationsExact(CLAIM_GEN);

    const privView = 'priv:dispose-secret-99';
    const seed = await g.begin(privView);
    await g.stage(seed, { records: { 'commit:dispose-canon-99': 'SECRET-DISPOSE-BLOB-99', 'k:1': 'x' } });
    await sealAllPort(g, seed);
    await g.publish(seed, { metadata: 'priv-meta-99' });
    // The private canonical bucket now holds the undisclosable payload.
    expect(ctx.backend.hasCanonicalRecord('commit:dispose-canon-99')).toBeUndefined();

    // A private rebase with a genuine closure intersection leaves private
    // E2/E3 rows behind, and E3 embeds the evicted record keys.
    const hist = await g.begin(privView);
    await g.stage(hist, {
      records: { 'commit:X': 'body-X' },
      memberships: { 'm:commit:X': true },
      relationships: [{ kind: 'add', relation: 'parent', from: 'commit:X', to: 'commit:dispose-canon-99' }],
      projections: { 'p:summary:X': 'sum-X-hist' },
    });
    const hot = await g.begin(privView);
    await g.stage(hot, { records: { 'commit:X': 'body-X' }, projections: { 'p:summary:X': 'sum-X-hot' } });
    await sealAllPort(g, hot);
    await g.publish(hot, { metadata: 'priv-meta-100' });
    const rebased = await g.rebase(hist);
    assert.equal(rebased.outcome, 'rebased');
    expect(rebased.droppedRecords).toEqual(['commit:X']);
    expect(ctx.backend.hasPrivateRebaseRows(hist.generation)).toBe(true);

    const disposed = await g.dispose(privView);
    expect(disposed.length).toBeGreaterThan(0);
    expect(ctx.backend.hasPrivateRebaseRows(hist.generation)).toBe(false);

    // Functional consequence: a disposed private payload must not keep
    // claiming its immutable-canonical key against a committed view.
    const pub = await g.begin('repo:after-dispose');
    await g.stage(pub, { records: { 'commit:dispose-canon-99': 'COMMITTED-BODY' } });
    await sealAllPort(g, pub);
    await g.publish(pub, { metadata: 'pub' });
    expect(await g.readRecord('repo:after-dispose', 'commit:dispose-canon-99')).toBe('COMMITTED-BODY');
  });

  it('Round-2 finding 5: one authority snapshot per port, and non-JSON authorities rejected instead of comparing equal', async () => {
    // The only reader of `probe` is the snapshot clone, so it counts snapshot
    // rebuilds exactly: the access path never touches it.
    let probes = 0;
    const counted: Record<string, unknown> = {};
    Object.defineProperty(counted, 'probe', {
      enumerable: true,
      get: () => {
        probes += 1;
        return 1;
      },
    });
    const directAccess = (moduleAuthority: unknown): IndexedGenerationAccess => ({
      moduleId: 'engram-live',
      scope: { tenantId: 'tenant-a', workspaceId: 'workspace-a' },
      storeIncarnation: 'inc-f5',
      grant: makeGrant({ moduleAuthority }),
      clock: () => '2026-12-10T00:00:00.000Z',
      descriptor: null,
      descriptorDigest: null,
      fencing: 'none',
      require: () => undefined,
    });

    // (a) The binding snapshot is rebuilt on every read, so its cost is per read
    // and its equality never depends on which call produced it.
    const countedRuntime = new IndexedGenerationRuntime(new TestIndexedGenerationBackend(), directAccess(counted));
    const seed = await countedRuntime.begin('v-f5');
    await countedRuntime.stage(seed, { records: { k: 'v0' } });
    await sealAllPort(countedRuntime, seed);
    await countedRuntime.publish(seed, { metadata: 'F5' });
    await countedRuntime.pointer('v-f5');
    // The first read pays the snapshot once; every later read must pay nothing.
    probes = 0;
    await countedRuntime.readRecord('v-f5', 'k');
    await countedRuntime.state('v-f5', seed.generation);
    expect(probes).toBe(0);

    // (b) Two different Dates used to canonicalise to '{}', so genuine drift in a
    // non-JSON authority compared equal. Such an authority is now unrepresentable.
    const datedRuntime = new IndexedGenerationRuntime(
      new TestIndexedGenerationBackend(),
      directAccess({ when: new Date(0) }),
    );
    await expectDeniedMessage(
      () => datedRuntime.pointer('v-f5'),
      'module authority moduleAuthority.when is not JSON-serializable',
      'non-JSON module authority rejected',
    );

    // (c) A cyclic authority made deepFreeze recurse until the stack blew.
    const cyclic: Record<string, unknown> = { name: 'cyc' };
    cyclic['self'] = cyclic;
    const cyclicRuntime = new IndexedGenerationRuntime(new TestIndexedGenerationBackend(), directAccess(cyclic));
    await expectDeniedMessage(
      () => cyclicRuntime.pointer('v-f5'),
      'module authority moduleAuthority.self is cyclic',
      'cyclic module authority rejected',
    );
  });

  it('Round-2 finding 6: a bare moduleAuthority is no authority binding, and fence faults are not masked', async () => {
    // (a) A backend that stores only grant.moduleAuthority must not satisfy the
    // snapshot comparison: issuer, authorityRevision and policyRevision are part
    // of the binding, so accepting the bare authority skips them.
    const bare = {
      declarationId: 'decl:bare-1',
      cloneId: 'clone:1',
      worktreeId: 'wt:1',
      declarationRevision: 1,
      bindingRevision: 1,
      serverWorkspaceId: 'sw-1',
      serverIssuer: 'si-1',
    };
    class BareAuthorityBackend extends TestIndexedGenerationBackend {
      async readCurrentRecord(ctx: QualifiedAuthorityReadContext, view: string, key: string): Promise<string | null> {
        await ctx.assertReadAuthority([view], bare);
        return super.readCurrentRecord(ctx, view, key);
      }
    }
    const bareKernel = createKernel({
      moduleId: 'engram-live',
      incarnation: 'inc-f6',
      backend: new MemoryBackend(undefined, undefined, new BareAuthorityBackend()),
    });
    const bareGen = bareKernel.bindNew(makeGrant({ moduleAuthority: bare })).generationsExact(CLAIM_GEN);
    const bareHeld = await bareGen.begin('v-f6');
    await bareGen.stage(bareHeld, { records: { k: 'v0' } });
    await sealAllPort(bareGen, bareHeld);
    await bareGen.publish(bareHeld, { metadata: 'F6' });
    await expectDeniedMessage(
      () => bareGen.readRecord('v-f6', 'k'),
      'authority binding mismatch',
      'a bare moduleAuthority is not an authority binding',
    );

    // (b) Both fence handlers re-wrapped every throw, so a composition fault was
    // reported as a stale fence and a reason-carrying denial lost its reason.
    const fenceKernel = (hook: () => never) => {
      const mem = new MemoryBackend(undefined, undefined, new TestIndexedGenerationBackend());
      return createKernel({
        moduleId: 'engram-live',
        incarnation: 'inc-f6-fence',
        backend: mem,
        coordinator: new RootMutationCoordinator(mem, { fence: hook }),
        generation: {
          fencing: 'required',
          maintenance: { maintenanceFence: () => ({ fenceId: 'maint-f6', epoch: '1' }) },
        },
      }).bindNew(makeGrant()).generationsExact(CLAIM_GEN);
    };
    const faultingGen = fenceKernel(() => {
      throw new TypeError('fence registry offline');
    });
    let fault: unknown;
    try {
      await faultingGen.begin('v-fault', undefined, { fence: { fenceId: 'w-f', epoch: '1' } });
      assert.fail('composition fault: expected a throw');
    } catch (error) {
      fault = error;
    }
    assert.ok(fault instanceof TypeError, `composition fault surfaces unchanged, got ${String(fault)}`);
    expect(fault.message).toBe('fence registry offline');

    const reasonedGen = fenceKernel(() => {
      throw new StorageDeniedError('fence registry revoked', 'released');
    });
    try {
      await reasonedGen.begin('v-reason', undefined, { fence: { fenceId: 'w-r', epoch: '1' } });
      assert.fail('reasoned denial: expected a throw');
    } catch (error) {
      assert.ok(isStorageError(error) && error.code === 'denied', `reasoned denial stays a denial, got ${String(error)}`);
      expect((error as StorageDeniedError).reason).toBe('released');
      expect((error as StorageDeniedError).message).toBe('fence registry revoked');
    }
  });
});
