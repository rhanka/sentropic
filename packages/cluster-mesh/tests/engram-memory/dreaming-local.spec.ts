// Lot 3-S1a: dreaming registration under memory-binding-v2, dual-cursor
// SQLite persistence, Point 6A, refusal extinction, local quiescence.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { ScopeGrant } from '../../src/storage/root-facade.js';
import { StorageInvalidCommandError, StorageUnavailableError } from '../../src/storage/errors.js';
import {
  MEMORY_DREAMING_AGGREGATE_KINDS, MEMORY_DREAMING_CONTRACT_DIGEST, MEMORY_DREAMING_QUERY_NAMES,
  MEMORY_DREAMING_RECORD_KINDS, memoryDescriptorDigest, memoryDreamingContractManifest,
} from '../../src/engram-memory/manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from '../../src/engram-memory/projection.js';
import { memoryDreamingSqliteQuery } from '../../src/engram-memory/sqlite-queries.js';
import {
  createDreamingLocalStore, dreamingExtinctionMarkerDigest, DreamingLocalRefusalError,
  DREAMING_LOCAL_QUIESCENCE_MS, isDreamingLocalQuiescent, type DreamingLlmPortV1,
} from '../../src/engram-memory/dreaming-local.js';

const scope = { tenantId: 'tenant-dream', workspaceId: 'workspace-dream' };
const grant = (): ScopeGrant<unknown> => ({
  token: 'dream-token', moduleId: 'engram-memory', scope, principalId: 'dream-principal',
  operations: ['read', 'write', 'maintain'], issuer: 'dream-host', authorityRevision: '1',
  policyRevision: '1', moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: 'inv-dream' },
});
const llmDouble = (available: boolean): DreamingLlmPortV1 => ({ modelSynthesisAvailable: available });
const openKernel = (dir: string): SqliteKernel =>
  createSqliteKernel({ path: join(dir, 'dream.db'), moduleId: 'engram-memory', cursorSecret: 'dream-secret' });
const DIGEST = `sha256:${'a'.repeat(64)}`;
const extinctionInput = { targetDomain: 'memory', canonicalSubjectKey: 'subject-1',
  sortedCitationDigests: [DIGEST], trackTemplateVersion: 'v3' };

