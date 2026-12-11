// Lot 3-S1a: dreaming registration under memory-binding-v2, dual-cursor
// SQLite persistence, Point 6A, refusal extinction, local quiescence.
//
// Kernel cost: every mutation ends in a durable scope flush (WAL + FULL),
// so commit latency is fsync latency. Each test gets its own kernel on a
// tmpfs directory, where that flush costs milliseconds; on a disk-backed
// directory the same bounded work needs seconds and blows the default
// budget. Per-test kernels also isolate state, so no test inherits another
// test's watermarks or records.
import { readFileSync } from 'node:fs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { ScopeGrant } from '../../src/storage/root-facade.js';
import { StorageInvalidCommandError, StorageUnavailableError } from '../../src/storage/errors.js';
import {
  MEMORY_AGGREGATE_KINDS, MEMORY_DREAMING_AGGREGATE_KINDS, MEMORY_DREAMING_KEY_FAMILIES,
  MEMORY_DREAMING_KEY_FORMATS, MEMORY_DREAMING_QUERY_NAMES, MEMORY_DREAMING_RECORD_KINDS,
  MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_QUERY_NAMES, MEMORY_RECORD_KINDS,
  MEMORY_CONTRACT_DIGEST, MEMORY_DREAMING_CONTRACT_DIGEST, checkMemoryDreamingKeyFamilies, memoryContractManifest, memoryDescriptorDigest, memoryDreamingContractManifest,
} from '../../src/engram-memory/manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from '../../src/engram-memory/projection.js';
import { createMemorySqliteQueries, MEMORY_SQLITE_QUERIES } from '../../src/engram-memory/sqlite-queries.js';
import { validateDreamingQueryInput } from '../../src/engram-memory/dreaming-queries.js';
import {
  createDreamingLocalStore, dreamingExtinctionMarkerDigest, dreamingOutboxSegmentKey,
  DREAMING_LOCAL_QUIESCENCE_MS, isDreamingLocalQuiescent, type DreamingLlmPortV1,
} from '../../src/engram-memory/dreaming-local.js';

const scope = { tenantId: 'tenant-dream', workspaceId: 'workspace-dream' };
const grant = (): ScopeGrant<unknown> => ({
  token: 'dream-token', moduleId: 'engram-memory', scope, principalId: 'dream-principal',
  operations: ['read', 'write', 'maintain'], issuer: 'dream-host', authorityRevision: '1',
  policyRevision: '1', moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: 'inv-dream' },
});
const llmDouble = (available: boolean): DreamingLlmPortV1 => ({ modelSynthesisAvailable: available });
const DIGEST = `sha256:${'a'.repeat(64)}`;
const extinctionInput = { targetDomain: 'memory', canonicalSubjectKey: 'subject-1',
  sortedCitationDigests: [DIGEST], trackTemplateVersion: 'v3' };

// Tmpfs when available: durable flushes land in memory, so each test's
// bounded store work stays inside the default budget with no raised
// timeout. Falls back to the OS tempdir where /dev/shm is absent.
const fastDir = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const openKernel = (dir: string): SqliteKernel =>
  createSqliteKernel({ path: join(dir, 'dream.db'), moduleId: 'engram-memory', cursorSecret: 'dream-secret' });

