// Lot 3-S1a: dreaming registration under memory-binding-v2, dual-cursor
// SQLite persistence, Point 6A, refusal extinction, local quiescence.
//
// Kernel cost: every mutation ends in a durable scope flush (WAL + FULL),
// so commit latency is fsync latency. Each test gets its own kernel on a
// tmpfs directory, where that flush costs milliseconds; on a disk-backed
// directory the same bounded work needs seconds and blows the default
// budget. Per-test kernels also isolate state, so no test inherits another
// test's watermarks or records.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteKernel, type SqliteKernel } from '../../src/storage/sqlite/index.js';
import type { AtomicUnit } from '../../src/storage/atomic.js';
import type { ScopeGrant } from '../../src/storage/root-facade.js';
import { StorageDeniedError, StorageInvalidCommandError, StorageUnavailableError } from '../../src/storage/errors.js';
import {
  MEMORY_AGGREGATE_KINDS, MEMORY_DREAMING_AGGREGATE_KINDS, MEMORY_DREAMING_KEY_FAMILIES,
  MEMORY_DREAMING_KEY_FORMATS, MEMORY_DREAMING_QUERY_NAMES, MEMORY_DREAMING_RECORD_KINDS,
  MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_QUERY_NAMES, MEMORY_RECORD_KINDS,
  MEMORY_CONTRACT_DIGEST, MEMORY_DREAMING_CONTRACT_DIGEST, checkMemoryDreamingKeyFamilies, memoryContractManifest, memoryDescriptorDigest, memoryDreamingContractManifest,
} from '../../src/engram-memory/manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from '../../src/engram-memory/projection.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import { createMemorySqliteQueries, MEMORY_SQLITE_QUERIES } from '../../src/engram-memory/sqlite-queries.js';
import { validateDreamingQueryInput } from '../../src/engram-memory/dreaming-queries.js';
import {
  createDreamingLocalStore, dreamingExtinctionMarkerDigest, dreamingOutboxSegmentKey, dreamingOutboxSegmentRecord,
  dreamingPassIdempotencyKey, DREAMING_LOCAL_QUIESCENCE_MS, isDreamingLocalQuiescent, type DreamingLlmPortV1,
  type DreamingPassResultV1, type DreamingStageProposalV1, type DreamingSynthesisAdapterV1,
} from '../../src/engram-memory/dreaming-local.js';

const scope = { tenantId: 'tenant-dream', workspaceId: 'workspace-dream' };
const grant = (overrides: Partial<ScopeGrant<unknown>> = {}): ScopeGrant<unknown> => ({
  token: 'dream-token', moduleId: 'engram-memory', scope, principalId: 'dream-principal',
  operations: ['read', 'write', 'maintain'], issuer: 'dream-host', authorityRevision: '1',
  policyRevision: '1', moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: 'inv-dream' },
  ...overrides,
});
const llmDouble = (available: boolean): DreamingLlmPortV1 => ({ modelSynthesisAvailable: available });
const DIGEST = `sha256:${'a'.repeat(64)}`;
const extinctionInput = { targetDomain: 'memory', canonicalSubjectKey: 'subject-1',
  sortedCitationDigests: [DIGEST], trackTemplateVersion: 'v3' };
const sha256 = (text: string): string => `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
// Independent canonical vectors: ASCII-key-sorted JCS string literals hashed
// with node:crypto, never through the production canonicalizer or digest
// builder under test.
const EXTINCTION_VECTOR = sha256('{"canonical_subject_key":"subject-1","sorted_citation_digests":["'
  + `${DIGEST}"],"target_domain":"memory","track_template_version":"v3"}`);
const passTuple = {
  tenantId: scope.tenantId, workspaceId: scope.workspaceId, moduleId: 'engram-memory',
  triggerKind: 'nightly' as const, canonicalWindowId: 'window-1', fromJournalCursor: '0',
  throughJournalCursor: '7', policyDigest: DIGEST,
};
const PASS_KEY_VECTOR = 'idem:dream:v1:' + sha256('{"canonical_window_id":"window-1","from_journal_cursor":"0",'
  + `"module_id":"engram-memory","policy_digest":${JSON.stringify(DIGEST)},"tenant_id":"tenant-dream",`
  + '"through_journal_cursor":"7","trigger_kind":"nightly","workspace_id":"workspace-dream"}').slice('sha256:'.length);
