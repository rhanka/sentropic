// engram-memory dreaming-local: local SQLite dreaming store (lot 3-S1a).
// Seam: durable scope-outbox-v1/fenced-writers-v1 activation (6A-S0b),
// memory-binding-v2 registration (6A-S1a) and SJ-9 surfaces are consumed
// only through the ports below. Absent ports degrade to deterministic-only
// local behavior; no remote call and no in-memory fallback state.
import { createHash } from 'node:crypto';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import type { RootScopedRuntime, ScopeGrant } from '../storage/root-facade.js';
import type { AtomicUnit } from '../storage/atomic.js';
import { StorageDeniedError, StorageInvalidCommandError } from '../storage/errors.js';
import { canonicalizeMemoryJcs, isCanonicalU64, memoryJcs } from './codec.js';
import { MEMORY_DREAMING_RECORD_KINDS, MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_LINEAGES } from './manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from './projection.js';
import { resolveMemoryCurrentFromAggregates, validateMemoryEffects } from './postgres.js';

export type DreamingTriggerKindV1 = (typeof MEMORY_DREAMING_TRIGGER_KINDS)[number];
export type DreamingRecordKindV1 = (typeof MEMORY_DREAMING_RECORD_KINDS)[keyof typeof MEMORY_DREAMING_RECORD_KINDS];
export type DreamingGateStateV1 = 'shadow_below_threshold' | 'threshold_met_eligible' | 'pending_independent_family';
export interface DreamingScopeV1 { readonly tenantId: string; readonly workspaceId: string }
export interface DreamingWatermarkRowV1 extends DreamingScopeV1 {
  readonly triggerKind: DreamingTriggerKindV1;
  readonly deterministicThroughCursor: string;
  readonly modelSynthesisThroughCursor: string;
}
export interface DreamingShadowGateStateV1 extends DreamingScopeV1 {
  readonly lineage: string; readonly targetDomain: string; readonly cohortKey: string; readonly gateState: DreamingGateStateV1;
}
export type DreamingRefusalCodeV1 = 'TRACK_CONTROLLED_IMMUTABLE' | 'REFUSED_PROPOSAL_EXTINCT' | 'SCOPE_MISMATCH';
export class DreamingLocalRefusalError extends Error {
  readonly code: DreamingRefusalCodeV1; readonly status: number;
  constructor(code: DreamingRefusalCodeV1, message: string, status = 403) {
    super(message); this.name = 'DreamingLocalRefusalError'; this.code = code; this.status = status;
  }
}
/** Seam port: model synthesis availability (llm-mesh; absent = D17 degraded). */
export interface DreamingLlmPortV1 { readonly modelSynthesisAvailable: boolean }
/** Seam port: durable scope-outbox-v1 segment append (6A-S0b), when present. */
export interface DreamingScopeOutboxPortV1 { appendOutboxSegment(segment: Readonly<Record<string, unknown>>): Promise<void> }
export interface DreamingExtinctionInputV1 {
  readonly targetDomain: string; readonly canonicalSubjectKey: string;
  readonly sortedCitationDigests: readonly string[]; readonly trackTemplateVersion: string;
}
export const DREAMING_LOCAL_QUIESCENCE_MS = 900_000 as const;
/** Local quiescence predicate: pure time math, zero timers, zero daemons. */
export const isDreamingLocalQuiescent = (nowMs: number, lastActivityMs: number): boolean =>
  Number.isFinite(nowMs) && Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= DREAMING_LOCAL_QUIESCENCE_MS;
/** sha256_jcs extinction marker over the refused proposal tuple (spec 1.4). */
export const dreamingExtinctionMarkerDigest = (input: DreamingExtinctionInputV1): string =>
  `sha256:${createHash('sha256').update(canonicalizeMemoryJcs({
    target_domain: input.targetDomain, canonical_subject_key: input.canonicalSubjectKey,
    sorted_citation_digests: [...input.sortedCitationDigests].sort(), track_template_version: input.trackTemplateVersion,
  }), 'utf8').digest('hex')}`;
