// K5b-1 (row 14b-1) pure catalogue, types and configuration validation tests
// (SPEC_L3A v4.2 §§8.3, 12.2, 15, 16.1; owner decisions Q1-A & Q2-A).

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  STORAGE_DENIED_REASONS,
  StorageDeniedError,
  isStorageDeniedReason,
  type StorageDeniedReason,
} from '../../src/storage/errors.js';
import {
  validateGenerationDescriptorConfig,
  generationDescriptorDigest,
  type GenerationDescriptorConfig,
} from '../../src/storage/descriptor.js';
import {
  CONSUMER_REQUIREMENTS,
  GENERATION_FAMILY_CATALOGUE,
  PROFILE_IDS,
  matchesGenerationClaim,
  type GenerationFamilyClaim,
} from '../../src/storage/profiles.js';
import type {
  GenerationInput,
  GenerationRuntime,
} from '../../src/storage/generations.js';
import type {
  GenerationRebaseResult,
  GenerationsPort,
  GenerationStageInput,
  LeasedSnapshotsV1Port,
} from '../../src/storage/contracts.js';

// Compile-time type conformance helpers (no runtime effect)
type IsExact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<T extends true> = T;
type AssertAssignable<From, To> = [From] extends [To] ? true : false;

// StorageDeniedReason exact union check
type _CheckDeniedReason = AssertTrue<IsExact<StorageDeniedReason, 'expired' | 'released' | 'not-retained'>>;

// GenerationRuntime -> GenerationsPort preserved method assignability & exact return types
type _CheckBeginParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['begin']>, Parameters<GenerationsPort['begin']>>>;
type _CheckBeginReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['begin']>, ReturnType<GenerationsPort['begin']>>>;
type _CheckSealParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['sealStep']>, Parameters<GenerationsPort['sealStep']>>>;
type _CheckSealReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['sealStep']>, ReturnType<GenerationsPort['sealStep']>>>;
type _CheckPublishParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['publish']>, Parameters<GenerationsPort['publish']>>>;
type _CheckPublishReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['publish']>, ReturnType<GenerationsPort['publish']>>>;
type _CheckAbortParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['abort']>, Parameters<GenerationsPort['abort']>>>;
type _CheckAbortReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['abort']>, ReturnType<GenerationsPort['abort']>>>;
type _CheckStateParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['state']>, Parameters<GenerationsPort['state']>>>;
type _CheckStateReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['state']>, ReturnType<GenerationsPort['state']>>>;
type _CheckPointerParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['pointer']>, Parameters<GenerationsPort['pointer']>>>;
type _CheckPointerReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['pointer']>, ReturnType<GenerationsPort['pointer']>>>;
type _CheckReadRecordParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['readRecord']>, Parameters<GenerationsPort['readRecord']>>>;
type _CheckReadRecordReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['readRecord']>, ReturnType<GenerationsPort['readRecord']>>>;
type _CheckReadProjParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['readProjection']>, Parameters<GenerationsPort['readProjection']>>>;
type _CheckReadProjReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['readProjection']>, ReturnType<GenerationsPort['readProjection']>>>;
type _CheckReceiptParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['receipt']>, Parameters<GenerationsPort['receipt']>>>;
type _CheckReceiptReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['receipt']>, ReturnType<GenerationsPort['receipt']>>>;
type _CheckJournalParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['journal']>, Parameters<GenerationsPort['journal']>>>;
type _CheckJournalReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['journal']>, ReturnType<GenerationsPort['journal']>>>;
type _CheckDisposeParams = AssertTrue<AssertAssignable<Parameters<GenerationRuntime['dispose']>, Parameters<GenerationsPort['dispose']>>>;
type _CheckDisposeReturn = AssertTrue<IsExact<ReturnType<GenerationRuntime['dispose']>, ReturnType<GenerationsPort['dispose']>>>;

// stage input assignability & deliberate rebase return type D1
type _CheckStageInput = AssertTrue<AssertAssignable<GenerationInput, GenerationStageInput>>;
type _CheckRebaseReturn = AssertTrue<IsExact<ReturnType<GenerationsPort['rebase']>, Promise<GenerationRebaseResult>>>;