// Admitted local pass: local plane, quiescent scope (>= 900_000 ms idle).
const admission = { plane: 'local' as const, nowMs: 1_000_000, lastActivityMs: 0 };
const boostRow = (boostRowId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema_version: 1, boost_row_id: boostRowId, record_id: 'record-1',
  pass_idempotency_key: `idem:dream:v1:${'b'.repeat(64)}`, source_trigger_kind: 'mid-day',
  projectedContextTrigger: 'mid-day', trackControlled: false, attention_score_q16: 32768,
  source_digest_sha256: DIGEST, created_at: '2026-01-01T00:00:00.000Z', ...overrides,
});

// Tmpfs when available: durable flushes land in memory, so each test's
// bounded store work stays inside the default budget with no raised
// timeout. Falls back to the OS tempdir where /dev/shm is absent.
const fastDir = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const openKernel = (dir: string): SqliteKernel =>
  createSqliteKernel({ path: join(dir, 'dream.db'), moduleId: 'engram-memory', cursorSecret: 'dream-secret' });

describe('dreaming registration under memory-binding-v2', () => {
  it('registers dreaming kinds and queries in the canonical registries', () => {
    // Explicit expected contents: the registries are asserted against a
    // literal, never against themselves (a derived check cannot notice a
    // family disappearing from both sides).
    expect(MEMORY_DREAMING_RECORD_KINDS).toEqual({
      'dreaming-pass-receipt-v1': 'dreaming-pass-receipt',
      'dreaming-recall-boost-v1': 'dreaming-recall-boost',
      'dreaming-shadow-draft-v1': 'dreaming-shadow-draft',
      'dreaming-shadow-verification-receipt-v1': 'dreaming-shadow-verification-receipt',
      'dreaming-proposal-v1': 'dreaming-proposal',
      'dreaming-refusal-extinction-v1': 'dreaming-refusal-extinction',
    });
    // Restored complete-list assertion (M4): the aggregate registry is pinned
    // as a whole, so a dropped or renamed family fails here and not only in a
    // per-key lookup.
    expect(Object.values(MEMORY_DREAMING_AGGREGATE_KINDS)).toEqual(['dreaming-watermark', 'dreaming-shadow-gate-state']);
    expect(MEMORY_AGGREGATE_KINDS['dreaming-watermark-v1']).toBe('dreaming-watermark');
    expect(MEMORY_AGGREGATE_KINDS['dreaming-shadow-gate-v1']).toBe('dreaming-shadow-gate-state');
    expect([...MEMORY_DREAMING_QUERY_NAMES]).toEqual([
      'dreaming.readWatermark', 'dreaming.readShadowGateState', 'dreaming.listRecallBoosts',
      'dreaming.listProposals', 'dreaming.findRefusalExtinction',
    ]);
    for (const [family, kind] of Object.entries(MEMORY_DREAMING_RECORD_KINDS)) {
      expect(MEMORY_RECORD_KINDS[family as keyof typeof MEMORY_RECORD_KINDS], family).toBe(kind);
    }
    for (const [family, kind] of Object.entries(MEMORY_DREAMING_AGGREGATE_KINDS)) {
      expect(MEMORY_AGGREGATE_KINDS[family as keyof typeof MEMORY_AGGREGATE_KINDS], family).toBe(kind);
    }
    for (const name of MEMORY_DREAMING_QUERY_NAMES) expect(MEMORY_QUERY_NAMES).toContain(name);
  });

  it('refuses malformed dreaming keys without throwing on valid ones', () => {
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-refusal-extinction-v1', DIGEST]))?.kind)
      .toBe('dreaming-refusal-extinction');
    // Malformed extinction id: the marker key must carry a sha256 digest.
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-refusal-extinction-v1', 'nope']))).toBeNull();
    expect(parseDreamingRecordKey(JSON.stringify(['unknown-v1', 'x']))).toBeNull();
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', 'nightly']))?.triggerKind).toBe('nightly');
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-watermark-v1', 'bogus']))).toBeNull();
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-shadow-gate-v1', 'track', 'memory', 'c1']))?.lineage).toBe('track');
    // Invalid lineage: gate state is never shared across an unregistered lineage.
    expect(parseDreamingAggregateKey(JSON.stringify(['dreaming-shadow-gate-v1', 'bogus', 'memory', 'c1']))).toBeNull();
  });

  it('keeps every declared dreaming key format executable', () => {
    expect(() => checkMemoryDreamingKeyFamilies()).not.toThrow();
    expect(MEMORY_DREAMING_KEY_FORMATS).toEqual(
      MEMORY_DREAMING_KEY_FAMILIES.map((entry) => JSON.stringify([entry.family, ...entry.slots.map((slot) => `<${slot}>`)])),
    );
    const exemplar = (slot: string): string =>
      slot === 'trigger_kind' ? 'nightly'
        : slot === 'lineage' ? 'track'
          : slot === 'pass_idempotency_key' ? `idem:dream:v1:${'c'.repeat(64)}`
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
    // #13: a pass-receipt id is the derived idempotency key it settles, never
    // an arbitrary string, so redelivery can address the receipt it holds.
    const passKey = `idem:dream:v1:${'c'.repeat(64)}`;
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-pass-receipt-v1', passKey]))?.recordId).toBe(passKey);
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-pass-receipt-v1', 'arbitrary-id']))).toBeNull();
    expect(parseDreamingRecordKey(JSON.stringify(['dreaming-pass-receipt-v1', `idem:dream:v1:${'C'.repeat(64)}`]))).toBeNull();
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
    // #16: a horizon no registered dreaming query can honour is refused
    // instead of accepted and dropped.
    expect(() => validateDreamingQueryInput('dreaming.findRefusalExtinction',
      { extinction_marker_digest: DIGEST, through_cursor: '7' })).toThrow(/not cursor-bounded/);
    expect(validateDreamingQueryInput('dreaming.findRefusalExtinction', { extinction_marker_digest: DIGEST }))
      .toEqual({ kind: 'extinction', extinctionMarkerDigest: DIGEST });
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
      await store.writeShadowGateState(scope, { lineage: 'h2a', targetDomain: 'memory', cohortKey: 'c1', gateState: 'threshold_met_eligible' });
      kernel.close();
      kernel = openKernel(dir);
      const reopened = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const watermark = await reopened.readWatermark(scope, 'nightly');
      expect([watermark?.deterministicThroughCursor, watermark?.modelSynthesisThroughCursor]).toEqual(['100', '90']);
      expect((await reopened.readShadowGateState(scope, 'track', 'memory', 'c1'))?.gateState).toBe('shadow_below_threshold');
      // Lineage isolation: the second lineage keeps its own gate state.
      expect((await reopened.readShadowGateState(scope, 'h2a', 'memory', 'c1'))?.gateState).toBe('threshold_met_eligible');
      // Scope mismatch is a denial, not an incidental failure: the store is
      // bound to its tenant and workspace.
      await expect(reopened.readWatermark({ tenantId: 'other', workspaceId: 'workspace-dream' }, 'nightly'))
        .rejects.toMatchObject({ name: 'StorageDeniedError', code: 'denied',
          message: 'dreaming operation is bound to its tenant and workspace scope' });
      await expect(reopened.readWatermark({ tenantId: 'tenant-dream', workspaceId: 'other-workspace' }, 'nightly'))
        .rejects.toBeInstanceOf(StorageDeniedError);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('isolates watermarks and gate state across two tenants and two workspaces', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const otherTenant = { tenantId: 'tenant-other', workspaceId: 'workspace-dream' };
      const otherWorkspace = { tenantId: 'tenant-dream', workspaceId: 'workspace-other' };
      const storeA = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const storeB = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-b', scope: otherTenant }), llm: llmDouble(true) });
      const storeC = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-c', scope: otherWorkspace }), llm: llmDouble(true) });
      await storeA.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '10' });
      await storeA.writeShadowGateState(scope, { lineage: 'track', targetDomain: 'memory', cohortKey: 'c1', gateState: 'threshold_met_eligible' });
      await storeB.advanceWatermark(otherTenant, 'nightly', { deterministicThroughCursor: '20' });
      await storeC.advanceWatermark(otherWorkspace, 'nightly', { deterministicThroughCursor: '30' });
      expect((await storeA.readWatermark(scope, 'nightly'))?.deterministicThroughCursor).toBe('10');
      expect((await storeB.readWatermark(otherTenant, 'nightly'))?.deterministicThroughCursor).toBe('20');
      expect((await storeC.readWatermark(otherWorkspace, 'nightly'))?.deterministicThroughCursor).toBe('30');
      // Gate state is per (tenant, workspace, lineage) and never shared.
      expect(await storeB.readShadowGateState(otherTenant, 'track', 'memory', 'c1')).toBeNull();
      expect(await storeC.readShadowGateState(otherWorkspace, 'track', 'memory', 'c1')).toBeNull();
      expect((await storeA.readShadowGateState(scope, 'track', 'memory', 'c1'))?.gateState).toBe('threshold_met_eligible');
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('enforces Point 6A on both sides inside the write transaction', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      const proposal = (proposalId: string, overrides: Record<string, unknown> = {}): DreamingStageProposalV1 =>
        ({ proposalId, ...extinctionInput, ...overrides });
      // A track-controlled record is created once, then frozen: even a
      // byte-identical rewrite is refused.
      await store.stageProposal(proposal('p1', { trackControlled: true, body: 'first' }));
      await expect(store.stageProposal(proposal('p1', { trackControlled: true, body: 'first' })))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      await expect(store.stageProposal(proposal('p1', { trackControlled: true, body: 'edited' })))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p1'))?.['body']).toBe('first');
      // Incoming carries the flag: an ordinary incumbent is never promoted to
      // Track control by a dreaming amendment.
      await store.stageProposal(proposal('p2', { body: 'plain' }));
      await expect(store.stageProposal(proposal('p2', { trackControlled: true, body: 'plain' })))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      expect((await store.readDreamingRecord('dreaming-proposal', 'p2'))?.['trackControlled']).toBeUndefined();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('resolves a supersession target and refuses a Track-controlled incumbent', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      const proposal = (proposalId: string, overrides: Record<string, unknown> = {}): DreamingStageProposalV1 =>
        ({ proposalId, ...extinctionInput, ...overrides });
      await store.stageProposal(proposal('s1'));
      await store.stageProposal(proposal('s2', { supersedesProposalId: 's1' }));
      const superseding = await store.readDreamingRecord('dreaming-proposal', 's2');
      expect(superseding?.['supersedesProposalId']).toBe('s1');
      // The resolution is durable: the incumbent content hash is recorded.
      expect(superseding?.['supersedesDigest']).toMatch(/^sha256:[0-9a-f]{64}$/);
      // A Track-controlled incumbent routes to a refusal, never a supersession.
      await store.stageProposal(proposal('s3', { trackControlled: true }));
      await expect(store.stageProposal(proposal('s4', { supersedesProposalId: 's3' })))
        .rejects.toMatchObject({ code: 'TRACK_CONTROLLED_IMMUTABLE' });
      // An unknown target is refused, never silently ignored.
      await expect(store.stageProposal(proposal('s5', { supersedesProposalId: 'missing' })))
        .rejects.toThrow(/supersession target does not exist/);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a representation that does not match its registered family', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      await expect(store.putDreamingRecord('dreaming-recall-boost', 'b1', { schema_version: 2, boost_row_id: 'b1' }))
        .rejects.toThrow(/schema_version/);
      await expect(store.putDreamingRecord('dreaming-recall-boost', 'b2', { boost_row_id: 'b2' }))
        .rejects.toThrow(/schema_version/);
      await expect(store.putDreamingRecord('dreaming-recall-boost', 'b3', boostRow('b3', { source_digest_sha256: 'nope' })))
        .rejects.toThrow(/source_digest_sha256/);
      await expect(store.putDreamingRecord('dreaming-recall-boost', 'b4', boostRow('b4', { projectedContextTrigger: 'late-sync-amendment' })))
        .rejects.toThrow(/projectedContextTrigger/);
      // cross-repository emits zero workspace boost rows.
      await expect(store.putDreamingRecord('dreaming-recall-boost', 'b5', boostRow('b5', { source_trigger_kind: 'cross-repository' })))
        .rejects.toThrow(/source_trigger_kind/);
      // A shadow draft keeps its own family and requires its digest.
      await expect(store.putDreamingRecord('dreaming-shadow-draft', 'd1', { schema_version: 1, draft_id: 'd1' }))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps a terminal refusal extinction in the proposal write transaction', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      const digest = dreamingExtinctionMarkerDigest(extinctionInput);
      // Independent canonical vector and wire format: never a function
      // compared against itself.
      expect(digest).toBe(EXTINCTION_VECTOR);
      expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(await store.recordRefusalExtinction(extinctionInput)).toBe(digest);
      expect((await store.findRefusalExtinction(digest))?.extinctionMarkerDigest).toBe(digest);
      await expect(store.stageProposal({ proposalId: 'p2', ...extinctionInput }))
        .rejects.toMatchObject({ code: 'REFUSED_PROPOSAL_EXTINCT', status: 409 });
      // The generic writer never bypasses the terminal guard (B2).
      await expect(store.putDreamingRecord('dreaming-proposal', 'p4', { proposalId: 'p4', ...extinctionInput }))
        .rejects.toThrow(/dedicated seam/);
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
      // The degraded flag is persisted, not merely returned: a reopen must
      // still read the clamped model cursor and the degraded watermark.
      const persisted = await store.readWatermark(scope, 'mid-day');
      expect([persisted?.deterministicThroughCursor, persisted?.modelSynthesisThroughCursor]).toEqual(['50', '0']);
      expect(persisted?.degradedDeterministicOnly).toBe(true);
      await expect(store.advanceWatermark(scope, 'mid-day', { deterministicThroughCursor: '51', modelSynthesisThroughCursor: '60' }))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      await store.putDreamingRecord('dreaming-recall-boost', 'boost-1', boostRow('boost-1'));
      expect((await store.listRecallBoosts(['boost-1', 'missing'])).map((entry) => entry['boost_row_id'])).toEqual(['boost-1']);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns the stored receipt instead of calling the model twice', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      const first = await store.runPass(passTuple, admission, adapter());
      const second = await store.runPass(passTuple, admission, adapter());
      expect(calls).toBe(1);
      expect(second.passIdempotencyKey).toBe(first.passIdempotencyKey);
      expect(second.kind === 'receipt' && second.synthesised).toBe(false);
      // Independent canonical idempotency-key vector.
      expect(first.passIdempotencyKey).toBe(PASS_KEY_VECTOR);
      expect(dreamingPassIdempotencyKey(passTuple)).toBe(PASS_KEY_VECTOR);
      // Overlapping wakeups for the same tuple also synthesise once.
      const raced = { ...passTuple, canonicalWindowId: 'window-race' };
      const [raceA, raceB] = await Promise.all([
        store.runPass(raced, admission, adapter()), store.runPass(raced, admission, adapter())]);
      expect(calls).toBe(2);
      expect(raceB.passIdempotencyKey).toBe(raceA.passIdempotencyKey);
      expect([raceA, raceB].flatMap((result) => result.kind === 'receipt' ? [result.synthesised] : []).sort())
        .toEqual([false, true]);
      // A grant without write and maintain operations is refused at bind.
      expect(() => createDreamingLocalStore({ kernel, grant: { ...grant(), operations: ['read'] } }))
        .toThrow(/write operation/);
      // #9: a revision is a decimal counter, not any non-empty string, and the
      // lifetime kind is the canonical allowlist with its own payload.
      expect(() => createDreamingLocalStore({ kernel, grant: grant({ authorityRevision: 'latest' }) }))
        .toThrow(/decimal authorityRevision/);
      expect(() => createDreamingLocalStore({ kernel, grant: grant({ policyRevision: '1x' }) }))
        .toThrow(/decimal policyRevision/);
      expect(() => createDreamingLocalStore({ kernel,
        grant: grant({ lifetime: { kind: 'forever' } as unknown as ScopeGrant<unknown>['lifetime'] }) }))
        .toThrow(/invocation or lease lifetime/);
      expect(() => createDreamingLocalStore({ kernel,
        grant: grant({ lifetime: { kind: 'lease' } as unknown as ScopeGrant<unknown>['lifetime'] }) }))
        .toThrow(/invocation or lease lifetime/);
      expect(() => createDreamingLocalStore({ kernel,
        grant: grant({ token: 'token-lease', lifetime: { kind: 'lease', expiresAt: '2027-01-01T00:00:00.000Z' } }) }))
        .not.toThrow();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('reserves synthesis durably before the model call across two bindings', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      const writer = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const peer = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-peer' }), llm: llmDouble(true) });
      let calls = 0;
      let reserved!: () => void;
      const reservationCommitted = new Promise<void>((resolve) => { reserved = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      const adapter = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; reserved(); await gate; return { batchDigest: DIGEST }; } });
      running = writer.runPass(passTuple, admission, adapter());
      // The writer is parked inside synthesis; its reservation is committed.
      await reservationCommitted;
      // The peer binding sees the committed reservation, not an absent receipt.
      const peerOutcome = await peer.runPass(passTuple, admission, adapter())
        .then(() => 'resolved', (error: unknown) => error);
      expect(peerOutcome).toMatchObject({ name: 'DreamingPassRefusal', code: 'PASS_IN_FLIGHT', status: 409 });
      expect(calls).toBe(1);
      openGate();
      const settled = await running;
      expect(settled.kind === 'receipt' && settled.synthesised).toBe(true);
      const replay = await peer.runPass(passTuple, admission, adapter());
      expect(replay.kind === 'receipt' && replay.synthesised).toBe(false);
      expect(calls).toBe(1);
      // Durability: a later binding reads the same receipt through its index.
      const reader = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-reader' }), llm: llmDouble(true) });
      expect((await reader.findPassReceipt(dreamingPassIdempotencyKey(passTuple)))?.batchDigest).toBe(DIGEST);
    } finally {
      openGate?.();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses uncertain re-execution after an interrupted pass', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const leaseMs = 1_000;
      const leased = { ...admission, reservationLeaseMs: leaseMs };
      const failing = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; throw new Error('llm-mesh route timeout'); } });
      await expect(store.runPass(passTuple, leased, failing())).rejects.toThrow('llm-mesh route timeout');
      expect(calls).toBe(1);
      const healthy = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      // Inside the lease the reservation is still owned.
      await expect(store.runPass(passTuple, leased, healthy()))
        .rejects.toMatchObject({ code: 'PASS_IN_FLIGHT' });
      // The lease expired with no receipt: the external effect is unknown.
      const expired = { ...leased, nowMs: admission.nowMs + leaseMs + 1 };
      await expect(store.runPass(passTuple, expired, healthy()))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      expect(calls).toBe(1);
      // Only an adapter that declares idempotency may re-execute.
      const idempotent = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: true,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      const recovered = await store.runPass(passTuple, expired, idempotent());
      expect(recovered.kind === 'receipt' && recovered.synthesised).toBe(true);
      expect(calls).toBe(2);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a pass tuple or admission that is not bound to the grant', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      // B4: the whole tuple is checked against the binding and the registry.
      await expect(store.runPass({ ...passTuple, tenantId: 'tenant-other' }, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      await expect(store.runPass({ ...passTuple, workspaceId: 'workspace-other' }, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      await expect(store.runPass({ ...passTuple, moduleId: 'other-module' }, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      await expect(store.runPass({ ...passTuple, triggerKind: 'bogus' }, admission, adapter()))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      await expect(store.runPass({ ...passTuple, fromJournalCursor: '9' }, admission, adapter()))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      await expect(store.runPass({ ...passTuple, policyDigest: 'nope' }, admission, adapter()))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      // M3: D10 locality and the scheduler-owned quiescence clock.
      await expect(store.runPass(passTuple, { ...admission, nowMs: 899_999 }, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      await expect(store.runPass(passTuple, { plane: 'remote' } as unknown as typeof admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      // Rejected passes have zero synthesis calls and zero persisted effects.
      expect(calls).toBe(0);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs a deterministic-only pass with zero model calls when the model is unavailable', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      // A model-aware binding advanced both cursors first: the degraded pass
      // must preserve the model cursor it can no longer advance.
      const aware = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      await aware.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '6', modelSynthesisThroughCursor: '6' });
      const degraded = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-degraded' }), llm: llmDouble(false) });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      const result = await degraded.runPass(passTuple, admission, adapter());
      expect(result.kind).toBe('deterministic_only');
      expect(result.kind === 'deterministic_only' && result.degradedDeterministicOnly).toBe(true);
      expect(calls).toBe(0);
      // The degraded outcome is persisted, and the model cursor is preserved.
      const row = await degraded.readWatermark(scope, 'nightly');
      expect([row?.deterministicThroughCursor, row?.modelSynthesisThroughCursor]).toEqual(['7', '6']);
      expect(row?.degradedDeterministicOnly).toBe(true);
      // No receipt exists: a later model pass may still synthesise this tuple.
      expect(await degraded.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('reports a broken receipt reference as a storage-integrity failure', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const key = dreamingPassIdempotencyKey(passTuple);
      // An index entry pointing at a receipt that does not exist: the old
      // runner returned a freshly built receipt with synthesised: true.
      const runtime = kernel.bindNew(grant()) as unknown as { transact<T>(options: Record<string, unknown>,
        operation: (tx: { apply(unit: AtomicUnit): Promise<void> }) => Promise<T>): Promise<{ value: T }> };
      await runtime.transact({}, async (tx) => {
        await tx.apply({ guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [],
          purgeIntents: [], indexWrites: [{ key, digest: DIGEST,
            resultIds: [JSON.stringify(['dreaming-pass-receipt-v1', key])], resultHash: DIGEST }] });
      });
      await expect(store.findPassReceipt(key)).rejects.toMatchObject({ name: 'StorageUnavailableError' });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => ({ idempotentOnRecovery: false,
        synthesise: async () => { calls += 1; return { batchDigest: DIGEST }; } });
      await expect(store.runPass(passTuple, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageUnavailableError' });
      expect(calls).toBe(0);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('answers a multi-record list from one snapshot read', async () => {
    const calls: { keys: readonly string[]; limits: Record<string, unknown> }[] = [];
    const row = (key: string): Record<string, unknown> => ({ bytes: { format: 'utf8',
      data: JSON.stringify({ boost_row_id: key }) }, contentHash: DIGEST, key });
    const snapshotRuntime = {
      // #11: a list must not open a write transaction and must not read key
      // by key, where an insertion could land between two rows.
      transact: async () => { throw new Error('list opened a write transaction'); },
      readAggregate: async () => null, indexGet: async () => null,
      readRecord: async () => { throw new Error('list read key by key'); },
      readRecords: async (keys: readonly string[], limits: Record<string, unknown>) => {
        calls.push({ keys, limits });
        return keys.map(row);
      },
    };
    const perKeyRuntime = { ...snapshotRuntime, readRecords: undefined,
      readRecord: async (key: string) => row(key) };
    const storeOn = (runtime: unknown): ReturnType<typeof createDreamingLocalStore> => createDreamingLocalStore({
      kernel: { bindNew: () => runtime } as unknown as SqliteKernel, grant: grant() });
    const snapshot = await storeOn(snapshotRuntime).listRecallBoosts(['b1', 'b2']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keys).toEqual([JSON.stringify(['dreaming-recall-boost-v1', 'b1']),
      JSON.stringify(['dreaming-recall-boost-v1', 'b2'])]);
    expect(calls[0]!.limits).toMatchObject({ maxRecords: expect.any(Number), maxEncodedBytes: expect.any(Number) });
    expect(snapshot.map((entry) => entry['boost_row_id'])).toEqual([
      JSON.stringify(['dreaming-recall-boost-v1', 'b1']), JSON.stringify(['dreaming-recall-boost-v1', 'b2'])]);
    // A runtime without the snapshot read still answers, in declared order.
    expect((await storeOn(perKeyRuntime).listRecallBoosts(['b1'])).map((entry) => entry['boost_row_id']))
      .toEqual([JSON.stringify(['dreaming-recall-boost-v1', 'b1'])]);
    expect(await storeOn(perKeyRuntime).listRecallBoosts([])).toEqual([]);
    // A non-callable snapshot reader is refused at bind, never ignored.
    expect(() => storeOn({ ...perKeyRuntime, readRecords: 'nope' })).toThrow(/snapshot reader/);
  });

  it('derives the frozen outbox segment key', () => {
    expect(JSON.parse(dreamingOutboxSegmentKey('7', DIGEST))).toEqual(['memory-outbox-v1', '7', DIGEST]);
    expect(() => dreamingOutboxSegmentKey('7', 'nope')).toThrow();
  });

  it('refuses an outbox port that cannot publish a durable batch', () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const port = { profile: 'scope-outbox-v1' as const, segmentKey: dreamingOutboxSegmentKey,
        segmentRecord: dreamingOutboxSegmentRecord };
      // M2: the profile is a capability, not a label: an undeclared or
      // disagreeing port never binds, so no batch is published unreachable.
      expect(() => createDreamingLocalStore({ kernel, grant: grant(),
        outbox: { ...port, profile: 'scope-outbox-v2' } as unknown as typeof port }))
        .toThrow(/scope-outbox-v1 profile/);
      expect(() => createDreamingLocalStore({ kernel, grant: grant(), outbox: { ...port,
        segmentRecord: () => ({ key: 'other', bytes: { format: 'utf8' as const, data: '{}' }, contentHash: DIGEST }) } }))
        .toThrow(/disagrees with its segment key/);
      expect(() => createDreamingLocalStore({ kernel, grant: grant(), outbox: { ...port,
        segmentRecord: () => dreamingOutboxSegmentRecord('7', DIGEST) } }))
        .toThrow();
      expect(() => createDreamingLocalStore({ kernel, grant: grant({ token: 'token-port-ok' }), outbox: port }))
        .not.toThrow();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('rolls the watermark back when its outbox batch cannot be published', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      // Occupy the segment key the next watermark write will address with a
      // foreign representation: the batch and the watermark it publishes
      // share one atomic unit, so the refused segment takes the watermark
      // with it. A separate unit would leave the cursor advanced.
      const pending = { deterministic_through_cursor: '41', model_synthesis_through_cursor: '0',
        degraded_deterministic_only: false };
      const batchDigest = `sha256:${createHash('sha256').update(canonicalizeMemoryJcs(pending), 'utf8').digest('hex')}`;
      const segmentKey = dreamingOutboxSegmentKey('41', batchDigest);
      const foreign = canonicalizeMemoryJcs({ segment_key: segmentKey, through_cursor: '41', batch_digest: DIGEST });
      const runtime = kernel.bindNew(grant({ token: 'token-foreign' })) as unknown as { transact<T>(
        options: Record<string, unknown>, operation: (tx: { apply(unit: AtomicUnit): Promise<void> }) => Promise<T>): Promise<{ value: T }> };
      await runtime.transact({}, async (tx) => {
        await tx.apply({ guards: [], records: [{ key: segmentKey, bytes: { format: 'utf8', data: foreign },
          contentHash: createHash('sha256').update(foreign, 'utf8').digest('hex') }], appends: [], updates: [],
        relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });
      });
      await expect(store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '41' }))
        .rejects.toMatchObject({ name: 'StorageIdempotencyConflictError' });
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('publishes an addressable outbox batch with the receipt that cites it', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    let kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      const result = await store.runPass(passTuple, admission, { idempotentOnRecovery: false,
        synthesise: async () => ({ batchDigest: DIGEST }) });
      if (result.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(result.synthesised).toBe(true);
      kernel.close();
      kernel = openKernel(dir);
      // Actual outbox retrieval after reopen: the batch is addressable by the
      // key the receipt cites and carries the tuple the receipt names.
      const reader = kernel.bindNew(grant({ token: 'token-outbox-reader' })) as unknown as { readRecord(key: string): Promise<{
        bytes: { format: string; data: string }; contentHash: string } | null> };
      const segment = await reader.readRecord(result.outboxSegmentKey);
      expect(segment).not.toBeNull();
      const decoded = JSON.parse(segment!.bytes.data) as Record<string, unknown>;
      expect(decoded['segment_key']).toBe(result.outboxSegmentKey);
      expect(decoded['through_cursor']).toBe(result.throughJournalCursor);
      expect(decoded['batch_digest']).toBe(result.batchDigest);
      expect(`sha256:${segment!.contentHash}`).toBe(sha256(segment!.bytes.data));
      const reopened = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-reopened' }), llm: llmDouble(true) });
      expect(await reopened.findPassReceipt(dreamingPassIdempotencyKey(passTuple)))
        .toMatchObject({ outboxSegmentKey: result.outboxSegmentKey, batchDigest: result.batchDigest });
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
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