const GATE_STATES: readonly DreamingGateStateV1[] = ['shadow_below_threshold', 'threshold_met_eligible', 'pending_independent_family'];
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
export interface DreamingLocalStore {
  readonly scope: DreamingScopeV1;
  readWatermark(scope: DreamingScopeV1, triggerKind: DreamingTriggerKindV1): Promise<DreamingWatermarkRowV1 | null>;
  advanceWatermark(scope: DreamingScopeV1, triggerKind: DreamingTriggerKindV1,
    cursors: { readonly deterministicThroughCursor?: string; readonly modelSynthesisThroughCursor?: string }): Promise<DreamingWatermarkRowV1>;
  readShadowGateState(scope: DreamingScopeV1, lineage: string, targetDomain: string, cohortKey: string): Promise<DreamingShadowGateStateV1 | null>;
  writeShadowGateState(scope: DreamingScopeV1,
    state: { readonly lineage: string; readonly targetDomain: string; readonly cohortKey: string; readonly gateState: DreamingGateStateV1 }): Promise<DreamingShadowGateStateV1>;
  putDreamingRecord(kind: DreamingRecordKindV1, id: string, value: Record<string, unknown>): Promise<void>;
  readDreamingRecord(kind: DreamingRecordKindV1, id: string): Promise<Record<string, unknown> | null>;
}
export interface DreamingLocalStoreOptions {
  readonly kernel: SqliteKernel; readonly grant: ScopeGrant<unknown>;
  readonly llm?: DreamingLlmPortV1; readonly outbox?: DreamingScopeOutboxPortV1;
}
const emptyUnit = (extra: Partial<AtomicUnit>): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [], ...extra });
const decodeValue = (value: { readonly format: string; readonly data: string }): Record<string, unknown> =>
  JSON.parse(value.format === 'base64' ? Buffer.from(value.data, 'base64').toString('utf8') : value.data) as Record<string, unknown>;