describe('dreaming registration under memory-binding-v2', () => {
  it('registers record, aggregate and query kinds with a pinned digest', () => {
    expect(Object.values(MEMORY_DREAMING_RECORD_KINDS)).toEqual([
      'dreaming-pass-receipt', 'dreaming-recall-boost', 'dreaming-shadow-draft',
      'dreaming-proposal', 'dreaming-refusal-extinction']);
    expect(Object.values(MEMORY_DREAMING_AGGREGATE_KINDS)).toEqual(['dreaming-watermark', 'dreaming-shadow-gate-state']);
    expect([...MEMORY_DREAMING_QUERY_NAMES]).toEqual([
      'dreaming.readWatermark', 'dreaming.readShadowGateState', 'dreaming.listRecallBoosts',
      'dreaming.listProposals', 'dreaming.findRefusalExtinction']);
    expect(memoryDescriptorDigest(memoryDreamingContractManifest())).toBe(MEMORY_DREAMING_CONTRACT_DIGEST);
    expect(MEMORY_DREAMING_CONTRACT_DIGEST).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('parses dreaming keys and refuses malformed ones without StorageInvalidCommandError on valid keys', () => {
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-refusal-extinction-v1', DIGEST]))?.kind)
      .toBe('dreaming-refusal-extinction');
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-refusal-extinction-v1', 'nope']))).toBeNull();
    expect(parseDreamingRecordKey(JSON.stringify(['unknown-v1', 'x']))).toBeNull();
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', 'nightly']))?.triggerKind).toBe('nightly');
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', 'bogus']))).toBeNull();
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-shadow-gate-v1', 'track', 'memory', 'c1']))?.lineage).toBe('track');
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-shadow-gate-v1', 'bogus', 'memory', 'c1']))).toBeNull();
  });

  it('validates dreaming SQLite query inputs and refuses execution only as unavailable', async () => {
    const query = memoryDreamingSqliteQuery('dreaming.findRefusalExtinction');
    await expect(query({ extinction_marker_digest: DIGEST }, 10)).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(query({ extinction_marker_digest: 'nope' }, 10)).rejects.toBeInstanceOf(StorageInvalidCommandError);
    expect(() => memoryDreamingSqliteQuery('dreaming.nope' as never)).toThrow(/unknown/);
  });

  it('pins @sentropic/engram 0.29.2 and resolves its ./dreaming export', async () => {
    const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as
      { devDependencies: Record<string, string>; peerDependencies: Record<string, string> };
    expect(manifest.devDependencies['@sentropic/engram']).toBe('0.29.2');
    expect(manifest.peerDependencies['@sentropic/engram']).toBe('>=0.29.2 <0.30.0');
    expect(import.meta.resolve('@sentropic/engram/dreaming')).toContain('@sentropic/engram');
  });
});

describe('dreaming local store on SqliteKernel', () => {
  it('persists dual cursors and gate state per scope across reopen', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-dream-'));
    let kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      await store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '100', modelSynthesisThroughCursor: '90' });
      await store.writeShadowGateState(scope, { lineage: 'track', targetDomain: 'memory', cohortKey: 'c1', gateState: 'shadow_below_threshold' });
      await store.writeShadowGateState(scope, { lineage: 'h2a', targetDomain: 'memory', cohortKey: 'c1', gateState: 'threshold_met_eligible' });
      kernel.close();
      kernel = openKernel(dir);
      const reopened = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const watermark = await reopened.readWatermark(scope, 'nightly');
      expect([watermark?.deterministicThroughCursor, watermark?.modelSynthesisThroughCursor]).toEqual(['100', '90']);
      expect((await reopened.readShadowGateState(scope, 'track', 'memory', 'c1'))?.gateState).toBe('shadow_below_threshold');
      expect((await reopened.readShadowGateState(scope, 'h2a', 'memory', 'c1'))?.gateState).toBe('threshold_met_eligible');
      await expect(reopened.readWatermark({ tenantId: 'other', workspaceId: 'workspace-dream' }, 'nightly'))
        .rejects.toMatchObject({ code: 'SCOPE_MISMATCH' });
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  it('enforces Point 6A and terminal refusal extinction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      await store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'first' });
      await store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'first' });
      await expect(store.putDreamingRecord('dreaming-proposal', 'p1', { proposalId: 'p1', trackControlled: true, body: 'edited' }))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      const digest = dreamingExtinctionMarkerDigest(extinctionInput);
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(await store.recordRefusalExtinction(extinctionInput)).toBe(digest);
      expect((await store.findRefusalExtinction(digest))?.extinctionMarkerDigest).toBe(digest);
      await expect(store.stageProposal({ proposalId: 'p2', ...extinctionInput })).rejects.toBeInstanceOf(DreamingLocalRefusalError);
      await expect(store.stageProposal({ proposalId: 'p2', ...extinctionInput })).rejects.toMatchObject({ code: 'REFUSED_PROPOSAL_EXTINCT', status: 409 });
      await store.stageProposal({ proposalId: 'p3', ...extinctionInput, sortedCitationDigests: [`sha256:${'b'.repeat(64)}`] });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p3'))?.proposalId).toBe('p3');
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  it('keeps deterministic boosts and model cursor degraded when llm-mesh is absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      await store.advanceWatermark(scope, 'mid-day', { deterministicThroughCursor: '50', modelSynthesisThroughCursor: '40' });
      const watermark = await store.readWatermark(scope, 'mid-day');
      expect([watermark?.deterministicThroughCursor, watermark?.modelSynthesisThroughCursor]).toEqual(['50', '0']);
      await store.putDreamingRecord('dreaming-recall-boost', 'boost-1', { boostId: 'boost-1', recordId: 'r1' });
      expect((await store.listRecallBoosts(['boost-1', 'missing'])).map((row) => row['boostId'])).toEqual(['boost-1']);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  }, 60_000);

  it('applies the 900000 ms local quiescence with zero daemon timers', () => {
    expect(DREAMING_LOCAL_QUIESCENCE_MS).toBe(900_000);
    expect(isDreamingLocalQuiescent(900_000, 0)).toBe(true);
    expect(isDreamingLocalQuiescent(899_999, 0)).toBe(false);
    const source = readFileSync(new URL('../../src/engram-memory/dreaming-local.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/setInterval|setTimeout/);
    expect(createHash('sha256').update(source).digest('hex')).toMatch(/^[0-9a-f]{64}$/);
  });
});
