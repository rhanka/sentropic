// Row 19 (6A-S1a-1) + row 19b (6A-S1a-2): memory-binding-v2 declarations —
// the four generic metamodel key families, their compound index, projection
// acceptance of the new record keys, and the frozen v1/C6 identities — plus
// the backend half: the generic keys round-trip on the real SQLite and
// Postgres backends, record representations are immutable on both (a
// conflicting rewrite of an existing record is refused and the incumbent
// bytes stay), and the durable workflow stores hold crash-window recovery,
// single-use elicitation_ref replay refusal and legal-predecessor
// transition guards.

import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { grantFor } from '../storage/authority-corpus.js';
import { pgEnabled } from '../storage/pg-driver.js';
import { memoryHostComposed, memoryPgHost } from './pg-host.js';
import { assembleMemoryHostBinding } from '../../src/engram-memory/binding.js';
import { createMemoryNeutralHandle, type MemoryNeutralKernelPort } from '../../src/engram-memory/neutral-handle.js';
import { createPostgresKernel } from '../../src/storage/postgres/index.js';
import { StorageInvalidCommandError } from '../../src/storage/errors.js';
import type { MemoryKernelTransactionPort } from '../../src/engram-memory/wire-adaptation.js';
import { createMemoryPostgresWorkflowStoreV1 } from '../../src/engram-memory/postgres.js';
import {
  createMemorySqliteNeutralAssembly,
  createMemorySqliteRecordPort,
  createMemorySqliteWorkflowStoreV1,
  openMemorySqliteStore,
  type MemoryWorkflowProjector,
  type MemoryWorkflowReservationPort,
} from '../../src/engram-memory/sqlite.js';
import {
  MEMORY_CONTRACT_DIGEST,
  MEMORY_LINEAGES,
  MEMORY_METAMODEL_CONTRACT_DIGEST,
  MEMORY_METAMODEL_KEY_FAMILIES,
  checkMemoryMetamodelContractDigest,
  memoryContractManifest,
  memoryDescriptorDigest,
  memoryMetamodelContractManifest,
} from '../../src/engram-memory/manifest.js';
import { MEMORY_NEUTRAL_CONTRACT, type NeutralCommitReceipt, type NeutralModuleTransaction } from '../../src/engram-memory/neutral-contract.js';
import { canonicalizeMemoryJcs } from '../../src/engram-memory/codec.js';
import { parseMemoryMetamodelRecordKey, projectMemoryPgEffects } from '../../src/engram-memory/projection.js';
import type { AtomicUnit, RecordWrite } from '../../src/storage/atomic.js';
import type { PgProjectionContext, SqlStatement, SqlResult } from '../../src/storage/postgres/protocol.js';

const FAMILIES = ['memory-metamodel-node-v1', 'memory-metamodel-edge-v1',
  'memory-ontology-template-v1', 'memory-control-verdict-v1'];
const LINEAGES = ['archi', 'h2a', 'track', 'engram'];
const DIGEST = `sha256:${'9'.repeat(64)}`;
const SCOPE_KEY = '["engram-memory","tenant-19","workspace-19"]';

const metamodelKey = (family: string, lineage: string): string =>
  JSON.stringify([family, lineage, `template-${lineage}`, '1', DIGEST, `record-${lineage}`]);

const metamodelRecord = (key: string): RecordWrite => ({
  key, contentHash: `hash-${key.length}`,
  bytes: { format: 'utf8', data: JSON.stringify({ record_key: key }) },
});

interface ProjectedEntry { readonly scopeKey: string; readonly mapKind: string; readonly entryKey: string; readonly ordinal: string }

// Fake kernel session: answers the canonical map membership reads and captures
// the memory_entries inserts, so the compound index is observable without a
// live Postgres. Row 19b re-runs the same cases on both real backends.
const projectionHarness = () => {
  const entries: ProjectedEntry[] = [];
  const membership: { kind: string; key: string }[] = [];
  const session = {
    execute: async (statement: SqlStatement): Promise<SqlResult> => {
      if (statement.text.includes('map_get')) {
        const [kind, key] = JSON.parse(String(statement.values[1])) as [string, string];
        membership.push({ kind, key });
        return { rows: [{ value: new Uint8Array(Buffer.from(JSON.stringify({ payload: `payload-${kind}` }), 'utf8')) }] };
      }
      entries.push({ scopeKey: String(statement.values[0]), mapKind: String(statement.values[1]),
        entryKey: String(statement.values[2]), ordinal: String(statement.values[4]) });
      return { rows: [] };
    },
  };
  const scope = { tenantId: 'tenant-19', workspaceId: 'workspace-19' };
  const context: PgProjectionContext = {
    session, root: 'root-19',
    stream: { moduleId: 'engram-memory', scope, incarnation: 'incarnation-19', stream: 'stream-19' },
    layout: { dataSchema: 'cm_data', projectionSchemas: { 'engram-memory': 'cm_projection' }, outboxSchema: 'cm_outbox' },
    grant: { token: 'token-19', moduleId: 'engram-memory', scope, principalId: 'principal-19',
      operations: ['read', 'write'], issuer: 'issuer-19', authorityRevision: '1', policyRevision: '1',
      moduleAuthority: {}, lifetime: { kind: 'invocation', invocationId: 'invocation-19' } },
  };
  return { entries, membership, context };
};

const unit = (records: readonly RecordWrite[]): AtomicUnit => ({ guards: [], records, appends: [],
  updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });

const openSemanticsSqlite = (path: string) => {
  const binding = assembleMemoryHostBinding({
    driver: { identity: { name: 'node-pg-owner', version: '8.16.3', artifactDigest: 'c'.repeat(64) },
      serverFloor: '17.0.0', pool: { transaction: async () => undefined } },
    maintainGrant: grantFor({ token: 'memory-maintain-sem', moduleId: 'engram-memory',
      scope: { tenantId: 'tenant-sem', workspaceId: 'workspace-sem' }, operations: ['read', 'maintain'] }),
    invocationId: 'inv-l5-sem-sqlite', storeId: 'store-l5-sem-sqlite',
  });
  const sqlite = createMemorySqliteNeutralAssembly({
    path,
    driver: { identity: { name: 'node-sqlite-owner', version: '1', artifactDigest: 'a'.repeat(64) },
      engineFloor: '3.51.3' },
    binding,
  });
  return { sqlite, binding };
};

