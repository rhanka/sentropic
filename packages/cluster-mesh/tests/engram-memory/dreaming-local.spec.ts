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
import type { ScopeGrant } from '../../src/storage/authority.js';
import type { KernelTransaction } from '../../src/storage/scope-runtime.js';
import { StorageCasConflictError, StorageDeniedError, StorageInvalidCommandError,
  StorageUnavailableError } from '../../src/storage/errors.js';
import {
  MEMORY_AGGREGATE_KINDS, MEMORY_DREAMING_AGGREGATE_KINDS, MEMORY_DREAMING_KEY_FAMILIES,
  MEMORY_DREAMING_KEY_FORMATS, MEMORY_DREAMING_QUERY_NAMES, MEMORY_DREAMING_RECORD_KINDS,
  MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_QUERY_NAMES, MEMORY_RECORD_KINDS,
  MEMORY_CONTRACT_DIGEST, MEMORY_DREAMING_CONTRACT_DIGEST, checkMemoryDreamingKeyFamilies, memoryContractManifest, memoryDescriptorDigest, memoryDreamingContractManifest,
} from '../../src/engram-memory/manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from '../../src/engram-memory/projection.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import { assertDreamingRecordValue } from '../../src/engram-memory/dreaming-records.js';
import { MEMORY_STORAGE_LIMITS } from '../../src/engram-memory/limits.js';
import { createMemorySqliteQueries } from '../../src/engram-memory/sqlite-queries.js';
import { validateDreamingQueryInput } from '../../src/engram-memory/dreaming-queries.js';
import {
  createDreamingLocalStore, dreamingExtinctionMarkerDigest, dreamingOutboxSegmentKey, dreamingOutboxSegmentRecord,
  dreamingPassIdempotencyKey, DREAMING_LOCAL_QUIESCENCE_MS, isDreamingLocalQuiescent, type DreamingAdmissionAuthorityV1,
  type DreamingBoundRuntime,
  type DreamingDeterministicPortV1,
  type DreamingExecutionInputV1, type DreamingLlmPortV1, type DreamingOutboxBatchV1,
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
const adapterDouble = (synthesise: DreamingSynthesisAdapterV1['synthesise'],
  overrides: Partial<DreamingSynthesisAdapterV1> = {}): DreamingSynthesisAdapterV1 =>
  ({ idempotentOnRecovery: false, idempotencyDomain: 'llm-mesh:synthesis-v1', synthesise, ...overrides });
const deterministicDouble = (report: (input: DreamingExecutionInputV1) => string): DreamingDeterministicPortV1 =>
  ({ process: async (input) => ({ throughCursor: report(input) }) });
// The admission authority bound at store creation (M3): the host/scheduler
// seam that attests a frozen admission projection before any execution.
const authorityDouble = (attested = true): DreamingAdmissionAuthorityV1 => ({ attest: async () => attested });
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
// Keys are already in JCS order. Hash the bytes independently of the store.
const SYNTH_BATCH_BYTES = '{"entries":["window-1"],"schema":"dreaming-synthesis-batch-v1"}';
const SYNTH_DIGEST = sha256(SYNTH_BATCH_BYTES);
const SYNTH_BATCH = { batchDigest: SYNTH_DIGEST, canonicalBatchBytes: SYNTH_BATCH_BYTES };
const OTHER_BATCH_BYTES = '{"entries":["other-output"],"schema":"dreaming-synthesis-batch-v1"}';
const OTHER_BATCH = { batchDigest: sha256(OTHER_BATCH_BYTES), canonicalBatchBytes: OTHER_BATCH_BYTES };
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
const observeAppliedUnits = (kernel: SqliteKernel, observe: (unit: AtomicUnit) => void): SqliteKernel => ({
  ...kernel,
  bindNew: (scopeGrant) => {
    const bound = kernel.bindNew(scopeGrant) as DreamingBoundRuntime;
    return {
      readRecord: bound.readRecord.bind(bound), readAggregate: bound.readAggregate.bind(bound),
      indexGet: bound.indexGet.bind(bound),
      transact: <T>(options: Readonly<Record<string, unknown>>, operation: (tx: KernelTransaction) => Promise<T>) =>
        bound.transact(options, (tx) => operation({ ...tx, apply: (unit) => {
          observe(unit);
          return tx.apply(unit);
        } })),
    } satisfies DreamingBoundRuntime;
  },
});

describe('dreaming registration under memory-binding-v2', () => {
  it('registers dreaming kinds and queries outside the frozen v1 registries', () => {
    // Explicit expected contents: the registries are asserted against a
    // literal, never against themselves (a derived check cannot notice a
    // family disappearing from both sides). The v1 registries stay frozen
    // at the co-signed substrate identity, so dreaming families and
    // queries must not leak into them.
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
    expect(MEMORY_DREAMING_AGGREGATE_KINDS).toEqual({
      'dreaming-watermark-v1': 'dreaming-watermark',
      'dreaming-shadow-gate-v1': 'dreaming-shadow-gate-state',
    });
    expect([...MEMORY_DREAMING_QUERY_NAMES]).toEqual([
      'dreaming.readWatermark', 'dreaming.readShadowGateState', 'dreaming.listRecallBoosts',
      'dreaming.listProposals', 'dreaming.findRefusalExtinction',
    ]);
    // Frozen v1 descriptor: exactly its five queries, no dreaming leak.
    expect([...MEMORY_QUERY_NAMES]).toEqual([
      'memory-journal-page', 'memory-record-by-id', 'memory-accepted-snapshot',
      'memory-outbox-page', 'scope-chain-index',
    ]);
    for (const family of Object.keys(MEMORY_DREAMING_RECORD_KINDS)) {
      expect(MEMORY_RECORD_KINDS, family).not.toHaveProperty(family);
    }
    for (const family of Object.keys(MEMORY_DREAMING_AGGREGATE_KINDS)) {
      expect(MEMORY_AGGREGATE_KINDS, family).not.toHaveProperty(family);
    }
    for (const name of MEMORY_DREAMING_QUERY_NAMES) expect(MEMORY_QUERY_NAMES).not.toContain(name);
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
    const unbound = createMemorySqliteQueries();
    await expect(unbound['dreaming.findRefusalExtinction']!({ extinction_marker_digest: 'nope' }, 10))
      .rejects.toBeInstanceOf(StorageInvalidCommandError);
    await expect(unbound['dreaming.listRecallBoosts']!({ ids: new Array(2001).fill('x') }, 10))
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
      // An unbound factory table refuses as unavailable, never as invalid.
      await expect(createMemorySqliteQueries()['dreaming.readWatermark']!({ trigger_kind: 'nightly' }, 10))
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
      // N8: a supplied digest must name the incumbent it resolves to. The
      // expected value is the raw stored content hash, read independently.
      const reader = kernel.bindNew(grant({ token: 'token-incumbent' })) as unknown as {
        readRecord(key: string): Promise<{ bytes: { data: string }; contentHash: string } | null> };
      const incumbent = await reader.readRecord(JSON.stringify(['dreaming-proposal-v1', 's1']));
      expect(incumbent).not.toBeNull();
      expect(`sha256:${incumbent!.contentHash}`).toBe(sha256(incumbent!.bytes.data));
      await store.stageProposal(proposal('s6', { supersedesProposalId: 's1',
        supersedesDigest: `sha256:${incumbent!.contentHash}` }));
      expect((await store.readDreamingRecord('dreaming-proposal', 's6'))?.['supersedesDigest'])
        .toBe(`sha256:${incumbent!.contentHash}`);
      // A disagreeing digest is refused instead of silently overwritten, and a
      // digest with no target never becomes an orphan claim.
      await expect(store.stageProposal(proposal('s7', { supersedesProposalId: 's1', supersedesDigest: DIGEST })))
        .rejects.toThrow(/supersedesDigest/);
      await expect(store.stageProposal(proposal('s8', { supersedesDigest: DIGEST })))
        .rejects.toThrow(/supersedes/);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses record identities that do not derive from their indexed key', () => {
    // B2/N8: asserted on the validator itself, so a value that never reaches a
    // store still cannot pass a weaker shape.
    const passKey = `idem:dream:v1:${'c'.repeat(64)}`;
    const receipt = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      ({ ...passTuple, passIdempotencyKey: passKey, batchDigest: DIGEST,
        outboxSegmentKey: dreamingOutboxSegmentKey('7', DIGEST), receiptDigest: DIGEST, ...overrides });
    expect(() => assertDreamingRecordValue('dreaming-pass-receipt', passKey, receipt())).not.toThrow();
    // A canonical u64 cursor, not any decimal string: 2^64 does not fit.
    expect(() => assertDreamingRecordValue('dreaming-pass-receipt', passKey,
      receipt({ fromJournalCursor: '18446744073709551616' }))).toThrow(/fromJournalCursor/);
    expect(() => assertDreamingRecordValue('dreaming-pass-receipt', passKey,
      receipt({ throughJournalCursor: '07' }))).toThrow(/throughJournalCursor/);
    // A real calendar instant, not only a shape that matches the regex.
    const boost = (createdAt: string): Record<string, unknown> => boostRow('b1', { created_at: createdAt });
    expect(() => assertDreamingRecordValue('dreaming-recall-boost', 'b1', boost('2026-01-01T00:00:00.000Z')))
      .not.toThrow();
    // R4-m1: four-digit years below 100 are real years, not 19xx: Date.UTC
    // would map 0099 to 1999, so the round trip must set the full year.
    expect(() => assertDreamingRecordValue('dreaming-recall-boost', 'b1', boost('0099-01-01T00:00:00.000Z')))
      .not.toThrow();
    expect(() => assertDreamingRecordValue('dreaming-recall-boost', 'b1', boost('0000-02-29T00:00:00.000Z')))
      .not.toThrow();
    for (const impossible of ['2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00.000Z', '2026-01-01T25:00:00.000Z',
      '0099-02-29T00:00:00.000Z']) {
      expect(() => assertDreamingRecordValue('dreaming-recall-boost', 'b1', boost(impossible)))
        .toThrow(/created_at/);
    }
    // The row id a boost projects is the id it is indexed under.
    expect(() => assertDreamingRecordValue('dreaming-recall-boost', 'b2', boostRow('b1'))).toThrow(/boost_row_id/);
    const draft = (draftId: string): Record<string, unknown> => ({ schema_version: 1, draft_id: draftId,
      pass_idempotency_key: passKey, trigger: 'nightly', target_domain: 'memory',
      verification_status: 'pending', statement: 'statement', citations: [DIGEST], draft_digest: DIGEST });
    expect(() => assertDreamingRecordValue('dreaming-shadow-draft', 'd1', draft('d1'))).not.toThrow();
    expect(() => assertDreamingRecordValue('dreaming-shadow-draft', 'd2', draft('d1'))).toThrow(/draft_id/);
    // The citation tuple is sorted and distinct, so its digest is canonical.
    const proposal = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      ({ proposalId: 'p1', ...extinctionInput, ...overrides });
    const other = `sha256:${'0'.repeat(64)}`;
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1', proposal())).not.toThrow();
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ sortedCitationDigests: [DIGEST, DIGEST] }))).toThrow(/sortedCitationDigests/);
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ sortedCitationDigests: [DIGEST, other] }))).toThrow(/sortedCitationDigests/);
    // A resolved digest always names a target, and it is a digest.
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ supersedesDigest: DIGEST }))).toThrow(/supersedes/);
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ supersedesProposalId: 'p0', supersedesDigest: 'nope' }))).toThrow(/supersedesDigest/);
    // Pre-resolution, the store itself stamps the digest: a bare target is
    // admitted, and a well-formed pair passes.
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ supersedesProposalId: 'p0' }))).not.toThrow();
    expect(() => assertDreamingRecordValue('dreaming-proposal', 'p1',
      proposal({ supersedesProposalId: 'p0', supersedesDigest: DIGEST }))).not.toThrow();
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
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      const first = await store.runPass(passTuple, admission, adapter());
      const second = await store.runPass(passTuple, admission, adapter());
      expect(calls).toBe(1);
      expect(second.passIdempotencyKey).toBe(first.passIdempotencyKey);
      // M4: the outcome kind is asserted, not short-circuited away by it.
      expect(second.kind).toBe('receipt');
      if (second.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(second.synthesised).toBe(false);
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
      const writer = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const peer = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-peer' }), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let calls = 0;
      let reserved!: () => void;
      const reservationCommitted = new Promise<void>((resolve) => { reserved = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; reserved(); await gate; return SYNTH_BATCH; });
      running = writer.runPass(passTuple, admission, adapter());
      // The writer is parked inside synthesis; its reservation is committed.
      await reservationCommitted;
      // The peer binding sees the committed reservation, not an absent receipt.
      const peerOutcome = await peer.runPass(passTuple, admission, adapter())
        .then(() => 'resolved', (error: unknown) => error);
      expect(peerOutcome).toMatchObject({ name: 'DreamingPassRefusal', code: 'PASS_IN_FLIGHT', status: 409 });
      expect(calls).toBe(1);
      openGate?.();
      const settled = await running;
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      const replay = await peer.runPass(passTuple, admission, adapter());
      expect(replay.kind).toBe('receipt');
      if (replay.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(replay.synthesised).toBe(false);
      expect(calls).toBe(1);
      // Durability: a later binding reads the same receipt through its index.
      const reader = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-reader' }), llm: llmDouble(true) });
      expect((await reader.findPassReceipt(dreamingPassIdempotencyKey(passTuple)))?.batchDigest).toBe(SYNTH_DIGEST);
    } finally {
      openGate?.();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('freezes the pass tuple it reserves, synthesises and settles', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let parked!: () => void;
      const parkedInSynthesis = new Promise<void>((resolve) => { parked = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      // The caller keeps its own objects, and keeps mutating them: the store
      // must have projected a frozen copy before reserving, synthesising and
      // persisting, or the persisted identity drifts from the indexed key (N2).
      const tuple = { ...passTuple };
      const admitted = { ...admission };
      const adapter: DreamingSynthesisAdapterV1 = adapterDouble(async (input) => { parked(); await gate;
        expect(input.tuple.canonicalWindowId).toBe('window-1');
        expect(input.passIdempotencyKey).toBe(PASS_KEY_VECTOR);
        return SYNTH_BATCH; });
      running = store.runPass(tuple, admitted, adapter);
      await parkedInSynthesis;
      tuple.canonicalWindowId = 'window-mutated';
      tuple.throughJournalCursor = '9';
      admitted.nowMs = 0;
      openGate?.();
      const settled = await running;
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      expect(settled.canonicalWindowId).toBe('window-1');
      expect(settled.throughJournalCursor).toBe('7');
      expect(settled.passIdempotencyKey).toBe(PASS_KEY_VECTOR);
      // The persisted receipt is the same frozen tuple, so it still derives the
      // identity the command index addresses it by.
      const persisted = await store.findPassReceipt(PASS_KEY_VECTOR);
      expect(persisted).toMatchObject({ canonicalWindowId: 'window-1', throughJournalCursor: '7' });
      expect(dreamingPassIdempotencyKey(persisted!)).toBe(PASS_KEY_VECTOR);
    } finally {
      openGate?.();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes a queued pass from the projection frozen at entry, not the mutated caller object', async () => {
    // R4-B1: the projection must happen synchronously at runPass entry and the
    // exact frozen objects must travel through the queue. Mutating the tuple
    // or the admission while the pass waits behind another synthesis must not
    // change the identity, window or admission the queued pass executes with.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let parked!: () => void;
      const parkedInSynthesis = new Promise<void>((resolve) => { parked = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(async () => {
        calls += 1; parked(); await gate; return SYNTH_BATCH;
      });
      running = store.runPass({ ...passTuple }, admission, adapter());
      await parkedInSynthesis;
      const queuedTuple = { ...passTuple };
      const queuedAdmission = { ...admission };
      const queued = store.runPass(queuedTuple, queuedAdmission, adapter());
      queuedTuple.canonicalWindowId = 'window-mutated';
      queuedTuple.throughJournalCursor = '9';
      queuedAdmission.nowMs = 0;
      openGate?.();
      const first = await running;
      expect(first.kind).toBe('receipt');
      const second = await queued;
      expect(second.kind).toBe('receipt');
      if (second.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(second.synthesised).toBe(false);
      expect(second.canonicalWindowId).toBe('window-1');
      expect(second.throughJournalCursor).toBe('7');
      expect(second.passIdempotencyKey).toBe(PASS_KEY_VECTOR);
      expect(calls).toBe(1);
    } finally {
      openGate?.();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invokes the adapter bound at entry, not a replacement installed during reservation', async () => {
    // R4-B2: the persisted domain/capability must describe the implementation
    // actually invoked. Replacing the synthesise function, the domain and the
    // capability on the caller's adapter object while the deterministic stage
    // is parked after reservation must not redirect the external effect.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      let parked!: () => void;
      const parkedInStage = new Promise<void>((resolve) => { parked = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: { process: async () => { parked(); await gate; return { throughCursor: '7' }; } },
        admissionAuthority: authorityDouble() });
      let honestCalls = 0;
      let replacementCalls = 0;
      const routing: [string, boolean, boolean][] = [];
      const mutable = {
        idempotencyDomain: 'llm-mesh:synthesis-v1', idempotentOnRecovery: true,
        synthesise: (async function (this: Pick<DreamingSynthesisAdapterV1, 'idempotencyDomain' | 'idempotentOnRecovery'>) {
          honestCalls += 1;
          routing.push([this.idempotencyDomain, this.idempotentOnRecovery, Object.isFrozen(this)]);
          return this.idempotencyDomain === 'llm-mesh:synthesis-v1' ? SYNTH_BATCH : OTHER_BATCH;
        }) satisfies DreamingSynthesisAdapterV1['synthesise'],
      };
      running = store.runPass(passTuple, admission, mutable);
      await parkedInStage;
      mutable.idempotencyDomain = 'llm-mesh:synthesis-v2';
      mutable.idempotentOnRecovery = false;
      mutable.synthesise = async () => { replacementCalls += 1; return OTHER_BATCH; };
      openGate?.();
      const settled = await running;
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      expect(honestCalls).toBe(1);
      expect(replacementCalls).toBe(0);
      expect(settled.batchDigest).toBe(SYNTH_DIGEST);
      expect(routing).toEqual([['llm-mesh:synthesis-v1', true, true]]);
    } finally {
      openGate?.();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads each synthesis declaration once before validating and invoking it', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let domainReads = 0;
      let recoveryReads = 0;
      let functionReads = 0;
      const result = await store.runPass(passTuple, admission, {
        get idempotencyDomain() { return ++domainReads === 1 ? 'llm-mesh:synthesis-v1' : 'invalid domain'; },
        get idempotentOnRecovery() { return ++recoveryReads === 1; },
        get synthesise() { functionReads += 1; return async () => SYNTH_BATCH; },
      });
      expect(result).toMatchObject({ kind: 'receipt', synthesised: true, batchDigest: SYNTH_DIGEST });
      expect([domainReads, recoveryReads, functionReads]).toEqual([1, 1, 1]);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('owns the pass before deterministic work and replays it without repeating effects', async () => {
    // R4-M3: durable ownership (reservation) is established before the
    // deterministic stage runs, so a concurrent binding is refused before
    // any deterministic or model effect of its own, and a later replay of
    // the settled receipt performs no deterministic work at all.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let parked: Promise<DreamingPassResultV1> | undefined;
    try {
      let parkedInStage!: () => void;
      const staging = new Promise<void>((resolve) => { parkedInStage = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let ownerStages = 0;
      let peerStages = 0;
      // The parked writer owns the reservation and sits inside its
      // deterministic stage; the peer must observe that ownership, not run
      // its own stage (N3/R4-M3).
      const parkedStore = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: { process: async () => { ownerStages += 1; parkedInStage(); await gate;
          return { throughCursor: '7' }; } }, admissionAuthority: authorityDouble() });
      const peerStore = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-peer' }),
        llm: llmDouble(true), deterministic: { process: async () => { peerStages += 1;
          return { throughCursor: '7' }; } }, admissionAuthority: authorityDouble() });
      let calls = 0;
      parked = parkedStore.runPass(passTuple, admission, adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; }));
      await staging;
      const peerOutcome = await peerStore.runPass(passTuple, admission, adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; }))
        .then(() => 'resolved', (error: unknown) => error);
      expect(peerOutcome).toMatchObject({ name: 'DreamingPassRefusal', code: 'PASS_IN_FLIGHT' });
      expect(peerStages).toBe(0);
      expect(calls).toBe(0);
      openGate?.();
      const settled = await parked;
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      expect(ownerStages).toBe(1);
      expect(calls).toBe(1);
      // Replay through the peer binding: settled receipt returned unchanged,
      // with zero additional deterministic or model effects.
      const replayed = await peerStore.runPass(passTuple, admission, adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; }));
      expect(replayed.kind).toBe('receipt');
      if (replayed.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(replayed.synthesised).toBe(false);
      expect(replayed.passIdempotencyKey).toBe(settled.passIdempotencyKey);
      expect(replayed.receiptDigest).toBe(settled.receiptDigest);
      expect(peerStages).toBe(0);
      expect(calls).toBe(1);
    } finally {
      openGate?.();
      await parked?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('replays a receipt found during reservation without applying a unit', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let releaseAttestation!: () => void;
    const gate = new Promise<void>((resolve) => { releaseAttestation = resolve; });
    let reachedAttestation!: () => void;
    const attesting = new Promise<void>((resolve) => { reachedAttestation = resolve; });
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      let stages = 0;
      let calls = 0;
      const units: AtomicUnit[] = [];
      const waiter = createDreamingLocalStore({ kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)),
        grant: grant(), llm: llmDouble(true), deterministic: deterministicDouble(() => { stages++; return '7'; }),
        admissionAuthority: { attest: async () => { reachedAttestation(); await gate; return true; } } });
      const peer = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-reservation-peer' }),
        llm: llmDouble(true), deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      running = waiter.runPass(passTuple, admission, adapterDouble(async () => { calls++; return SYNTH_BATCH; }));
      await attesting;
      const settled = await peer.runPass(passTuple, admission, adapterDouble(async () => SYNTH_BATCH));
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      releaseAttestation();
      const replayed = await running;
      if (replayed.kind !== 'receipt') throw new Error('expected a replayed receipt');
      expect(replayed.synthesised).toBe(false);
      expect(replayed.passIdempotencyKey).toBe(settled.passIdempotencyKey);
      expect(replayed.receiptDigest).toBe(settled.receiptDigest);
      expect([stages, calls]).toEqual([0, 0]);
      expect(units).toHaveLength(0);
    } finally {
      releaseAttestation();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('invokes the deterministic port bound at store creation, not a later replacement', async () => {
    // R4-M3: the port has a declared idempotency contract (see the port
    // interface) and is snapshotted at bind like every other seam, so
    // replacing process on the caller's object afterwards cannot redirect
    // the stage that runs under the reservation.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      let honestStages = 0;
      let replacementStages = 0;
      const port: DreamingDeterministicPortV1 = { process: async () => { honestStages += 1;
        return { throughCursor: '7' }; } };
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true), deterministic: port,
        admissionAuthority: authorityDouble() });
      (port as unknown as { process: DreamingDeterministicPortV1['process'] }).process =
        async () => { replacementStages += 1; return { throughCursor: '5' }; };
      const settled = await store.runPass(passTuple, admission, adapterDouble(
        async () => SYNTH_BATCH));
      expect(settled.kind).toBe('receipt');
      expect(honestStages).toBe(1);
      expect(replacementStages).toBe(0);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns the raced receipt when a replacement settles while the original synthesis is pending', async () => {
    // R4-m2/N3: the original owner stays parked inside synthesis past its
    // lease; a same-domain idempotent replacement takes over, settles, and
    // the original's settle then observes the settled receipt (the raced
    // branch) instead of applying anything or losing silently.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let openGate: (() => void) | undefined;
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      const leaseMs = 1_000;
      const leased = { ...admission, reservationLeaseMs: leaseMs };
      const units: AtomicUnit[] = [];
      const original = createDreamingLocalStore({ kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)),
        grant: grant(), llm: llmDouble(true), deterministic: deterministicDouble(() => '7'),
        admissionAuthority: authorityDouble() });
      const replacement = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-peer' }),
        llm: llmDouble(true), deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let parked!: () => void;
      const parkedInSynthesis = new Promise<void>((resolve) => { parked = resolve; });
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let originalCalls = 0;
      let replacementCalls = 0;
      running = original.runPass(passTuple, leased, adapterDouble(async () => {
        originalCalls += 1; parked(); await gate; return SYNTH_BATCH;
      }, { idempotentOnRecovery: true }));
      await parkedInSynthesis;
      const expired = { ...leased, nowMs: admission.nowMs + leaseMs + 1 };
      const settled = await replacement.runPass(passTuple, expired, adapterDouble(async () => {
        replacementCalls += 1; return SYNTH_BATCH;
      }, { idempotentOnRecovery: true }));
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      expect(replacementCalls).toBe(1);
      const unitsBeforeSettlement = units.length;
      openGate?.();
      const raced = await running;
      expect(raced.kind).toBe('receipt');
      if (raced.kind !== 'receipt') throw new Error('expected the raced receipt');
      expect(raced.synthesised).toBe(false);
      expect(raced.receiptDigest).toBe(settled.receiptDigest);
      expect(raced.passIdempotencyKey).toBe(settled.passIdempotencyKey);
      expect(originalCalls).toBe(1);
      expect(units).toHaveLength(unitsBeforeSettlement);
      expect((await replacement.findPassReceipt(PASS_KEY_VECTOR))?.receiptDigest).toBe(settled.receiptDigest);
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
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let calls = 0;
      const leaseMs = 1_000;
      const leased = { ...admission, reservationLeaseMs: leaseMs };
      const failing = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; throw new Error('llm-mesh route timeout'); },
        { idempotentOnRecovery: true });
      await expect(store.runPass(passTuple, leased, failing())).rejects.toThrow('llm-mesh route timeout');
      expect(calls).toBe(1);
      const healthy = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      // Inside the lease the reservation is still owned.
      await expect(store.runPass(passTuple, leased, healthy()))
        .rejects.toMatchObject({ code: 'PASS_IN_FLIGHT' });
      // The lease expired with no receipt: the external effect is unknown.
      const expired = { ...leased, nowMs: admission.nowMs + leaseMs + 1 };
      await expect(store.runPass(passTuple, expired, healthy()))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      // A replacement in another effect domain cannot deduplicate that effect,
      // and neither can one that declares no idempotent recovery at all.
      await expect(store.runPass(passTuple, expired, adapterDouble(healthy().synthesise,
        { idempotentOnRecovery: true, idempotencyDomain: 'llm-mesh:synthesis-v2' })))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      await expect(store.runPass(passTuple, expired, adapterDouble(healthy().synthesise,
        { idempotentOnRecovery: false })))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      expect(calls).toBe(1);
      // The same capability in the interrupted adapter's domain may re-execute,
      // and its receipt then settles the pass for every later writer.
      const recovered = await store.runPass(passTuple, expired, adapterDouble(healthy().synthesise,
        { idempotentOnRecovery: true }));
      expect(recovered.kind).toBe('receipt');
      if (recovered.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(recovered.synthesised).toBe(true);
      expect(calls).toBe(2);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks deterministic writes and synthesis by an owner that lost its lease during the stage', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let resumeStage!: () => void;
    const gate = new Promise<void>((resolve) => { resumeStage = resolve; });
    let reachedStage!: () => void;
    const staging = new Promise<void>((resolve) => { reachedStage = resolve; });
    let running: Promise<DreamingPassResultV1> | undefined;
    try {
      const leased = { ...admission, reservationLeaseMs: 10 };
      const expired = { ...leased, nowMs: leased.nowMs + 10 };
      const units: AtomicUnit[] = [];
      let obsoleteCalls = 0;
      let replacementCalls = 0;
      const obsolete = createDreamingLocalStore({
        kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)), grant: grant(), llm: llmDouble(true),
        deterministic: { process: async () => { reachedStage(); await gate; return { throughCursor: '7' }; } },
        admissionAuthority: authorityDouble(),
      });
      const replacement = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-pre-effect-replacement' }),
        llm: llmDouble(true), deterministic: deterministicDouble(() => '5'), admissionAuthority: authorityDouble() });
      running = obsolete.runPass(passTuple, leased, adapterDouble(async () => { obsoleteCalls++; return SYNTH_BATCH; }));
      await staging;
      const partial = await replacement.runPass(passTuple, expired, adapterDouble(
        async () => { replacementCalls++; return SYNTH_BATCH; }, { idempotencyDomain: 'llm-mesh:synthesis-v2' }));
      expect(partial).toMatchObject({ kind: 'deterministic_only', deterministicComplete: false,
        deterministicThroughCursor: '5', modelSynthesisThroughCursor: '0' });
      const unitsBeforeResume = units.length;
      resumeStage();
      await expect(running).rejects.toMatchObject({ code: 'PASS_OWNERSHIP_LOST' });
      expect([obsoleteCalls, replacementCalls]).toEqual([0, 0]);
      expect(await replacement.readWatermark(scope, 'nightly')).toMatchObject({
        deterministicThroughCursor: '5', modelSynthesisThroughCursor: '0' });
      expect(await replacement.findPassReceipt(PASS_KEY_VECTOR)).toBeNull();
      expect(units).toHaveLength(unitsBeforeResume);
    } finally {
      resumeStage();
      await running?.catch(() => undefined);
      kernel.close(); rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves an unknown effect when a replacement releases after deterministic failure', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const bind = (token: string, deterministic = deterministicDouble(() => '7')) =>
        createDreamingLocalStore({ kernel, grant: grant({ token }), llm: llmDouble(true),
          deterministic, admissionAuthority: authorityDouble() });
      const original = bind('token-effect-original');
      const recovering = bind('token-effect-recovery', deterministicDouble(() => { throw new Error('stage failed'); }));
      const peer = bind('token-effect-peer');
      const leased = { ...admission, reservationLeaseMs: 10 };
      const expired = { ...leased, nowMs: leased.nowMs + 10 };
      let externalEffects = 0;
      let recoveringCalls = 0;
      let peerCalls = 0;
      await expect(original.runPass(passTuple, leased, adapterDouble(async () => {
        externalEffects += 1;
        throw new Error('response lost after effect');
      }, { idempotentOnRecovery: true }))).rejects.toThrow('response lost after effect');
      await expect(recovering.runPass(passTuple, expired, adapterDouble(async () => {
        recoveringCalls += 1;
        return SYNTH_BATCH;
      }, { idempotentOnRecovery: true }))).rejects.toThrow('stage failed');
      await expect(peer.runPass(passTuple, expired, adapterDouble(async () => {
        peerCalls += 1;
        return SYNTH_BATCH;
      }, { idempotencyDomain: 'llm-mesh:synthesis-v2' }))).rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      expect([externalEffects, recoveringCalls, peerCalls]).toEqual([1, 0, 0]);
      expect(await peer.findPassReceipt(PASS_KEY_VECTOR)).toBeNull();
      const settled = await peer.runPass(passTuple, expired, adapterDouble(async () => SYNTH_BATCH,
        { idempotentOnRecovery: true }));
      expect(settled).toMatchObject({ kind: 'receipt', synthesised: true, batchDigest: SYNTH_DIGEST });
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses recovery when the interrupted adapter never declared idempotency', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let calls = 0;
      const leaseMs = 1_000;
      const leased = { ...admission, reservationLeaseMs: leaseMs };
      // The effect producer declared nothing, so no replacement can deduplicate
      // the effect it may already have caused (B1/N1).
      await expect(store.runPass(passTuple, leased, adapterDouble(
        async () => { calls += 1; throw new Error('llm-mesh route timeout'); })))
        .rejects.toThrow('llm-mesh route timeout');
      const expired = { ...leased, nowMs: admission.nowMs + leaseMs + 1 };
      await expect(store.runPass(passTuple, expired, adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; }, { idempotentOnRecovery: true })))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      expect(calls).toBe(1);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('preserves the recovery fence of reservations written before phase tracking', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const runtime = kernel.bindNew(grant({ token: 'seed-legacy-reservations' })) as DreamingBoundRuntime;
      const held = { ...passTuple, canonicalWindowId: 'legacy-held' };
      const released = { ...passTuple, canonicalWindowId: 'legacy-released' };
      const token = sha256('legacy-owner');
      const legacyDomain = sha256('llm-mesh:synthesis-v1');
      await runtime.transact({}, async (tx) => {
        await tx.apply({ guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [],
          purgeIntents: [], indexWrites: [
            { key: dreamingPassIdempotencyKey(held).replace('idem:dream:', 'idem:dream-reserve:'),
              digest: 'dreaming-pass-reservation-v1', resultIds: [],
              resultHash: `held:v1:${token}:${admission.nowMs}:${legacyDomain}:1` },
            { key: dreamingPassIdempotencyKey(released).replace('idem:dream:', 'idem:dream-reserve:'),
              digest: 'dreaming-pass-reservation-v1', resultIds: [], resultHash: `released:v1:${token}` },
          ] });
      });
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const originalDomain = adapterDouble(async () => SYNTH_BATCH, { idempotentOnRecovery: true });
      const otherDomain = adapterDouble(async () => OTHER_BATCH,
        { idempotencyDomain: 'llm-mesh:synthesis-v2', idempotentOnRecovery: true });
      await expect(store.runPass(held, admission, otherDomain)).rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      await expect(store.runPass(released, admission, originalDomain)).rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      await expect(store.runPass(held, admission, originalDomain)).resolves.toMatchObject({ kind: 'receipt', synthesised: true });
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('keeps the interrupted domain across a kernel close and reopen', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    let kernel = openKernel(dir);
    try {
      const leaseMs = 1_000;
      const leased = { ...admission, reservationLeaseMs: leaseMs };
      const first = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      await expect(first.runPass(passTuple, leased, adapterDouble(
        async () => { throw new Error('llm-mesh route timeout'); }, { idempotentOnRecovery: true })))
        .rejects.toThrow('llm-mesh route timeout');
      kernel.close();
      kernel = openKernel(dir);
      const reopened = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const expired = { ...leased, nowMs: admission.nowMs + leaseMs + 1 };
      // The persisted domain still fences a replacement from another domain.
      await expect(reopened.runPass(passTuple, expired, adapterDouble(
        async () => SYNTH_BATCH,
        { idempotentOnRecovery: true, idempotencyDomain: 'llm-mesh:synthesis-v2' })))
        .rejects.toMatchObject({ code: 'PASS_EFFECT_UNKNOWN' });
      const recovered = await reopened.runPass(passTuple, expired, adapterDouble(
        async () => SYNTH_BATCH, { idempotentOnRecovery: true }));
      expect(recovered.kind).toBe('receipt');
      if (recovered.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(recovered.synthesised).toBe(true);
      expect(dreamingPassIdempotencyKey(recovered)).toBe(PASS_KEY_VECTOR);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a pass tuple or admission that is not bound to the grant', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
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
      // Rejected passes have zero synthesis calls and zero persisted effects:
      // no receipt for any rejected tuple, no reservation entry, no watermark.
      expect(calls).toBe(0);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
      const raw = kernel.bindNew(grant({ token: 'token-zero' })) as unknown as {
        indexGet(key: string): Promise<unknown> };
      expect(await raw.indexGet(`idem:dream-reserve:v1:${PASS_KEY_VECTOR.slice('idem:dream:v1:'.length)}`))
        .toBeNull();
      for (const rejected of [{ ...passTuple, tenantId: 'tenant-other' }, { ...passTuple, triggerKind: 'bogus' },
        { ...passTuple, policyDigest: 'nope' }, { ...passTuple, fromJournalCursor: '9' }]) {
        expect(await store.findPassReceipt(dreamingPassIdempotencyKey(rejected))).toBeNull();
        // No reservation entry for ANY rejected tuple either (r4 MINOR).
        const rejectedKey = dreamingPassIdempotencyKey(rejected);
        expect(await raw.indexGet(rejectedKey.replace('idem:dream:v1:', 'idem:dream-reserve:v1:'))).toBeNull();
      }
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('retries a conflicted dreaming transaction at most five times', async () => {
    let attempts = 0;
    const conflicted = {
      // Every attempt conflicts: the store must stop at the budget it names.
      transact: async () => { attempts += 1; throw new StorageCasConflictError('captured root moved'); },
      readAggregate: async () => null, readRecord: async () => null, indexGet: async () => null,
    };
    const store = createDreamingLocalStore({
      kernel: { bindNew: () => conflicted } as unknown as SqliteKernel, grant: grant() });
    await expect(store.writeShadowGateState(scope, { lineage: 'h2a', targetDomain: 'memory',
      cohortKey: 'cohort-1', gateState: 'threshold_met_eligible' }))
      .rejects.toBeInstanceOf(StorageCasConflictError);
    expect(attempts).toBe(5);
  });

  it('refuses an admission clock or lease the reservation cannot persist', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      // M3/N7: the reservation entry persists a 15-digit millisecond expiry, so
      // a fractional clock, a fractional activity stamp and an expiry wider
      // than that field are refused instead of rounded or truncated.
      for (const bad of [
        { plane: 'local' as const, nowMs: 1_000_000.5, lastActivityMs: 0 },
        { plane: 'local' as const, nowMs: 1_000_000, lastActivityMs: 1.5 },
        { plane: 'local' as const, nowMs: 1_000_000, lastActivityMs: 0, reservationLeaseMs: 1.5 },
        { plane: 'local' as const, nowMs: 999_999_999_999_900, lastActivityMs: 0, reservationLeaseMs: 1_000 },
      ]) {
        await expect(store.runPass(passTuple, bad, adapter())).rejects.toBeInstanceOf(StorageInvalidCommandError);
      }
      expect(calls).toBe(0);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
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
      const degraded = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-degraded' }),
        llm: llmDouble(false), deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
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

  it('does not settle a pass whose deterministic stage stopped short, and resumes it', async () => {
    // R4-M2: deterministic completion is defined as reporting the tuple's
    // through cursor. Reporting 5 of 7 commits that partial progress (the
    // deterministic transaction is independent, spec 5.2) but must not
    // synthesise or settle a receipt claiming the whole window, because a
    // settled receipt would replay forever and strand cursors 6..7.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const seen: DreamingExecutionInputV1[] = [];
      let reported = '5';
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble((input) => { seen.push(input); return reported; }),
        admissionAuthority: authorityDouble() });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      const partial = await store.runPass(passTuple, admission, adapter());
      expect(partial.kind).toBe('deterministic_only');
      if (partial.kind !== 'deterministic_only') throw new Error('expected an incomplete deterministic pass');
      expect(partial.deterministicComplete).toBe(false);
      expect(partial.deterministicThroughCursor).toBe('5');
      expect(partial.degradedDeterministicOnly).toBe(false);
      // The stage saw the frozen projection and the key the receipt carries.
      expect(seen).toHaveLength(1);
      expect(Object.isFrozen(seen[0])).toBe(true);
      expect(Object.isFrozen(seen[0]!.tuple)).toBe(true);
      expect(seen[0]!.tuple.canonicalWindowId).toBe('window-1');
      expect(seen[0]!.passIdempotencyKey).toBe(PASS_KEY_VECTOR);
      expect(calls).toBe(0);
      expect(await store.findPassReceipt(PASS_KEY_VECTOR)).toBeNull();
      // The deterministic cursor stops where the stage stopped: 5, not 7.
      const row = await store.readWatermark(scope, 'nightly');
      expect([row?.deterministicThroughCursor, row?.modelSynthesisThroughCursor]).toEqual(['5', '0']);
      // Resumption: the same tuple runs its deterministic stage again, and
      // only a complete stage (7) synthesises and settles.
      reported = '7';
      const settled = await store.runPass(passTuple, admission, adapter());
      expect(settled.kind).toBe('receipt');
      if (settled.kind !== 'receipt') throw new Error('expected a settled receipt');
      expect(settled.synthesised).toBe(true);
      expect(seen).toHaveLength(2);
      expect(calls).toBe(1);
      const resumed = await store.readWatermark(scope, 'nightly');
      expect([resumed?.deterministicThroughCursor, resumed?.modelSynthesisThroughCursor]).toEqual(['7', '0']);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses model synthesis when no deterministic port is bound', async () => {
    // R4-M2: the deterministic stage is mandatory for every pass; a
    // model-only execution that settles a receipt without it is refused.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const units: AtomicUnit[] = [];
      const store = createDreamingLocalStore({ kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)),
        grant: grant(), llm: llmDouble(true), admissionAuthority: authorityDouble() });
      let calls = 0;
      await expect(store.runPass(passTuple, admission, adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; })))
        .rejects.toMatchObject({ name: 'StorageUnavailableError', message: 'dreaming pass requires a deterministic execution port' });
      expect(calls).toBe(0);
      expect(units).toHaveLength(0);
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a degraded pass that has no deterministic execution path', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const units: AtomicUnit[] = [];
      const store = createDreamingLocalStore({ kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)),
        grant: grant(), llm: llmDouble(false), admissionAuthority: authorityDouble() });
      let calls = 0;
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      // Without a stage and without synthesis there is no execution path, so the
      // pass is refused instead of reporting deterministic work it never did.
      await expect(store.runPass(passTuple, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageUnavailableError', message: 'dreaming pass requires a deterministic execution port' });
      expect(calls).toBe(0);
      expect(units).toHaveLength(0);
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a deterministic port that fails or leaves the pass window', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    let calls = 0;
    const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
      async () => { calls += 1; return SYNTH_BATCH; });
    try {
      let failStage = true;
      const failing = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: { process: async () => { if (failStage) throw new Error('deterministic stage failed');
          return { throughCursor: '7' }; } }, admissionAuthority: authorityDouble() });
      await expect(failing.runPass(passTuple, admission, adapter()))
        .rejects.toThrow('deterministic stage failed');
      // A cursor the pass did not reach is refused, never clamped or rounded.
      for (const [index, reported] of ['8', '9', '07', '18446744073709551616'].entries()) {
        const drifting = createDreamingLocalStore({ kernel, grant: grant({ token: `token-drift-${index}` }),
          llm: llmDouble(true), deterministic: deterministicDouble(() => reported),
          admissionAuthority: authorityDouble() });
        await expect(drifting.runPass(passTuple, admission, adapter()))
          .rejects.toBeInstanceOf(StorageInvalidCommandError);
      }
      expect(calls).toBe(0);
      expect(await failing.readWatermark(scope, 'nightly')).toBeNull();
      expect(await failing.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
      // R4-M3 interruption: the failed stage released its reservation (no
      // model effect had run), so the same admission resumes immediately
      // instead of waiting out the lease behind PASS_IN_FLIGHT.
      failStage = false;
      const recovered = await failing.runPass(passTuple, admission, adapter());
      expect(recovered.kind).toBe('receipt');
      expect(calls).toBe(1);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs deterministic-only when a model is available but no adapter is bound', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const result = await store.runPass(passTuple, admission);
      expect(result.kind).toBe('deterministic_only');
      if (result.kind !== 'deterministic_only') throw new Error('expected a deterministic-only pass');
      expect(result.degradedDeterministicOnly).toBe(true);
      expect(result.deterministicThroughCursor).toBe('7');
      // The model cursor is preserved and no receipt exists, so a later model
      // pass may still settle this tuple.
      const row = await store.readWatermark(scope, 'nightly');
      expect([row?.deterministicThroughCursor, row?.modelSynthesisThroughCursor]).toEqual(['7', '0']);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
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
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      await expect(store.runPass(passTuple, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageUnavailableError' });
      expect(calls).toBe(0);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a pass whose admission no authority attests, and one with no authority bound', async () => {
    // M3: caller-supplied clocks are projections to be attested, never proof
    // of admission. The authority is bound (and snapshotted) at store
    // creation by trusted host wiring; without it, or on a non-true
    // attestation, no deterministic or model effect runs.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      let stages = 0;
      let calls = 0;
      const counting = (extra: Partial<Parameters<typeof createDreamingLocalStore>[0]> = {}) =>
        createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
          deterministic: { process: async () => { stages += 1; return { throughCursor: '7' }; } }, ...extra });
      const adapter = (): DreamingSynthesisAdapterV1 => adapterDouble(
        async () => { calls += 1; return SYNTH_BATCH; });
      const denyingAuthority = authorityDouble(false);
      const denied = counting({ admissionAuthority: denyingAuthority });
      // Replacing attest after bind cannot redirect the bound authority.
      (denyingAuthority as unknown as { attest: DreamingAdmissionAuthorityV1['attest'] }).attest =
        async () => true;
      await expect(denied.runPass(passTuple, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageDeniedError' });
      const unattested = counting();
      await expect(unattested.runPass(passTuple, admission, adapter()))
        .rejects.toMatchObject({ name: 'StorageUnavailableError' });
      expect(stages).toBe(0);
      expect(calls).toBe(0);
      expect(await denied.readWatermark(scope, 'nightly')).toBeNull();
      expect(await denied.findPassReceipt(PASS_KEY_VECTOR)).toBeNull();
      const raw = kernel.bindNew(grant({ token: 'token-auth-zero' })) as unknown as {
        indexGet(key: string): Promise<unknown> };
      expect(await raw.indexGet(`idem:dream-reserve:v1:${PASS_KEY_VECTOR.slice('idem:dream:v1:'.length)}`))
        .toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a synthesis adapter that declares no stable idempotency domain', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true) });
      let calls = 0;
      const synthesise = async (): Promise<{ batchDigest: string; canonicalBatchBytes: string }> =>
        { calls += 1; return { batchDigest: SYNTH_DIGEST, canonicalBatchBytes: SYNTH_BATCH_BYTES }; };
      // B1: the domain is compared against a persisted reservation, so an empty,
      // free-form or unbounded one cannot bind at all.
      for (const idempotencyDomain of ['', 'LLM Mesh', 'llm-mesh synthesis', 'a'.repeat(129), '../escape']) {
        await expect(store.runPass(passTuple, admission,
          { idempotentOnRecovery: false, idempotencyDomain, synthesise }))
          .rejects.toBeInstanceOf(StorageInvalidCommandError);
      }
      await expect(store.runPass(passTuple, admission, { idempotentOnRecovery: false,
        idempotencyDomain: undefined as unknown as string, synthesise }))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      expect(calls).toBe(0);
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(passTuple))).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a present receipt that does not derive its own identity', async () => {
    const key = dreamingPassIdempotencyKey(passTuple);
    const recordKey = JSON.stringify(['dreaming-pass-receipt-v1', key]);
    const honestDigest = `sha256:${sha256(canonicalizeMemoryJcs({ pass_idempotency_key: key,
      batch_digest: DIGEST })).slice('sha256:'.length)}`;
    // M1: every forgery below agrees with its command index on the three
    // identities the old reader compared, and disagrees with the identity it
    // claims. A receipt the store cannot re-derive is a storage-integrity
    // failure, never a value it hands back as a settled pass.
    const rounds: readonly { overrides: Record<string, unknown>; bytes?: (data: string) => string }[] = [
      { overrides: { canonicalWindowId: 'window-other' } },
      { overrides: { outboxSegmentKey: dreamingOutboxSegmentKey('9', DIGEST) } },
      { overrides: { receiptDigest: DIGEST } },
      { overrides: {}, bytes: (data) => data.replace('{', '{ ') },
    ];
    for (const [index, round] of rounds.entries()) {
      const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
      const kernel = openKernel(dir);
      try {
        const receipt = { ...passTuple, passIdempotencyKey: key, batchDigest: DIGEST,
          outboxSegmentKey: dreamingOutboxSegmentKey(passTuple.throughJournalCursor, DIGEST),
          receiptDigest: honestDigest, ...round.overrides };
        const canonical = canonicalizeMemoryJcs(receipt);
        const data = round.bytes ? round.bytes(canonical) : canonical;
        const runtime = kernel.bindNew(grant({ token: `token-forged-${index}` })) as unknown as {
          transact<T>(options: Record<string, unknown>, operation: (tx: {
            apply(unit: AtomicUnit): Promise<void> }) => Promise<T>): Promise<{ value: T }> };
        await runtime.transact({}, async (tx) => {
          await tx.apply({ guards: [], records: [{ key: recordKey, bytes: { format: 'utf8', data },
            contentHash: sha256(data).slice('sha256:'.length) }], appends: [], updates: [],
          relationships: [], barriers: [], purgeIntents: [], indexWrites: [{ key,
            digest: String(receipt.batchDigest), resultIds: [recordKey], resultHash: String(receipt.receiptDigest) }] });
        });
        const store = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-forged-reader' }),
          llm: llmDouble(true) });
        // Each round is numbered, so a failure names the forgery it came from.
        expect(index).toBeLessThan(rounds.length);
        await expect(store.findPassReceipt(key)).rejects
          .toMatchObject({ name: 'StorageUnavailableError' });
      } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('refuses a receipt whose outbox segment is missing or inconsistent', async () => {
    // R4-M5: a receipt that is internally honest (derives its key and digest,
    // agrees with its index) is still not a settled pass unless the durable
    // segment it cites exists, is the closed canonical envelope, matches the
    // receipt tuple, and carries a payload deriving the batch digest.
    const key = dreamingPassIdempotencyKey(passTuple);
    const recordKey = JSON.stringify(['dreaming-pass-receipt-v1', key]);
    const segmentKey = dreamingOutboxSegmentKey('7', SYNTH_DIGEST);
    const honestDigest = sha256(canonicalizeMemoryJcs({ pass_idempotency_key: key,
      batch_digest: SYNTH_DIGEST }));
    const receipt = { ...passTuple, passIdempotencyKey: key, batchDigest: SYNTH_DIGEST,
      outboxSegmentKey: segmentKey, receiptDigest: honestDigest };
    const segmentFor = (batch: unknown, pretty = false): AtomicUnit['records'][number] => {
      const decoded = { segment_key: segmentKey, through_cursor: '7', batch_digest: SYNTH_DIGEST, batch };
      const data = pretty ? JSON.stringify(decoded, null, 2) : canonicalizeMemoryJcs(decoded);
      return { key: segmentKey, bytes: { format: 'utf8', data },
        contentHash: sha256(data).slice('sha256:'.length) };
    };
    const rounds: readonly { name: string; message: string; segment: ReturnType<typeof segmentFor> | null }[] = [
      { name: 'missing segment', message: 'dreaming pass receipt references a missing outbox segment', segment: null },
      { name: 'payload does not derive the batch digest',
        message: 'dreaming pass receipt outbox segment payload does not derive the batch digest',
        segment: segmentFor({ tampered: 'batch' }) },
      { name: 'envelope bytes are not canonical',
        message: 'dreaming pass receipt outbox segment is not byte-identical to the closed canonical segment envelope',
        segment: segmentFor(JSON.parse(SYNTH_BATCH_BYTES) as unknown, true) },
    ];
    for (const [index, round] of rounds.entries()) {
      const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
      const kernel = openKernel(dir);
      try {
        const canonical = canonicalizeMemoryJcs(receipt);
        const runtime = kernel.bindNew(grant({ token: `token-seg-${index}` })) as unknown as {
          transact<T>(options: Record<string, unknown>, operation: (tx: {
            apply(unit: AtomicUnit): Promise<void> }) => Promise<T>): Promise<{ value: T }> };
        await runtime.transact({}, async (tx) => {
          await tx.apply({ guards: [], records: [
            { key: recordKey, bytes: { format: 'utf8', data: canonical },
              contentHash: sha256(canonical).slice('sha256:'.length) },
            ...(round.segment ? [round.segment] : []),
          ], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [],
          indexWrites: [{ key, digest: SYNTH_DIGEST, resultIds: [recordKey], resultHash: honestDigest }] });
        });
        let stages = 0;
        let calls = 0;
        const units: AtomicUnit[] = [];
        const store = createDreamingLocalStore({ kernel: observeAppliedUnits(kernel, (unit) => units.push(unit)),
          grant: grant({ token: `token-seg-reader-${index}` }), llm: llmDouble(true),
          deterministic: deterministicDouble(() => { stages++; return '7'; }), admissionAuthority: authorityDouble() });
        const refusal = { name: 'StorageUnavailableError', message: round.message };
        await expect(store.findPassReceipt(key), round.name).rejects
          .toMatchObject(refusal);
        await expect(store.runPass(passTuple, admission, adapterDouble(
          async () => { calls += 1; return SYNTH_BATCH; })), round.name)
          .rejects.toMatchObject(refusal);
        expect(stages, round.name).toBe(0);
        expect(calls, round.name).toBe(0);
        expect(units, round.name).toHaveLength(0);
      } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('answers a multi-record list from one transaction snapshot', async () => {
    const calls: { keys: readonly string[]; limits: Record<string, unknown> }[] = [];
    const row = (key: string): Record<string, unknown> => ({ key, contentHash: DIGEST,
      bytes: { format: 'utf8', data: JSON.stringify({ boost_row_id: key }) } });
    // The production runtime exposes its bounded batch read on the transaction
    // and not on the handle, so a list read must run inside exactly one
    // transaction: reading key by key can observe two visibility roots (N9).
    const runtime = {
      readRecord: async () => { throw new Error('list read key by key outside a snapshot'); },
      readAggregate: async () => null, indexGet: async () => null,
      transact: async (_options: Record<string, unknown>,
        operation: (tx: unknown) => Promise<unknown>): Promise<{ value: unknown }> => ({
        value: await operation({
          apply: async () => { throw new Error('list committed a unit'); },
          readRecords: async (keys: readonly string[], limits: Record<string, unknown>) => {
            calls.push({ keys, limits });
            return keys.map(row);
          },
        }),
      }),
    };
    const store = createDreamingLocalStore({
      kernel: { bindNew: () => runtime } as unknown as SqliteKernel, grant: grant() });
    const listed = await store.listRecallBoosts(['b1', 'b2']);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.keys).toEqual([JSON.stringify(['dreaming-recall-boost-v1', 'b1']),
      JSON.stringify(['dreaming-recall-boost-v1', 'b2'])]);
    expect(calls[0]!.limits).toMatchObject({ maxRecords: expect.any(Number), maxEncodedBytes: expect.any(Number) });
    expect(listed.map((entry) => entry['boost_row_id'])).toEqual([
      JSON.stringify(['dreaming-recall-boost-v1', 'b1']), JSON.stringify(['dreaming-recall-boost-v1', 'b2'])]);
    // An empty list reads nothing at all.
    expect(await store.listRecallBoosts([])).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('refuses a list that exceeds the combined encoded byte budget', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant() });
      // Three rows inside the per-record ceiling, together over the list
      // ceiling the installed memory policy pins: the bounded read refuses
      // fail-closed instead of returning a partial list the policy never
      // admitted (N9). Each row stays under the 512 KiB unit ceiling.
      const padding = 'x'.repeat(409_600);
      for (const id of ['big-1', 'big-2', 'big-3']) {
        await store.putDreamingRecord('dreaming-recall-boost', id, boostRow(id, { padding }));
      }
      await expect(store.listRecallBoosts(['big-1', 'big-2', 'big-3']))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      // Each row alone still answers: the ceiling bounds the page, not a row.
      expect((await store.listRecallBoosts(['big-1'])).map((entry) => entry['boost_row_id']))
        .toEqual(['big-1']);
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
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
        segmentRecord: () => dreamingOutboxSegmentRecord({ throughCursor: '7', batchDigest: DIGEST,
          canonicalBatchBytes: canonicalizeMemoryJcs({ stray: 'batch' }) }) } }))
        .toThrow();
      expect(() => createDreamingLocalStore({ kernel, grant: grant({ token: 'token-port-ok' }), outbox: port }))
        .not.toThrow();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses an outbox port that publishes another batch than it was given', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      // The probe is answered honestly, so the port binds; every later segment
      // publishes a batch the caller never asked for (M2/N4).
      const drifting = { profile: 'scope-outbox-v1' as const, segmentKey: dreamingOutboxSegmentKey,
        segmentRecord: (batch: DreamingOutboxBatchV1) => dreamingOutboxSegmentRecord(batch.throughCursor === '0'
          ? batch : { ...batch, canonicalBatchBytes: canonicalizeMemoryJcs({ tampered: 'batch' }) }) };
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true), outbox: drifting });
      await expect(store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '41' }))
        .rejects.toThrow(/published batch bytes/);
      // The refused segment takes its watermark with it.
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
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

  it('refuses an outbox segment whose envelope is not closed and canonical', async () => {
    // R4-M4: equivalent payloads under different envelope bytes (pretty
    // printing, an unexpected extra field) must not pass under one immutable
    // segment key: the whole envelope is gated, byte for byte, at bind and
    // on every emission, so redelivery stays byte-identical.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const withEnvelope = (mutate: (decoded: Record<string, unknown>) => unknown, pretty = false) =>
        (batch: DreamingOutboxBatchV1) => {
          const honest = dreamingOutboxSegmentRecord(batch);
          const decoded = JSON.parse(honest.bytes.data) as Record<string, unknown>;
          const value = mutate(decoded);
          const data = pretty ? JSON.stringify(value, null, 2) : canonicalizeMemoryJcs(value);
          return { key: honest.key, bytes: { format: 'utf8' as const, data },
            contentHash: sha256(data).slice('sha256:'.length) };
        };
      const base = { profile: 'scope-outbox-v1' as const, segmentKey: dreamingOutboxSegmentKey };
      expect(() => createDreamingLocalStore({ kernel, grant: grant(),
        outbox: { ...base, segmentRecord: withEnvelope((d) => d, true) } }))
        .toThrow(/closed canonical segment envelope/);
      expect(() => createDreamingLocalStore({ kernel, grant: grant({ token: 'token-env-extra' }),
        outbox: { ...base, segmentRecord: withEnvelope((d) => ({ ...d, unexpected: 'field' })) } }))
        .toThrow(/closed canonical segment envelope/);
      // A port honest at the probe but drifting afterwards is refused at
      // emission, and the refused segment takes its watermark with it.
      const drifting = { ...base, segmentRecord: (batch: DreamingOutboxBatchV1) =>
        (batch.throughCursor === '0' ? dreamingOutboxSegmentRecord(batch)
          : withEnvelope((d) => ({ ...d, unexpected: 'field' }))(batch)) };
      const store = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-env-drift' }),
        llm: llmDouble(true), outbox: drifting });
      await expect(store.advanceWatermark(scope, 'nightly', { deterministicThroughCursor: '41' }))
        .rejects.toThrow(/closed canonical segment envelope/);
      expect(await store.readWatermark(scope, 'nightly')).toBeNull();
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('publishes an addressable outbox batch with the receipt that cites it', async () => {
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    let kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const result = await store.runPass(passTuple, admission, adapterDouble(
        async () => SYNTH_BATCH));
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
      // R4-M1/M2/N4: the segment carries the actual synthesis batch the
      // adapter returned, and its digest is that batch's sha256.
      expect(decoded['batch']).toEqual(JSON.parse(SYNTH_BATCH_BYTES) as unknown);
      expect(result.batchDigest).toBe(SYNTH_DIGEST);
      expect(`sha256:${segment!.contentHash}`).toBe(sha256(segment!.bytes.data));
      const reopened = createDreamingLocalStore({ kernel, grant: grant({ token: 'token-reopened' }), llm: llmDouble(true) });
      expect(await reopened.findPassReceipt(dreamingPassIdempotencyKey(passTuple)))
        .toMatchObject({ outboxSegmentKey: result.outboxSegmentKey, batchDigest: result.batchDigest });
    } finally { kernel.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a synthesis batch whose bytes do not derive its digest', async () => {
    // R4-M1: the adapter returns the actual canonical batch bytes and the
    // store verifies their sha256 is the reported batchDigest before
    // publishing them with the receipt. A digest-only answer, a payload
    // naming another digest, or non-canonical bytes never settle a pass.
    const dir = mkdtempSync(join(fastDir, 'cm-dream-'));
    const kernel = openKernel(dir);
    try {
      const store = createDreamingLocalStore({ kernel, grant: grant(), llm: llmDouble(true),
        deterministic: deterministicDouble(() => '7'), admissionAuthority: authorityDouble() });
      const lying = (batchDigest: string, canonicalBatchBytes: string): DreamingSynthesisAdapterV1 =>
        adapterDouble(async () => ({ batchDigest, canonicalBatchBytes }));
      // Distinct windows per round: a rejected synthesis leaves its
      // reservation held, so reusing one tuple would read PASS_IN_FLIGHT.
      const firstTuple = { ...passTuple, canonicalWindowId: 'window-lying-1' };
      const secondTuple = { ...passTuple, canonicalWindowId: 'window-lying-2' };
      const digestOnlyTuple = { ...passTuple, canonicalWindowId: 'window-digest-only' };
      await expect(store.runPass(firstTuple, admission,
        lying(DIGEST, canonicalizeMemoryJcs({ tampered: 'batch' }))))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      const pretty = '{ "entries": [], "schema": "dreaming-synthesis-batch-v1" }';
      await expect(store.runPass(secondTuple, admission,
        lying(sha256(canonicalizeMemoryJcs({ entries: [], schema: 'dreaming-synthesis-batch-v1' })), pretty)))
        .rejects.toBeInstanceOf(StorageInvalidCommandError);
      const digestOnly = { batchDigest: SYNTH_DIGEST } as typeof SYNTH_BATCH;
      await expect(store.runPass(digestOnlyTuple, admission, adapterDouble(async () => digestOnly)))
        .rejects.toMatchObject({ name: 'StorageInvalidCommandError',
          message: 'dreaming synthesis adapter requires bounded canonical batch bytes' });
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(firstTuple))).toBeNull();
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(secondTuple))).toBeNull();
      expect(await store.findPassReceipt(dreamingPassIdempotencyKey(digestOnlyTuple))).toBeNull();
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