// LeasedSnapshotsV1Port exact signatures
type _CheckV1Pin = AssertTrue<IsExact<LeasedSnapshotsV1Port['pin'], GenerationRuntime['pin']>>;
type _CheckV1ReadPinned = AssertTrue<IsExact<LeasedSnapshotsV1Port['readPinned'], GenerationRuntime['readPinned']>>;
type _CheckV1Release = AssertTrue<IsExact<LeasedSnapshotsV1Port['release'], GenerationRuntime['release']>>;

// GENERATION_FAMILY_CATALOGUE typed as GenerationFamilyClaim
type _CheckCatalogueType = AssertTrue<AssertAssignable<typeof GENERATION_FAMILY_CATALOGUE, readonly GenerationFamilyClaim[]>>;

const _typeChecks: [
  _CheckDeniedReason,
  _CheckBeginParams, _CheckBeginReturn,
  _CheckSealParams, _CheckSealReturn,
  _CheckPublishParams, _CheckPublishReturn,
  _CheckAbortParams, _CheckAbortReturn,
  _CheckStateParams, _CheckStateReturn,
  _CheckPointerParams, _CheckPointerReturn,
  _CheckReadRecordParams, _CheckReadRecordReturn,
  _CheckReadProjParams, _CheckReadProjReturn,
  _CheckReceiptParams, _CheckReceiptReturn,
  _CheckJournalParams, _CheckJournalReturn,
  _CheckDisposeParams, _CheckDisposeReturn,
  _CheckStageInput, _CheckRebaseReturn,
  _CheckV1Pin, _CheckV1ReadPinned, _CheckV1Release,
  _CheckCatalogueType,
] = [
  true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true,
  true, true, true,
  true,
];

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const M_G =
  'kernel-issued ids;begin captures generation and pointer version;caller cannot refresh base;bounded typed seal freezes input;atomic pointer metadata projections receipt journal publication;stale base cas-conflict;bounded rebase keeps newer observations under guarded heads entry-bound observation frontiers and typed closures;canonical dedup before closure eviction;lineage-tip recovery evidence;producer binding fixed at begin released on abort consumed on publish;composition-registered descriptor classifies records memberships projections relationships;qualified commit authority;composition maintenance fence';
const M_V2 =
  'generation-vector pins;explicit release;backend-clock expiry;bounded pin lifetime;no renewal;read-only;superseded writers never extended;unpinned disposal;typed denial reasons released expired not-retained;durable retention evidence;restart-durable pin metadata with bounded horizon;profile-bound pin provenance';
const M_V1 =
  'generation-vector pins;explicit release;kernel-clock expiry;no renewal;read-only;superseded writers never extended;unpinned disposal';

describe('K5b-1 errors.ts StorageDeniedReason contract (CTD-1b)', () => {
  it('preserves 0.30.1 StorageDeniedError shape for every valid typed argument list', () => {
    expect(_typeChecks.every(Boolean)).toBe(true);
    const cases: Array<{ args: [] | [string] | [string, StorageDeniedReason | undefined]; expectedMsg: string; expectedReason: StorageDeniedReason | undefined }> = [
      { args: [], expectedMsg: 'Denied', expectedReason: undefined },
      { args: ['custom denied'], expectedMsg: 'custom denied', expectedReason: undefined },
      { args: ['explicit undef', undefined], expectedMsg: 'explicit undef', expectedReason: undefined },
      { args: ['pin expired', 'expired'], expectedMsg: 'pin expired', expectedReason: 'expired' },
      { args: ['pin released', 'released'], expectedMsg: 'pin released', expectedReason: 'released' },
      { args: ['pinned generation is not retained', 'not-retained'], expectedMsg: 'pinned generation is not retained', expectedReason: 'not-retained' },
    ];
    for (const c of cases) {
      const err = new StorageDeniedError(...c.args);
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(StorageDeniedError);
      expect(err.name).toBe('StorageDeniedError');
      expect(err.message).toBe(c.expectedMsg);
      expect(err.code).toBe('denied');
      expect(err.reason).toBe(c.expectedReason);
      expect(Object.getOwnPropertyNames(err).filter((k) => k !== 'stack').sort()).toEqual(['code', 'message', 'name', 'reason']);
    }
  });

  it('freezes STORAGE_DENIED_REASONS, validates with isStorageDeniedReason, and throws RangeError on invalid untyped reason', () => {
    expect(Object.isFrozen(STORAGE_DENIED_REASONS)).toBe(true);
    expect([...STORAGE_DENIED_REASONS]).toEqual(['expired', 'released', 'not-retained']);
    expect(() => { (STORAGE_DENIED_REASONS as unknown as string[]).push('other'); }).toThrow(TypeError);
    expect(isStorageDeniedReason('expired')).toBe(true);
    expect(isStorageDeniedReason('released')).toBe(true);
    expect(isStorageDeniedReason('not-retained')).toBe(true);
    for (const bad of [undefined, null, '', 'other', 'EXPIRED', 42, {}]) {
      expect(isStorageDeniedReason(bad)).toBe(false);
    }
    expect(() => new StorageDeniedError('bad', 'bogus' as StorageDeniedReason)).toThrow(RangeError);
    expect(() => new StorageDeniedError('bad', '' as StorageDeniedReason)).toThrow(RangeError);
  });
});