describe('dreaming registration under memory-binding-v2', () => {
  it('registers dreaming kinds and queries in the canonical registries', () => {
    for (const family of Object.keys(MEMORY_DREAMING_RECORD_KINDS)) {
      expect(MEMORY_RECORD_KINDS[family as keyof typeof MEMORY_RECORD_KINDS], family)
        .toBe(MEMORY_DREAMING_RECORD_KINDS[family]);
    }
    for (const family of Object.keys(MEMORY_DREAMING_AGGREGATE_KINDS)) {
      expect(MEMORY_AGGREGATE_KINDS[family as keyof typeof MEMORY_AGGREGATE_KINDS], family)
        .toBe(MEMORY_DREAMING_AGGREGATE_KINDS[family]);
    }
    for (const name of MEMORY_DREAMING_QUERY_NAMES) expect(MEMORY_QUERY_NAMES).toContain(name);
    expect(validateDreamingQueryInput).toBeTypeOf('function');
  });

  it('keeps every declared dreaming key format executable', () => {
    expect(() => checkMemoryDreamingKeyFamilies()).not.toThrow();
    expect(MEMORY_DREAMING_KEY_FORMATS).toEqual(
      MEMORY_DREAMING_KEY_FAMILIES.map((entry) => JSON.stringify([entry.family, ...entry.slots.map((slot) => `<${slot}>`)])),
    );
    const exemplar = (slot: string): string =>
      slot === 'trigger_kind' ? 'nightly'
        : slot === 'lineage' ? 'track'
          : slot.endsWith('digest') ? DIGEST : 'x';
    for (const entry of MEMORY_DREAMING_KEY_FAMILIES) {
      const key = JSON.stringify([entry.family, ...entry.slots.map(exemplar)]);
      const parsed = entry.registry === 'record' ? parseDreamingRecordKey(key) : parseDreamingAggregateKey(key);
      expect(parsed, `${entry.family} must parse its own declared format`).not.toBeNull();
    }
    // A declared but unregistered extra slot must not parse.
    const overlong = JSON.stringify(['dreaming-watermark-v1', 'nightly', 'extra']);
    expect(parseDreamingAggregateKey(overlong)).toBeNull();
  });

  it('gives the shadow verification receipt its own family', () => {
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-shadow-draft-v1', 'draft-1']))?.kind)
      .toBe('dreaming-shadow-draft');
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-shadow-verification-receipt-v1', 'receipt-1']))?.kind)
      .toBe('dreaming-shadow-verification-receipt');
  });

  it('validates the caller trigger kind instead of a key it just built', () => {
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', 'bogus']))).toBeNull();
    for (const triggerKind of MEMORY_DREAMING_TRIGGER_KINDS) {
      expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', triggerKind]))?.triggerKind)
        .toBe(triggerKind);
    }
  });

  it('keeps the dreaming contract version independent of the metamodel version', () => {
    expect(memoryDreamingContractManifest()['contractVersion']).toBe('memory-dreaming-v1');
  });

  it('recomputes both pinned digests from their manifests', () => {
    expect(memoryDescriptorDigest(memoryContractManifest())).toBe(MEMORY_CONTRACT_DIGEST);
    expect(memoryDescriptorDigest(memoryDreamingContractManifest())).toBe(MEMORY_DREAMING_CONTRACT_DIGEST);
  });
});