export const createDreamingLocalStore = (options: DreamingLocalStoreOptions): DreamingLocalStore => {
  if (options?.grant?.moduleId !== 'engram-memory') throw new StorageDeniedError('dreaming local store requires the engram-memory grant');
  const scope: DreamingScopeV1 = { tenantId: options.grant.scope.tenantId, workspaceId: options.grant.scope.workspaceId };
  if (!scope.tenantId || !scope.workspaceId) throw new StorageInvalidCommandError('dreaming scope requires tenant and workspace');
  const bound = options.kernel.bindNew(options.grant) as RootScopedRuntime;
  const assertScope = (candidate: DreamingScopeV1): void => {
    if (candidate?.tenantId !== scope.tenantId || candidate?.workspaceId !== scope.workspaceId) {
      throw new DreamingLocalRefusalError('SCOPE_MISMATCH', 'dreaming operation is bound to its tenant and workspace scope');
    }
  };
  const watermarkKey = (triggerKind: DreamingTriggerKindV1): string => {
    const key = JSON.stringify(['dreaming-watermark-v1', triggerKind]);
    if (!parseDreamingAggregateKey(key)) throw new StorageInvalidCommandError(`unregistered dreaming trigger kind: ${triggerKind}`);
    return key;
  };
  const readAggregate = async (key: string): Promise<Record<string, unknown> | null> => {
    const found = await bound.readAggregate(key);
    return found ? decodeValue(found.value) : null;
  };
  const writeAggregate = async (key: string, value: Record<string, unknown>): Promise<void> => {
    await bound.transact({}, async (tx) => {
      const current = await tx.readAggregate(key);
      const unit = emptyUnit({ updates: [{ key, version: (current?.version ?? 0) + 1, value: memoryJcs(value) }] });
      await validateMemoryEffects(unit, resolveMemoryCurrentFromAggregates(async (k) => tx.readAggregate(k)));
      await tx.apply(unit);
    });
  };
  const readWatermark: DreamingLocalStore['readWatermark'] = async (candidate, triggerKind) => {
    assertScope(candidate);
    const value = await readAggregate(watermarkKey(triggerKind));
    return value ? { ...scope, triggerKind,
      deterministicThroughCursor: String(value['deterministic_through_cursor'] ?? '0'),
      modelSynthesisThroughCursor: String(value['model_synthesis_through_cursor'] ?? '0') } : null;
  };
  const advanceWatermark: DreamingLocalStore['advanceWatermark'] = async (candidate, triggerKind, cursors) => {
    assertScope(candidate);
    for (const cursor of [cursors.deterministicThroughCursor, cursors.modelSynthesisThroughCursor]) {
      if (cursor !== undefined && !isCanonicalU64(cursor)) throw new StorageInvalidCommandError('dreaming watermark cursor must be a canonical u64');
    }
    const current = await readWatermark(scope, triggerKind);
    const deterministic = cursors.deterministicThroughCursor ?? current?.deterministicThroughCursor ?? '0';
    const model = options.llm?.modelSynthesisAvailable
      ? cursors.modelSynthesisThroughCursor ?? current?.modelSynthesisThroughCursor ?? '0' : current?.modelSynthesisThroughCursor ?? '0';
    if (BigInt(deterministic) < BigInt(current?.deterministicThroughCursor ?? '0')
      || BigInt(model) < BigInt(current?.modelSynthesisThroughCursor ?? '0')) {
      throw new StorageInvalidCommandError('dreaming watermark cursor must not regress');
    }
    await writeAggregate(watermarkKey(triggerKind), { deterministic_through_cursor: deterministic, model_synthesis_through_cursor: model });
    await options.outbox?.appendOutboxSegment({ kind: 'dreaming-watermark', triggerKind, deterministicThroughCursor: deterministic, modelSynthesisThroughCursor: model });
    return { ...scope, triggerKind, deterministicThroughCursor: deterministic, modelSynthesisThroughCursor: model };
  };
  const gateKey = (lineage: string, targetDomain: string, cohortKey: string): string => {
    const key = JSON.stringify(['dreaming-shadow-gate-v1', lineage, targetDomain, cohortKey]);
    if (!parseDreamingAggregateKey(key)) throw new StorageInvalidCommandError('unregistered dreaming shadow gate key');
    return key;
  };
  const recordKey = (kind: DreamingRecordKindV1, id: string): string => {
    const family = Object.entries(MEMORY_DREAMING_RECORD_KINDS).find(([, k]) => k === kind)?.[0];
    if (!family || !id) throw new StorageInvalidCommandError(`unknown dreaming record kind: ${kind}`);
    const key = JSON.stringify([family, id]);
    if (!parseDreamingRecordKey(key)) throw new StorageInvalidCommandError(`malformed dreaming record key for kind: ${kind}`);
    return key;
  };
  const readShadowGateState: DreamingLocalStore['readShadowGateState'] = async (candidate, lineage, targetDomain, cohortKey) => {
    assertScope(candidate);
    const value = await readAggregate(gateKey(lineage, targetDomain, cohortKey));
    return value ? { ...scope, lineage, targetDomain, cohortKey, gateState: String(value['gate_state']) as DreamingGateStateV1 } : null;
  };
  const writeShadowGateState: DreamingLocalStore['writeShadowGateState'] = async (candidate, state) => {
    assertScope(candidate);
    if (!(MEMORY_LINEAGES as readonly string[]).includes(state.lineage)) throw new StorageInvalidCommandError(`unknown dreaming lineage: ${state.lineage}`);
    if (!GATE_STATES.includes(state.gateState)) throw new StorageInvalidCommandError(`unknown dreaming gate state: ${state.gateState}`);
    await writeAggregate(gateKey(state.lineage, state.targetDomain, state.cohortKey), { gate_state: state.gateState });
    return { ...scope, ...state };
  };
  const putDreamingRecord: DreamingLocalStore['putDreamingRecord'] = async (kind, id, value) => {
    const key = recordKey(kind, id);
    const data = canonicalizeMemoryJcs(value);
    const contentHash = sha256Hex(data);
    await bound.transact({}, async (tx) => {
      const existing = await tx.readRecord(key);
      if (existing) {
        if (existing.bytes.data === data && existing.contentHash === contentHash) return;
        if (decodeValue(existing.bytes)['trackControlled'] === true) {
          throw new DreamingLocalRefusalError('TRACK_CONTROLLED_IMMUTABLE', 'track-controlled dreaming record is immutable (Point 6A)');
        }
        throw new StorageInvalidCommandError('dreaming record representations are immutable');
      }
      const unit = emptyUnit({ records: [{ key, bytes: { format: 'utf8', data }, contentHash }] });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
    });
  };
  const readDreamingRecord: DreamingLocalStore['readDreamingRecord'] = async (kind, id) => {
    const found = await bound.readRecord(recordKey(kind, id));
    return found ? decodeValue(found.bytes) : null;
  };
  return Object.freeze({ scope, readWatermark, advanceWatermark, readShadowGateState, writeShadowGateState, putDreamingRecord, readDreamingRecord });
};