describe('K5b-1 descriptor.ts GenerationDescriptorConfig validation and digest', () => {
  const validConfig = (): GenerationDescriptorConfig => ({
    recordRules: [
      { prefix: 'commit:', mutability: 'immutable-canonical', dependentMemberships: ['m:commit:'], dependentProjections: ['p:commit:'] },
      { prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'refs', dependentProjections: ['p:ref:'] },
    ],
    membershipRules: [
      { prefix: 'm:commit:', allowRemoval: true, observationDomain: 'refs' },
      { prefix: 'm:ref:', allowRemoval: true, observationDomain: 'refs' },
    ],
    projectionRules: [
      { prefix: 'p:commit:', allowTombstone: false },
      { prefix: 'p:ref:', allowTombstone: true, observationDomain: 'refs' },
    ],
    relationshipRules: [
      { relationshipType: 'parent', mutability: 'immutable-canonical' },
      { relationshipType: 'points-to', mutability: 'mutable-visibility', observationDomain: 'refs' },
    ],
    privateViewPrefixes: ['private:'],
    observationDomains: ['refs'],
    allowMutableProjectionTombstones: true,
  });

  it('accepts a valid generation descriptor configuration', () => {
    expect(validateGenerationDescriptorConfig(validConfig())).toEqual({ ok: true, errors: [] });
  });

  it('rejects every (1)-(7) invalid configuration case', () => {
    // (1) equal or overlapping prefixes in recordRules, membershipRules, projectionRules
    const dupRecord = validConfig();
    expect(validateGenerationDescriptorConfig({
      ...dupRecord,
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'commit:sub:', mutability: 'mutable-visibility' },
      ],
    })).toMatchObject({ ok: false });
    expect(validateGenerationDescriptorConfig({
      ...dupRecord,
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical' },
        { prefix: 'commit:sub:', mutability: 'mutable-visibility' },
      ],
    }).errors.join('; ')).toContain('ambiguous generation key-space rule');

    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      membershipRules: [
        { prefix: 'm:', allowRemoval: false },
        { prefix: 'm:commit:', allowRemoval: false },
      ],
    }).errors.join('; ')).toContain('ambiguous generation key-space rule');

    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      projectionRules: [
        { prefix: 'p:commit:', allowTombstone: false },
        { prefix: 'p:commit:', allowTombstone: false },
      ],
    }).errors.join('; ')).toContain('ambiguous generation key-space rule');

    // (2) empty prefix, empty or duplicate domain
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      recordRules: [{ prefix: '', mutability: 'immutable-canonical' }],
    }).ok).toBe(false);
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      observationDomains: ['refs', ''],
    }).ok).toBe(false);
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      observationDomains: ['refs', 'refs'],
    }).ok).toBe(false);

    // (3) undeclared observationDomain
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      recordRules: [{ prefix: 'ref:', mutability: 'mutable-visibility', observationDomain: 'unknown' }],
    }).ok).toBe(false);

    // (4) allowTombstone on projection dependent on immutable-canonical record
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      projectionRules: [
        { prefix: 'p:commit:', allowTombstone: true },
        { prefix: 'p:ref:', allowTombstone: true, observationDomain: 'refs' },
      ],
    }).ok).toBe(false);

    // (5) allowRemoval on membership matching immutable-canonical record without observationDomain
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      membershipRules: [
        { prefix: 'm:commit:', allowRemoval: true },
        { prefix: 'm:ref:', allowRemoval: true, observationDomain: 'refs' },
      ],
    }).ok).toBe(false);

    // (6) dependentMemberships / dependentProjections matching no rule when tables are present
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentMemberships: ['m:missing:'] },
      ],
    }).ok).toBe(false);
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      recordRules: [
        { prefix: 'commit:', mutability: 'immutable-canonical', dependentProjections: ['p:missing:'] },
      ],
    }).ok).toBe(false);

    // (7) empty privateViewPrefixes entry
    expect(validateGenerationDescriptorConfig({
      ...validConfig(),
      privateViewPrefixes: ['private:', ''],
    }).ok).toBe(false);
  });

  it('produces a deterministic SHA-256 digest stable under rule reordering', () => {
    const a = validConfig();
    const b: GenerationDescriptorConfig = {
      ...a,
      recordRules: [...a.recordRules].reverse(),
      membershipRules: [...(a.membershipRules ?? [])].reverse(),
      projectionRules: [...(a.projectionRules ?? [])].reverse(),
      relationshipRules: [...(a.relationshipRules ?? [])].reverse(),
      observationDomains: ['refs'],
    };
    const d1 = generationDescriptorDigest(a);
    const d2 = generationDescriptorDigest(b);
    expect(d1).toMatch(/^[a-f0-9]{64}$/);
    expect(d1).toBe(d2);
    const mutated = generationDescriptorDigest({ ...a, allowMutableProjectionTombstones: false });
    expect(mutated).not.toBe(d1);
  });
});