describe('dreaming SQLite queries', () => {
  it('validates inputs once per name and refuses unbounded id pages', async () => {
    await expect(MEMORY_SQLITE_QUERIES['dreaming.findRefusalExtinction']!({ extinction_marker_digest: 'nope' }, 10))
      .rejects.toBeInstanceOf(StorageInvalidCommandError);
    await expect(MEMORY_SQLITE_QUERIES['dreaming.listRecallBoosts']!({ ids: new Array(2001).fill('x') }, 10))
      .rejects.toBeInstanceOf(StorageInvalidCommandError);
    expect(() => validateDreamingQueryInput('dreaming.nope', {})).toThrow(/unknown/);
  });

  it('dispatches a registered dreaming name into the bound store', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      await store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '41' });
      const bound = createMemorySqliteQueries(store);
      const rows = await bound['dreaming.readWatermark']!({ trigger_kind: 'nightly' }, 10);
      expect(rows.map((row) => row['deterministic_through_cursor'] ?? row['deterministicThroughCursor'])).toEqual(['41']);
      // An unbound registration refuses as unavailable, never as invalid.
      await expect(MEMORY_SQLITE_QUERIES['dreaming.readWatermark']!({ trigger_kind: 'nightly' }, 10))
        .rejects.toBeInstanceOf(StorageUnavailableError);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('dreaming local store on SqliteKernel', () => {
  it('persists dual cursors and gate state per scope across close and reopen', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    let kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      await store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '100', modelSynthesisThroughCursor: '90' });
      await store.writeShadowGateState(scope, { lineage: 'track', targetDomain: 'memory', cohortKey: 'c1', gateState: 'shadow_below_threshold' });
      kernel.close();
      kernel = openKernel(dir);
      const reopened = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const watermark = await reopened.readWatermark(scope, 'nightly');
      expect([watermark?.deterministicThroughCursor, watermark?.modelSynthesisThroughCursor]).toEqual(['100', '90']);
      expect((await reopened.readShadowGateState(scope, 'track', 'memory', 'c1'))?.gateState).toBe('shadow_below_threshold');
      await expect(reopened.readWatermark({ tenantId: 'other', workspaceId: 'workspace-dream' }, 'nightly'))
        .rejects.toBeInstanceOf(Error);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('enforces Point 6A on both sides inside the write transaction', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      // A track-controlled record is created once, then frozen: even a
      // byte-identical rewrite is refused.
      await store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'first' });
      await expect(store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'first' }))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      await expect(store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'edited' }))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p1'))?.['body']).toBe('first');
      // Incoming carries the flag: an ordinary incumbent is never promoted to
      // Track control by a dreaming amendment.
      await store.putDreamingRecord('dreaming-proposal', 'p2', { proposalId: 'p2', body: 'plain' });
      await expect(store.putDreamingRecord('dreaming-proposal', 'p2', { proposalId: 'p2', trackControlled: true, body: 'plain' }))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p2'))?.['trackControlled']).toBeUndefined();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a terminal refusal extinction in the proposal write transaction', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      const digest = dreamingExtinctionMarkerDigest(extinctionInput);
      expect(digest).toBe(dreamingExtinctionMarkerDigest(extinctionInput));
      expect(await store.recordRefusalExtinction(extinctionInput)).toBe(digest);
      expect((await store.findRefusalExtinction(digest))?.extinctionMarkerDigest).toBe(digest);
      await expect(store.stageProposal({ proposalId: 'p2', ...extinctionInput }))
        .rejects.toMatchObject({ code: 'REFUSED_PROPOSAL_EXTINCT', status: 409 });
      await store.stageProposal({ proposalId: 'p3', ...extinctionInput, sortedCitationDigests: [`sha256:${'b'.repeat(64)}`] });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p3'))?.proposalId).toBe('p3');
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps deterministic boosts and model cursor degraded when llm-mesh is absent', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      const row = await store.advanceWatermark(scope, 'mid-day', { deterministicThroughCursor: '50', modelSynthesisThroughCursor: '40' });
      expect([row.deterministicThroughCursor, row.modelSynthesisThroughCursor]).toEqual(['50', '0']);
      expect(row.degradedDeterministicOnly).toBe(true);
      await expect(store.advanceWatermark(scope, 'mid-day', { deterministicThroughCursor: '51', modelSynthesisThroughCursor: '60' }))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      await store.putDreamingRecord('dreaming-recall-boost', 'boost-1', { boostId: 'boost-1', recordId: 'r1' });
      expect((await store.listRecallBoosts(['boost-1', 'missing'])).map((entry) => entry['boostId'])).toEqual(['boost-1']);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns the stored receipt instead of calling the model twice', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const synthesise = async (): Promise<{ batchDigest: string }> => { calls += 1; return { batchDigest: DIGEST }; };
      const input = { tenantId: scope.tenantId, workspaceId: scope.workspaceId, moduleId: 'engram-memory',
        triggerKind: 'nightly' as const, canonicalWindowId: 'window-1', fromJournalCursor: '0',
        throughJournalCursor: '7', policyDigest: DIGEST };
      const first = await store.runPass(input, synthesise);
      const second = await store.runPass(input, synthesise);
      expect(calls).toBe(1);
      expect(second.passIdempotencyKey).toBe(first.passIdempotencyKey);
      expect(second.synthesised).toBe(false);
      expect(first.passIdempotencyKey.startsWith('idem:dream:v1:')).toBe(true);
      // Overlapping wakeups for the same tuple also synthesise once.
      const raced = { ...input, canonicalWindowId: 'window-race' };
      const [raceA, raceB] = await Promise.all([store.runPass(raced, synthesise), store.runPass(raced, synthesise)]);
      expect(calls).toBe(2);
      expect(raceB.passIdempotencyKey).toBe(raceA.passIdempotencyKey);
      expect([raceA.synthesised, raceB.synthesised].sort()).toEqual([false, true]);
      // A grant without write and maintain operations is refused at bind.
      expect(() => createDreamingLocalStore({ kernel, grant: { ...grant(), operations: ['read'] } }))
        .toThrow(/write operation/);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('derives the frozen outbox segment key', () => {
    expect(JSON.parse(dreamingOutboxSegmentKey('7', DIGEST))).toEqual(['memory-outbox-v1', '7', DIGEST]);
    expect(() => dreamingOutboxSegmentKey('7', 'nope')).toThrow();
  });

  it('applies the 900000 ms local quiescence with zero daemon timers', () => {
    expect(DREAMING_LOCAL_QUIESCENCE_MS).toBe(900_000);
    expect(isDreamingLocalQuiescent(900_000, 0)).toBe(true);
    expect(isDreamingLocalQuiescent(899_999, 0)).toBe(false);
    const source = readFileSync(new URL('../../src/engram-memory/dreaming-local.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/setInterval|setTimeout/);
  });
});

describe('dreaming package pins', () => {
  it('pins @sentropic/engram 0.29.2 and resolves its ./dreaming export', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as
      { devDependencies: Record<string, string>; peerDependencies: Record<string, string> };
    expect(manifest.devDependencies['@sentropic/engram']).toBe('0.29.2');
    expect(manifest.peerDependencies['@sentropic/engram']).toBe('>=0.29.2 <0.30.0');
    expect(import.meta.resolve('@sentropic/engram/dreaming')).toContain('@sentropic/engram');
  });
});