describe('memory-binding-v2 declarations and qualification', () => {
  it('the four generic metamodel keys index by scope, lineage, template id, version, digest and record id across the four lineages', async () => {
    expect([...MEMORY_METAMODEL_KEY_FAMILIES]).toEqual(FAMILIES);
    expect([...MEMORY_LINEAGES]).toEqual(LINEAGES);
    const manifest = memoryMetamodelContractManifest();
    expect(manifest.contractVersion).toBe('memory-binding-v2');
    expect(manifest.index).toEqual(['scope_key', 'lineage', 'template_id',
      'template_version', 'template_digest_sha256', 'record_id']);
    expect(manifest.lineages).toEqual(LINEAGES);
    expect(manifest.keyFamilies).toEqual(FAMILIES);
    const keyFormats = manifest.keyFormats as readonly string[];
    expect(keyFormats).toHaveLength(4);
    for (const [index, format] of keyFormats.entries()) {
      expect(JSON.parse(format.replaceAll('<', '').replaceAll('>', '')))
        .toEqual([FAMILIES[index], 'lineage', 'template_id', 'template_version',
          'template_digest_sha256', 'record_id']);
    }
    for (const family of FAMILIES) for (const lineage of LINEAGES) {
      const key = metamodelKey(family, lineage);
      expect(parseMemoryMetamodelRecordKey(key)).toEqual({ keyFamily: family, lineage,
        templateId: `template-${lineage}`, templateVersion: '1', templateDigestSha256: DIGEST,
        recordId: `record-${lineage}` });
    }
    const { entries, membership, context } = projectionHarness();
    const keys = FAMILIES.map((family, index) => metamodelKey(family, LINEAGES[index]));
    await projectMemoryPgEffects(unit(keys.map(metamodelRecord)), context);
    expect(membership).toEqual(keys.map((key) => ({ kind: 'record', key })));
    expect(entries).toHaveLength(4);
    for (const [index, entry] of entries.entries()) {
      expect(entry.scopeKey).toBe(SCOPE_KEY);
      expect(entry.mapKind).toBe('record');
      expect(entry.entryKey).toBe(keys[index]);
      expect(entry.ordinal).toBe('0');
      const parsed = parseMemoryMetamodelRecordKey(entry.entryKey);
      expect(parsed?.keyFamily).toBe(FAMILIES[index]);
      expect(parsed?.lineage).toBe(LINEAGES[index]);
      expect(parsed?.templateDigestSha256).toBe(DIGEST);
      expect(parsed?.recordId).toBe(`record-${LINEAGES[index]}`);
    }
    const malformed = [
      JSON.stringify([FAMILIES[0], 'wiki', 'template', '1', DIGEST, 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', 'sha256:abc', 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST.toUpperCase(), 'record']),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST]),
      JSON.stringify([FAMILIES[0], 'engram', 'template', '1', DIGEST, 'record', 'extra']),
      JSON.stringify([FAMILIES[0], 'engram', 42, '1', DIGEST, 'record']),
      JSON.stringify(['memory-metamodel-widget-v1', 'engram', 'template', '1', DIGEST, 'record']),
      JSON.stringify([]),
    ];
    for (const bad of malformed) {
      const harness = projectionHarness();
      await expect(projectMemoryPgEffects(unit([metamodelRecord(bad)]), harness.context))
        .rejects.toMatchObject({ code: 'invalid-command' });
      expect(harness.entries).toHaveLength(0);
      expect(parseMemoryMetamodelRecordKey(bad)).toBeNull();
    }
    expect(parseMemoryMetamodelRecordKey('not json')).toBeNull();
    const nonJsonHarness = projectionHarness();
    await expect(projectMemoryPgEffects(unit([metamodelRecord('not json')]), nonJsonHarness.context))
      .rejects.toMatchObject({ code: 'invalid-command' });
    expect(nonJsonHarness.entries).toHaveLength(0);
    const v1Harness = projectionHarness();
    const v1Key = JSON.stringify(['memory-record-v1', 'r1']);
    const outboxKey = JSON.stringify(['memory-outbox-v1', '7', 'sha256:batch']);
    await projectMemoryPgEffects(unit([metamodelRecord(v1Key), metamodelRecord(outboxKey)]), v1Harness.context);
    expect(v1Harness.entries.map((entry) => [entry.entryKey, entry.scopeKey, entry.ordinal]))
      .toEqual([[v1Key, SCOPE_KEY, '0'], [outboxKey, SCOPE_KEY, '7']]);
    expect(MEMORY_METAMODEL_CONTRACT_DIGEST).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('the emitted neutral declaration has no import closure, its digest equals neutral-asset-inventory.json, and the v1 semantic manifest agrees with the source descriptor', async () => {
    const inventory = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/neutral-asset-inventory.json', import.meta.url), 'utf8')) as { asset: { declarationSha256: string }; declarationDesign: { closure: string } };
    const source = await readFile(new URL('../../src/engram-memory/neutral-contract.ts', import.meta.url), 'utf8');
    expect(!/^\s*(?:import|export\s+\*|export\s*\{.*\}\s*from)\b/m.test(source)).toBe(true);
    expect(inventory.declarationDesign.closure).toContain('no imports');
    expect(MEMORY_NEUTRAL_CONTRACT).toMatchObject({
      declaration: 'contracts/engram-memory-neutral-contract-v1.d.ts',
      contractVersion: 'memory-binding-v1', contractDigest: MEMORY_CONTRACT_DIGEST,
    });
    expect(inventory.asset.declarationSha256)
      .toBe('5a8c13c51eb00b350fae0b271d5357f54bdb01c930d607f679372bebff773229');
    const manifest = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/contract-manifest.json', import.meta.url), 'utf8')) as {
      contractDigest: string; canonicalManifest: string; canonicalManifestSha256: string;
      manifest: Record<string, unknown>;
    };
    expect(manifest.contractDigest).toBe(MEMORY_CONTRACT_DIGEST);
    expect(manifest.canonicalManifest).toBe(canonicalizeMemoryJcs(memoryContractManifest()));
    expect(manifest.manifest).toEqual(memoryContractManifest());
    expect(createHash('sha256').update(manifest.canonicalManifest).digest('hex')).toBe(manifest.canonicalManifestSha256);
  });

  it('the metamodel semantic manifest agrees with contract-manifest.json and every section mutation changes the pinned digest', async () => {
    const file = JSON.parse(await readFile(new URL('../../assets/storage/engram-memory/contract-manifest.json', import.meta.url), 'utf8')) as {
      metamodelContract: { contractVersion: string; domain: string; contractDigest: string;
        canonicalManifest: string; canonicalManifestSha256: string; manifest: Record<string, unknown> };
    };
    expect(file.metamodelContract.contractVersion).toBe('memory-binding-v2');
    expect(file.metamodelContract.domain).toBe('graphify-memory/l3a-module-descriptor/v1');
    expect(file.metamodelContract.manifest).toEqual(memoryMetamodelContractManifest());
    expect(file.metamodelContract.canonicalManifest).toBe(canonicalizeMemoryJcs(memoryMetamodelContractManifest()));
    expect(createHash('sha256').update(file.metamodelContract.canonicalManifest).digest('hex'))
      .toBe(file.metamodelContract.canonicalManifestSha256);
    expect(file.metamodelContract.contractDigest).toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    expect(memoryDescriptorDigest(memoryMetamodelContractManifest())).toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    expect(() => checkMemoryMetamodelContractDigest()).not.toThrow();
    for (const section of ['lineages', 'keyFamilies', 'keyFormats', 'index'] as const) {
      const mutated = memoryMetamodelContractManifest();
      (mutated[section] as unknown[]).push(`mutated-${section}`);
      expect(memoryDescriptorDigest(mutated)).not.toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
    }
    const version = memoryMetamodelContractManifest();
    version.contractVersion = 'memory-binding-v3';
    expect(memoryDescriptorDigest(version)).not.toBe(MEMORY_METAMODEL_CONTRACT_DIGEST);
  });

  it('the four generic keys round-trip on SQLite and real Postgres; both backends reject a track-lineage overwrite without its authority witness; crash-window recovery and single-use elicitation_ref replay refusal hold', async () => {
    const keys = FAMILIES.map((family, index) => metamodelKey(family, LINEAGES[index]!));
    const trackKey = keys[2]!;
    const hash = (seed: string): string => `sha256:${seed.padEnd(64, '0').slice(0, 64)}`;
    const witness = (expectedRevision: string) => ({
      trackControlled: true,
      trackControl: {
        mandate: { protocol: 'sentropic.h2a', version: '1', artifactKind: 'MANDATE',
          body: { rights: ['track:control'] }, signatures: [`sig-${expectedRevision}`] },
        expectedRevisionDigestSha256: expectedRevision,
      },
    });
    const neutralRecord = (key: string, value: unknown, contentHash: string) => ({
      kind: 'record', key, value: { format: 'utf8' as const, data: JSON.stringify(value) }, contentHash,
    });
    const neutralUnit = (records: ReturnType<typeof neutralRecord>[]) => ({ intentHash: hash('intent-l5'),
      guards: [], records, appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });
    const limits = { maxAppends: 64, maxRecords: 64, maxEncodedBytes: 1048576 };
    const project: MemoryWorkflowProjector = (preimage) => ({ ok: true as const, value: {
      operation_digest: hash(String(preimage['reservation_ref'])), policy_versions: { memory: 'v1' },
      audit_id: `reservation-audit:${String(preimage['reservation_ref'])}` } });
    const preimage = (reservationRef: string, toolName: string) => ({
      reservation_ref: reservationRef, tool_name: toolName, idempotency_key: `idem-${reservationRef}`,
      principal_namespace: 'sentropic', principal_id: 'user-l5', tenant_id: 'tenant-l5', store_id: 'store-l5',
      provider_id: 'sentropic.engram.memory', connector_id: 'engram-memory',
      connector_instance_ref: 'instance-l5', scope_ref: 'scope-l5', effective_input: { reason_ref: 'reason-l5' },
    });
    const lookupKey = (candidate: ReturnType<typeof preimage>) => ({
      principal_namespace: candidate.principal_namespace, principal_id: candidate.principal_id,
      tenant_id: candidate.tenant_id, store_id: candidate.store_id, provider_id: candidate.provider_id,
      connector_id: candidate.connector_id, connector_instance_ref: candidate.connector_instance_ref,
      scope_ref: candidate.scope_ref, idempotency_key: candidate.idempotency_key,
    });
    interface WorkflowStoreHandle { readonly store: MemoryWorkflowReservationPort; close(): unknown }
    const crashWindow = async (open: () => (WorkflowStoreHandle | Promise<WorkflowStoreHandle>)): Promise<void> => {
      const candidate = preimage('reservation-crash', 'engram_memory_capture');
      const first = await open();
      const reserved = await first.store.reserveOrLoad(lookupKey(candidate), candidate);
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      expect(reserved.value.recovery_state).toBe('authorized_uncommitted');
      const claimed = await first.store.claimFencedExecution('reservation-crash', '1');
      expect(claimed.ok && claimed.value.recovery_state).toBe('executing_unknown_outcome');
      await Promise.resolve(first.close());
      const second = await open();
      const reloaded = await second.store.reserveOrLoad(lookupKey(candidate), candidate);
      expect(reloaded.ok && reloaded.value.recovery_state).toBe('executing_unknown_outcome');
      const reclaimed = await second.store.claimFencedExecution('reservation-crash', '2');
      expect(reclaimed).toMatchObject({ ok: false, error_code: 'MUTATION_OUTCOME_UNKNOWN' });
      const reconciled = await second.store.reconcileCanonicalOutcome('reservation-crash', 'replay-l5');
      expect(reconciled.ok && reconciled.value.recovery_state).toBe('canonical_committed_receipt');
      const completed = await second.store.recordCompletion('reservation-crash', { done: true });
      expect(completed.ok && completed.value.recovery_state).toBe('completed_response');
      const replayed = await second.store.reserveOrLoad(lookupKey(candidate), candidate);
      expect(replayed.ok && replayed.value.recovery_state).toBe('completed_response');
      expect(replayed.ok && replayed.value.stored_output).toEqual({ done: true });
      await Promise.resolve(second.close());
    };
    const session = { principal_namespace: 'sentropic', principal_id: 'user-l5', tenant_id: 'tenant-l5', session_id: 'session-l5' };
    const elicitation = async (open: () => (WorkflowStoreHandle | Promise<WorkflowStoreHandle>)): Promise<void> => {
      const handle = await open();
      const candidateA = preimage('reservation-withdraw-a', 'engram_memory_withdraw');
      const candidateB = preimage('reservation-withdraw-b', 'engram_memory_withdraw');
      const reservedA = await handle.store.reserveOrLoad(lookupKey(candidateA), candidateA);
      const reservedB = await handle.store.reserveOrLoad(lookupKey(candidateB), candidateB);
      expect(reservedA.ok && reservedA.value.recovery_state).toBe('pending_confirmation');
      expect(reservedB.ok && reservedB.value.recovery_state).toBe('pending_confirmation');
      if (!reservedA.ok || !reservedB.ok) return;
      const attached = await handle.store.attachConfirmation('reservation-withdraw-a', 'elicitation-l5',
        reservedA.value.operation_digest, session);
      expect(attached.ok && attached.value.recovery_state).toBe('authorized_uncommitted');
      expect(attached.ok && attached.value.confirmation_ref).toBe('elicitation-l5');
      const crossReservation = await handle.store.attachConfirmation('reservation-withdraw-b', 'elicitation-l5',
        reservedB.value.operation_digest, session);
      expect(crossReservation).toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const replayed = await handle.store.attachConfirmation('reservation-withdraw-a', 'elicitation-l5',
        reservedA.value.operation_digest, session);
      expect(replayed.ok && replayed.value.confirmation_ref).toBe('elicitation-l5');
      const crossSession = await handle.store.attachConfirmation('reservation-withdraw-a', 'elicitation-l5',
        reservedA.value.operation_digest, { ...session, session_id: 'session-other' });
      expect(crossSession).toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      await Promise.resolve(handle.close());
    };
    // Round 3 §3.6: every transition is guarded on its legal predecessors,
    // the confirmation binds the full session tuple, and N1 audit ids ride
    // every reservation — one helper, both stores.
    const transitions = async (
      open: () => WorkflowStoreHandle | Promise<WorkflowStoreHandle>,
      seedEntry: (ref: string, serializedEntry: string) => void | Promise<void>,
    ): Promise<void> => {
      const handle = await open();
      const pending = preimage('reservation-transitions', 'engram_memory_withdraw');
      const reserved = await handle.store.reserveOrLoad(lookupKey(pending), pending);
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      expect(reserved.value.recovery_state).toBe('pending_confirmation');
      expect(reserved.value.audit_id).toBe('reservation-audit:reservation-transitions');
      expect(reserved.value.execution_generation).toBe('0');
      const digest = reserved.value.operation_digest;
      // reserveOrLoad refusals: empty ref, ref bound to another lookup key.
      const emptyRef = preimage('', 'engram_memory_withdraw');
      expect(await handle.store.reserveOrLoad(lookupKey(emptyRef), emptyRef))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const otherLookup = { ...lookupKey(pending), idempotency_key: 'idem-other-lookup' };
      expect(await handle.store.reserveOrLoad(otherLookup, pending))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      // reserveOrLoad idempotent: an existing lookup key returns the stored
      // entry as is, even for a differing preimage.
      const differing = { ...pending, effective_input: { reason_ref: 'reason-changed' } };
      const reloaded = await handle.store.reserveOrLoad(lookupKey(pending), differing);
      expect(reloaded.ok && reloaded.value.preimage).toEqual(pending);
      // claimFencedExecution: a pending reservation is not claimable.
      expect(await handle.store.claimFencedExecution('reservation-transitions', '1'))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      // attachConfirmation refusals: incomplete session tuple, principal
      // differing from the reservation preimage.
      expect(await handle.store.attachConfirmation('reservation-transitions', 'elicitation-transitions', digest, {}))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      expect(await handle.store.attachConfirmation('reservation-transitions', 'elicitation-transitions', digest,
        { ...session, principal_id: 'user-other' })).toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const attached = await handle.store.attachConfirmation('reservation-transitions', 'elicitation-transitions',
        digest, session);
      expect(attached.ok && attached.value.recovery_state).toBe('authorized_uncommitted');
      // OD3(a): a second, different elicitation_ref outside pending is refused.
      expect(await handle.store.attachConfirmation('reservation-transitions', 'elicitation-second', digest, session))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      // OD3(b): the execution generation must be a canonical u64.
      expect(await handle.store.claimFencedExecution('reservation-transitions', 'gen-1'))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const claimed = await handle.store.claimFencedExecution('reservation-transitions', '1');
      expect(claimed.ok && claimed.value.recovery_state).toBe('executing_unknown_outcome');
      expect(await handle.store.claimFencedExecution('reservation-transitions', '2'))
        .toMatchObject({ ok: false, error_code: 'MUTATION_OUTCOME_UNKNOWN' });
      // attachConfirmation idempotent: re-attach after claim, any later state.
      const reattached = await handle.store.attachConfirmation('reservation-transitions', 'elicitation-transitions',
        digest, session);
      expect(reattached.ok && reattached.value.recovery_state).toBe('executing_unknown_outcome');
      // reconcileCanonicalOutcome: empty replay ref refused, then the legal
      // transition from executing_unknown_outcome.
      expect(await handle.store.reconcileCanonicalOutcome('reservation-transitions', ''))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const reconciled = await handle.store.reconcileCanonicalOutcome('reservation-transitions', 'replay-transitions');
      expect(reconciled.ok && reconciled.value.recovery_state).toBe('canonical_committed_receipt');
      // A different replay ref once a receipt is recorded is refused.
      expect(await handle.store.reconcileCanonicalOutcome('reservation-transitions', 'replay-other'))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const rereconciled = await handle.store.reconcileCanonicalOutcome('reservation-transitions', 'replay-transitions');
      expect(rereconciled.ok && rereconciled.value.recovery_state).toBe('canonical_committed_receipt');
      const completed = await handle.store.recordCompletion('reservation-transitions', { done: true });
      expect(completed.ok && completed.value.recovery_state).toBe('completed_response');
      // recordCompletion: a different output on a completed entry is refused.
      expect(await handle.store.recordCompletion('reservation-transitions', { done: false }))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      const recompleted = await handle.store.recordCompletion('reservation-transitions', { done: true });
      expect(recompleted.ok && recompleted.value.recovery_state).toBe('completed_response');
      // A completed entry never regresses to canonical_committed_receipt.
      expect(await handle.store.reconcileCanonicalOutcome('reservation-transitions', 'replay-other'))
        .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
      expect(await handle.store.reconcileCanonicalOutcome('reservation-transitions', 'replay-transitions'))
        .toMatchObject({ ok: true });

      // Seed an eligible reservation since a normal claim leaves the authorized state.
      const ref = 'reservation-generation';
      const candidate = preimage(ref, 'engram_memory_capture');
      const lookup = lookupKey(candidate);
      const authorized = await handle.store.reserveOrLoad(lookup, candidate);
      await Promise.resolve(handle.close());
      expect(authorized.ok && authorized.value.recovery_state).toBe('authorized_uncommitted');
      if (!authorized.ok) return;
      const generation = '9007199254740993';
      const entry = { ...authorized.value, execution_generation: generation };
      await seedEntry(ref, JSON.stringify(entry));
      const seeded = await open();
      try {
        expect.soft(await seeded.store.claimFencedExecution(ref, '9007199254740992'))
          .toMatchObject({ ok: false, error_code: 'INVALID_SCHEMA' });
        expect.soft(await seeded.store.reserveOrLoad(lookup, candidate)).toEqual({ ok: true, value: entry });
        expect.soft(await seeded.store.claimFencedExecution(ref, generation)).toMatchObject({
          ok: true, value: { execution_generation: generation, recovery_state: 'executing_unknown_outcome' },
        });
      } finally {
        await Promise.resolve(seeded.close());
      }
    };
    // Round 3 §3.1: the witness matrix, identical on both backends through the
    // neutral handle. Five incoming writes on the existing track record —
    // identical replay, no witness, stale witness, new bytes under the
    // incumbent hash, valid witness with the current predecessor — each
    // followed by a byte comparison of the incumbent, plus the non-track
    // conflicting rewrite (review finding 5).
    const trackRule = async (
      transact: (idempotencyKey: string, operation: (tx: NeutralModuleTransaction) => Promise<void>) =>
        Promise<{ readonly receipt: NeutralCommitReceipt }>,
      read: (key: string) => Promise<{ readonly bytes: { readonly format: string; readonly data: string };
        readonly contentHash: string } | null>,
    ): Promise<void> => {
      const commit = (records: ReturnType<typeof neutralRecord>[], idempotencyKey: string) =>
        transact(idempotencyKey, async (tx) => { await tx.apply(neutralUnit(records)); });
      const incumbent = await read(trackKey);
      expect(incumbent?.contentHash).toBeTruthy();
      const incumbentHash = incumbent!.contentHash;
      const incumbentData = incumbent!.bytes.data;
      const incumbentValue = JSON.parse(incumbentData) as Record<string, unknown>;
      const replay = neutralRecord(trackKey, incumbentValue, incumbentHash);
      const before = await commit([replay], 'l5-track-replay');
      expect((await read(trackKey))?.bytes.data).toBe(incumbentData);

      const insertedKey = JSON.stringify(['memory-record-v1', 'l5-before-track-conflict']);
      const insertion = neutralRecord(insertedKey, { id: 'before-track-conflict' }, hash('before-track-conflict'));
      const conflict = neutralRecord(trackKey, { record_key: trackKey, ...witness(incumbentHash) }, hash('caught-conflict'));
      await expect.soft(transact('l5-track-caught-conflict', async (tx) => {
        await expect(tx.apply(neutralUnit([insertion, conflict])))
          .rejects.toMatchObject({ code: 'idempotency-conflict' });
      })).rejects.toMatchObject({ code: 'digest-conflict' });
      expect.soft(await read(insertedKey)).toBeNull();
      expect(await read(trackKey)).toMatchObject({ bytes: incumbent!.bytes, contentHash: incumbentHash });
      const after = await commit([replay], 'l5-track-after-conflict');
      expect.soft(BigInt(after.receipt.journalCursor)).toBe(BigInt(before.receipt.journalCursor) + 1n);

      const reversed = { ...replay, value: { data: incumbentData, format: 'utf8' as const } };
      await expect.soft(commit([reversed], 'l5-track-replay-reversed')).resolves.toHaveProperty('receipt.commitId');
      expect(await read(trackKey)).toMatchObject({ bytes: incumbent!.bytes, contentHash: incumbentHash });
      await expect(commit([neutralRecord(trackKey, { record_key: trackKey, trackControlled: true },
        hash('track-rule-blind'))], 'l5-track-blind')).rejects.toMatchObject({ code: 'unauthorized' });
      expect((await read(trackKey))?.bytes.data).toBe(incumbentData);
      await expect(commit([neutralRecord(trackKey, { record_key: trackKey, ...witness(hash('track-rule-stale')) },
        hash('track-rule-stale'))], 'l5-track-stale')).rejects.toMatchObject({ code: 'unauthorized' });
      expect((await read(trackKey))?.bytes.data).toBe(incumbentData);
      await expect(commit([neutralRecord(trackKey, { record_key: trackKey, trackControlled: true },
        incumbentHash)], 'l5-track-hash-bypass')).rejects.toMatchObject({ code: 'unauthorized' });
      expect((await read(trackKey))?.bytes.data).toBe(incumbentData);
      await expect(commit([neutralRecord(trackKey, { record_key: trackKey, ...witness(incumbentHash) },
        hash('track-rule-current'))], 'l5-track-witnessed')).rejects.toMatchObject({ code: 'digest-conflict' });
      expect((await read(trackKey))?.bytes.data).toBe(incumbentData);
      expect((await read(trackKey))?.contentHash).toBe(incumbentHash);
      const plainKey = keys[0]!;
      const plain = await read(plainKey);
      expect(plain?.contentHash).toBeTruthy();
      await expect(commit([neutralRecord(plainKey, { record_key: plainKey, rewritten: true },
        hash('track-rule-non-track'))], 'l5-track-non-track'))
        .rejects.toMatchObject({ code: 'digest-conflict' });
      expect((await read(plainKey))?.bytes.data).toBe(plain!.bytes.data);
      expect((await read(plainKey))?.contentHash).toBe(plain!.contentHash);
    };
    // Round 3 §3.1 direct storage path fixtures: a fresh record rewritten with
    // different bytes must be refused by the storage layer itself.
    const directKey = JSON.stringify(['memory-record-v1', 'l5-direct']);
    const directCreate = { key: directKey, contentHash: hash('direct-create'),
      bytes: { format: 'utf8' as const, data: JSON.stringify({ record_key: directKey }) } };
    const directConflict = { key: directKey, contentHash: hash('direct-conflict'),
      bytes: { format: 'utf8' as const, data: JSON.stringify({ record_key: directKey, rewritten: true }) } };

    // SQLite backend: the row-18 generic kernel composes the neutral handle
    // through the new assembly; the isolated owner engine keeps the store.
    const dir = mkdtempSync(join(tmpdir(), 'cm-l5-sqlite-'));
    let sqlite: ReturnType<typeof createMemorySqliteNeutralAssembly> | undefined;
    try {
      const binding = assembleMemoryHostBinding({
        driver: { identity: { name: 'node-pg-owner', version: '8.16.3', artifactDigest: 'c'.repeat(64) },
          serverFloor: '17.0.0', pool: { transaction: async () => undefined } },
        maintainGrant: grantFor({ token: 'memory-maintain-l5', moduleId: 'engram-memory',
          scope: { tenantId: 'tenant-l5', workspaceId: 'workspace-l5' }, operations: ['read', 'maintain'] }),
        invocationId: 'inv-l5-sqlite', storeId: 'store-l5-sqlite',
      });
      sqlite = createMemorySqliteNeutralAssembly({
        path: join(dir, 'memory.db'),
        driver: { identity: { name: 'node-sqlite-owner', version: '1', artifactDigest: 'a'.repeat(64) },
          engineFloor: '3.51.3' },
        binding,
      });
      const fence = await sqlite.handle.acquireFence(
        { scope: binding.memoryGrant.scope, store_id: 'store-l5-sqlite', grant: binding.memoryGrant });
      const transact = (idempotencyKey: string, operation: (tx: NeutralModuleTransaction) => Promise<void>) =>
        sqlite!.handle.transact({ limits, idempotencyKey, grant: binding.memoryGrant, fence }, operation);
      const firstTrack = hash('track-first');
      const written = keys.map((key, index) => index === 2
        ? neutralRecord(key, { record_key: key, ...witness(firstTrack) }, firstTrack)
        : neutralRecord(key, { record_key: key }, hash(`record-${index}`)));
      await transact('l5-sqlite-write', async (tx) => { await tx.apply(neutralUnit(written)); });
      for (const [index, key] of keys.entries()) {
        const row = await sqlite.readRecord(key);
        expect(row?.bytes.data).toBe(written[index]!.value.data);
        expect(row?.contentHash).toBe(written[index]!.contentHash);
      }
      await trackRule(transact, (key) => sqlite!.readRecord(key));
      // Direct storage path: the record port itself refuses the conflicting
      // rewrite of an existing record — idempotency-conflict, no update.
      const direct = openMemorySqliteStore({
        path: join(dir, 'memory-direct.db'),
        driver: { identity: { name: 'node-sqlite-owner', version: '1', artifactDigest: 'a'.repeat(64) },
          engineFloor: '3.51.3' },
        binding,
      });
      try {
        const port = createMemorySqliteRecordPort(direct);
        await port.apply(unit([directCreate]));
        await expect(port.apply(unit([directConflict])))
          .rejects.toMatchObject({ code: 'idempotency-conflict' });
        expect(direct.readStoredRecord(directKey)?.contentHash).toBe(directCreate.contentHash);
      } finally {
        direct.close();
      }
      await crashWindow(() => createMemorySqliteWorkflowStoreV1({ path: join(dir, 'workflow.db'), project }));
      await elicitation(() => createMemorySqliteWorkflowStoreV1({ path: join(dir, 'workflow-elicitation.db'), project }));
      const workflowPath = join(dir, 'workflow-transitions.db');
      await transitions(() => createMemorySqliteWorkflowStoreV1({ path: workflowPath, project }), (ref, entry) => {
        const db = new DatabaseSync(workflowPath);
        try {
          db.prepare('UPDATE memory_workflow_reservations SET entry = ? WHERE ref = ?').run(entry, ref);
        } finally {
          db.close();
        }
      });
    } finally {
      sqlite?.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Real Postgres backend: this half runs whenever CM_PG_URL is set; the
    // CI postgres lane guarantees it (tests/storage/postgres-memory-l5.spec.ts
    // enrols this suite there), so the row-19b case never skips in that lane.
    if (pgEnabled) {
      expect(pgEnabled).toBe(true);
      const host = await memoryPgHost();
      let kernel: Awaited<ReturnType<typeof createPostgresKernel>> | undefined;
      try {
        const { binding } = memoryHostComposed(host.options.driver, 'inv-l5', 'store-l5');
        kernel = await createPostgresKernel({ ...host.options, canonicalOwnership: { leaseMs: 30000 } });
        await kernel.bindNew(binding.maintainGrant);
        await kernel.bindNew(binding.memoryGrant);
        const { handle } = createMemoryNeutralHandle({ kernel, binding, driver: host.options.driver,
          schemaName: host.name, scope: binding.memoryGrant.scope });
        const fence = await handle.acquireFence(
          { scope: binding.memoryGrant.scope, store_id: 'store-l5', grant: binding.memoryGrant });
        const transact = (idempotencyKey: string, operation: (tx: NeutralModuleTransaction) => Promise<void>) =>
          handle.transact({ limits, idempotencyKey, grant: binding.memoryGrant, fence }, operation);
        const firstTrack = hash('track-first-pg');
        const written = keys.map((key, index) => index === 2
          ? neutralRecord(key, { record_key: key, ...witness(firstTrack) }, firstTrack)
          : neutralRecord(key, { record_key: key }, hash(`record-pg-${index}`)));
        await transact('l5-pg-write', async (tx) => { await tx.apply(neutralUnit(written)); });
        // Kernel snapshot read-backs (round 3 §3.4): one read per key, no
        // ordering assumption, no read-only transact.
        const bound = await kernel.bind(binding.memoryGrant);
        for (const [index, key] of keys.entries()) {
          const row = await bound.readRecord(key);
          expect(row?.bytes.data).toBe(written[index]!.value.data);
          expect(row?.contentHash).toBe(written[index]!.contentHash);
        }
        await trackRule(transact, (key) => bound.readRecord(key));
        // Direct storage path: the kernel record loop refuses the conflicting
        // rewrite of an existing record — idempotency-conflict.
        await bound.transact({ fence }, async (tx) => { await tx.apply(unit([directCreate])); });
        await expect(bound.transact({ fence }, async (tx) => tx.apply(unit([directConflict]))))
          .rejects.toMatchObject({ code: 'idempotency-conflict' });
        expect((await bound.readRecord(directKey))?.contentHash).toBe(directCreate.contentHash);
        await crashWindow(() => createMemoryPostgresWorkflowStoreV1({ driver: host.options.driver,
          schemaName: host.layout.projectionSchemas['engram-memory']!, project }));
        await elicitation(() => createMemoryPostgresWorkflowStoreV1({ driver: host.options.driver,
          schemaName: host.layout.projectionSchemas['engram-memory']!, project }));
        const schemaName = host.layout.projectionSchemas['engram-memory']!;
        await transitions(() => createMemoryPostgresWorkflowStoreV1({ driver: host.options.driver, schemaName, project }),
          async (ref, entry) => {
            await host.tx.run(false, (session) => session.execute({
              text: `UPDATE "${schemaName}".memory_workflow_reservations SET entry = $1 WHERE ref = $2`,
              values: [entry, ref],
            }));
          });
        // N2: the run-time-created workflow tables must not break the next
        // kernel open on the migrated projection schema.
        await host.open();
      } finally {
        await kernel?.ownership?.release();
        await host.close();
      }
    }
    // The case drives two real engines, the witness matrix and both workflow
    // stores; a loaded shared host in the sequential full-package lane exceeds
    // the vitest 5s default, so the budget is explicit (heavy-storage pattern).
  }, 60_000);

  it('a transact reads back its own apply, refuses a zero-apply run and returns contract receipts on both real backends', async () => {
    const limits = { maxAppends: 64, maxRecords: 64, maxEncodedBytes: 1048576 };
    const hash = (seed: string): string => `sha256:${seed.padEnd(64, '0').slice(0, 64)}`;
    const keyOf = (id: string): string => JSON.stringify(['memory-record-v1', id]);
    const record = (id: string, contentHash: string) => ({
      kind: 'record' as const, key: keyOf(id),
      value: { format: 'utf8' as const, data: JSON.stringify({ id }) }, contentHash,
    });
    const unit = (records: ReturnType<typeof record>[]) => ({ intentHash: hash('intent-sem'),
      guards: [], records, appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });
    const dir = mkdtempSync(join(tmpdir(), 'cm-l5-transact-'));
    let sqlite: ReturnType<typeof createMemorySqliteNeutralAssembly> | undefined;
    try {
      const fixture = openSemanticsSqlite(join(dir, 'memory.db'));
      const { binding } = fixture;
      sqlite = fixture.sqlite;
      const fence = await sqlite.handle.acquireFence(
        { scope: binding.memoryGrant.scope, store_id: 'store-l5-sem-sqlite', grant: binding.memoryGrant });
      const options = { limits, grant: binding.memoryGrant, fence };
      // Read-after-write inside one transact returns the new bytes.
      const seen = await sqlite.handle.transact({ ...options, idempotencyKey: 'sem-sqlite-write' },
        async (tx) => {
          const before = (await tx.readRecords('record', [keyOf('sem-1')]))[0] ?? null;
          await tx.apply(unit([record('sem-1', hash('sem-1'))]));
          const after = (await tx.readRecords('record', [keyOf('sem-1')]))[0] ?? null;
          return { before: before?.value.data ?? null, after: after?.value.data ?? null };
        });
      expect(seen.value).toEqual({ before: null, after: JSON.stringify({ id: 'sem-1' }) });
      // A zero-apply operation keeps the kernel refusal on both backends.
      await expect(sqlite.handle.transact(options, async () => 'done'))
        .rejects.toMatchObject({ code: 'invalid-schema' });
      // The receipt is the contract shape and the cursor grows across commits.
      const first = await sqlite.handle.transact({ ...options, idempotencyKey: 'sem-sqlite-a' },
        async (tx) => { await tx.apply(unit([record('sem-a', hash('sem-a'))])); });
      const second = await sqlite.handle.transact({ ...options, idempotencyKey: 'sem-sqlite-b' },
        async (tx) => { await tx.apply(unit([record('sem-b', hash('sem-b'))])); });
      expect(typeof first.receipt.commitId).toBe('string');
      expect(typeof first.receipt.journalCursor).toBe('string');
      expect(BigInt(second.receipt.journalCursor)).toBeGreaterThan(BigInt(first.receipt.journalCursor));
    } finally {
      sqlite?.close();
      rmSync(dir, { recursive: true, force: true });
    }
    if (pgEnabled) {
      const host = await memoryPgHost();
      let kernel: Awaited<ReturnType<typeof createPostgresKernel>> | undefined;
      try {
        const { binding } = memoryHostComposed(host.options.driver, 'inv-l5-sem', 'store-l5-sem');
        kernel = await createPostgresKernel({ ...host.options, canonicalOwnership: { leaseMs: 30000 } });
        await kernel.bindNew(binding.maintainGrant);
        await kernel.bindNew(binding.memoryGrant);
        const { handle } = createMemoryNeutralHandle({ kernel, binding, driver: host.options.driver,
          schemaName: host.name, scope: binding.memoryGrant.scope });
        const fence = await handle.acquireFence(
          { scope: binding.memoryGrant.scope, store_id: 'store-l5-sem', grant: binding.memoryGrant });
        const options = { limits, grant: binding.memoryGrant, fence };
        const seen = await handle.transact({ ...options, idempotencyKey: 'sem-pg-write' },
          async (tx) => {
            const before = (await tx.readRecords('record', [keyOf('sem-1')]))[0] ?? null;
            await tx.apply(unit([record('sem-1', hash('sem-1-pg'))]));
            const after = (await tx.readRecords('record', [keyOf('sem-1')]))[0] ?? null;
            return { before: before?.value.data ?? null, after: after?.value.data ?? null };
          });
        expect(seen.value).toEqual({ before: null, after: JSON.stringify({ id: 'sem-1' }) });
        await expect(handle.transact(options, async () => 'done'))
          .rejects.toMatchObject({ code: 'invalid-schema' });
        const first = await handle.transact({ ...options, idempotencyKey: 'sem-pg-a' },
          async (tx) => { await tx.apply(unit([record('sem-a', hash('sem-a-pg'))])); });
        const second = await handle.transact({ ...options, idempotencyKey: 'sem-pg-b' },
          async (tx) => { await tx.apply(unit([record('sem-b', hash('sem-b-pg'))])); });
        expect(typeof first.receipt.commitId).toBe('string');
        expect(typeof first.receipt.journalCursor).toBe('string');
        expect(BigInt(second.receipt.journalCursor)).toBeGreaterThan(BigInt(first.receipt.journalCursor));
      } finally {
        await kernel?.ownership?.release();
        await host.close();
      }
    }
  });

  it('the record-only SQLite port refuses unsupported aggregate and chain reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-l5-unsupported-reads-'));
    let close: (() => void) | undefined;
    try {
      const { sqlite, binding } = openSemanticsSqlite(join(dir, 'memory.db'));
      close = sqlite.close;
      const { handle } = sqlite;
      const grant = binding.memoryGrant;
      const fence = await handle.acquireFence({ scope: grant.scope, store_id: 'store-l5-sem-sqlite', grant });
      const options = { limits: { maxAppends: 64, maxRecords: 64, maxEncodedBytes: 1048576 }, grant, fence };
      const key = JSON.stringify(['memory-record-v1', 'unsupported-read']);
      const readInTransaction = <T,>(read: (tx: NeutralModuleTransaction) => Promise<T>) =>
        handle.transact(options, async (tx) => {
          const result = await read(tx);
          // A successful read must reach the assertion even on kernels that refuse zero-apply transactions.
          await tx.apply({ intentHash: DIGEST, guards: [], records: [], appends: [], updates: [],
            relationships: [], barriers: [], purgeIntents: [], indexWrites: [] });
          return result;
        });
      await expect.soft(readInTransaction((tx) => tx.readAggregate('aggregate', key)))
        .rejects.toMatchObject({ code: 'store-unavailable' });
      await expect.soft(readInTransaction((tx) => tx.readChain({ chain: 'memory-journal', limit: 1 })))
        .rejects.toMatchObject({ code: 'store-unavailable' });
      await expect.soft(handle.readAggregate('aggregate', key, grant))
        .rejects.toMatchObject({ code: 'store-unavailable' });
    } finally {
      close?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a refused zero-apply transact runs the operation exactly once and propagates the kernel refusal', async () => {
    const binding = assembleMemoryHostBinding({
      driver: { identity: { name: 'node-pg-owner', version: '8.16.3', artifactDigest: 'c'.repeat(64) },
        serverFloor: '17.0.0', pool: { transaction: async () => undefined } },
      maintainGrant: grantFor({ token: 'memory-maintain-stub', moduleId: 'engram-memory',
        scope: { tenantId: 'tenant-stub', workspaceId: 'workspace-stub' }, operations: ['read', 'maintain'] }),
      invocationId: 'inv-l5-stub', storeId: 'store-l5-stub',
    });
    const stubTx: MemoryKernelTransactionPort = {
      readAggregate: async () => null,
      readRecords: async () => [],
      readChain: async () => ({ records: [], nextCursor: undefined }),
      findIdempotency: async () => null,
      apply: async () => undefined,
    };
    let invocations = 0;
    const kernelPort: MemoryNeutralKernelPort = {
      ownership: { handle: { instanceId: 'instance-stub', storageEpoch: 'epoch-stub' },
        verify: async (): Promise<void> => undefined, release: async (): Promise<void> => undefined },
      provisionFence: async (): Promise<void> => undefined,
      bind: async () => ({
        transact: async (_options: unknown, operation: (tx: MemoryKernelTransactionPort) => Promise<unknown>) => {
          await operation(stubTx);
          throw new StorageInvalidCommandError('empty transaction');
        },
        readAggregate: async () => null,
        readCommitResult: async () => null,
        query: async () => ({ records: [] }),
      }),
    };
    const { handle } = createMemoryNeutralHandle({
      kernel: kernelPort, binding,
      driver: { transaction: async (): Promise<never> => { throw new Error('the stub kernel needs no host driver'); } },
      schemaName: 'main', scope: binding.memoryGrant.scope,
    });
    await expect(handle.transact({ limits: { maxAppends: 64, maxRecords: 64, maxEncodedBytes: 1048576 },
      grant: binding.memoryGrant, fence: { fenceId: 'fence-stub', epoch: 'epoch-stub' } }, async () => {
      invocations += 1;
      return 'done';
    })).rejects.toMatchObject({ code: 'invalid-schema' });
    expect(invocations).toBe(1);
  });
});