describe('K5b-1 profiles.ts GENERATION_FAMILY_CATALOGUE and matchesGenerationClaim', () => {
  it('exposes frozen ratified Rule 7.2 claims matching recomputed SHA-256 digests', () => {
    expect(Object.isFrozen(GENERATION_FAMILY_CATALOGUE)).toBe(true);
    for (const claim of GENERATION_FAMILY_CATALOGUE) expect(Object.isFrozen(claim)).toBe(true);

    const expectedGen = sha256(`k5b-generations:generations-v1:${M_G};descriptor-authorized mutable visibility tombstones`);
    const expectedV1 = sha256(`k5-generations-v1:leased-snapshots-v1:${M_V1}`);
    const expectedV2 = sha256(`k5b-generations:leased-snapshots-v2:${M_V2};authenticated boundary reopening`);

    expect(expectedGen).toBe('077555a89c2958b0f7e4649f2cc919591dfd1d65f9731e78c52e82a1036ddd64');
    expect(expectedV1).toBe('fa8c5d8bafe904a7be33b9826c0a061d068b5d13ba4754f9e4e3f3135bd5c058');
    expect(expectedV2).toBe('8f3e88edf0347ae0394c7a73086fbe790dd1954e25271cdccb7d1f270e6906a0');

    expect(GENERATION_FAMILY_CATALOGUE).toEqual([
      { profile: 'generations-v1', version: '1', digest: expectedGen },
      { profile: 'leased-snapshots-v1', version: '1', digest: expectedV1 },
      { profile: 'leased-snapshots-v2', version: '2', digest: expectedV2 },
    ]);

    const gen = GENERATION_FAMILY_CATALOGUE[0]!;
    expect(matchesGenerationClaim(gen, { ...gen })).toBe(true);
    expect(matchesGenerationClaim(gen, { ...gen, digest: '0'.repeat(64) })).toBe(false);
    expect(matchesGenerationClaim(gen, { ...gen, version: '2' })).toBe(false);
    expect(matchesGenerationClaim(gen, { ...gen, profile: 'leased-snapshots-v1' })).toBe(false);
  });

  it('keeps PROFILE_IDS and CONSUMER_REQUIREMENTS frozen and untouched in K5b-1', () => {
    expect(Object.isFrozen(PROFILE_IDS)).toBe(true);
    expect(Object.isFrozen(CONSUMER_REQUIREMENTS)).toBe(true);
  });
});
