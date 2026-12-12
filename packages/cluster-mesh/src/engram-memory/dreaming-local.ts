// engram-memory dreaming-local: local SQLite dreaming store (lot 3-S1a).
// Seam: durable scope-outbox-v1/fenced-writers-v1 activation (6A-S0b),
// memory-binding-v2 registration (6A-S1a) and SJ-9 surfaces are consumed
// only through the types below. Absent ports degrade to deterministic-only
// local behavior; no remote call and no in-memory fallback state.
//
// Write discipline: one kernel transaction per logical operation. Every
// effect of that operation — aggregate update, record write, outbox segment
// and pass receipt — travels in the same AtomicUnit, so a crash cannot leave
// a committed row without its segment and a redelivery has one identity to
// deduplicate on.
import { createHash, randomUUID } from 'node:crypto';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import type { KernelTransaction } from '../storage/scope-runtime.js';
import type { ScopeGrant } from '../storage/authority.js';
import type { AtomicUnit } from '../storage/atomic.js';
import { StorageCasConflictError, StorageDeniedError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import { isDecimalCounter, validateGrantLifetime } from '../storage/contracts.js';
import { canonicalizeMemoryJcs, isCanonicalU64, memoryJcs } from './codec.js';
import { MEMORY_DREAMING_RECORD_KINDS, MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_LINEAGES } from './manifest.js';
import { parseDreamingAggregateKey, parseDreamingRecordKey } from './projection.js';
import { validateMemoryEffects } from './effects-validation.js';
import { assertDreamingRecordValue } from './dreaming-records.js';
import { MEMORY_STORAGE_LIMITS } from './limits.js';
import type { DreamingQueryReader } from './dreaming-queries.js';

export type DreamingTriggerKindV1 = (typeof MEMORY_DREAMING_TRIGGER_KINDS)[number];
export type DreamingRecordKindV1 = string;
export type DreamingGateStateV1 = 'shadow_below_threshold' | 'threshold_met_eligible' | 'pending_independent_family';
export interface DreamingScopeV1 { readonly tenantId: string; readonly workspaceId: string }
export interface DreamingWatermarkRowV1 extends DreamingScopeV1 {
  readonly triggerKind: string;
  readonly deterministicThroughCursor: string;
  readonly modelSynthesisThroughCursor: string;
  /** D17/D23: llm-mesh is absent, only deterministic boosts were produced. */
  readonly degradedDeterministicOnly: boolean;
}
export interface DreamingShadowGateStateV1 extends DreamingScopeV1 {
  readonly lineage: string; readonly targetDomain: string; readonly cohortKey: string; readonly gateState: DreamingGateStateV1;
}
export type DreamingRefusalCodeV1 = 'TRACK_CONTROLLED_IMMUTABLE' | 'REFUSED_PROPOSAL_EXTINCT';
/** Frozen refusal taxonomy: a Track refusal is a refusal, a scope breach is a denial. */
export class DreamingRefusal extends Error {
  readonly code: DreamingRefusalCodeV1; readonly status: number;
  constructor(code: DreamingRefusalCodeV1, message: string, status = 403) {
    super(message); this.name = 'DreamingRefusal'; this.code = code; this.status = status;
  }
}
/** Seam port: model synthesis availability (llm-mesh; absent = D17 degraded). */
export interface DreamingLlmPortV1 { readonly modelSynthesisAvailable: boolean }
/**
 * One frozen publication request handed to the outbox port: the batch the
 * operation publishes, carried as canonical JCS bytes so a reader can
 * reconstruct it, plus the identity the frozen segment key addresses.
 */
export interface DreamingOutboxBatchV1 {
  readonly throughCursor: string;
  readonly batchDigest: string;
  readonly canonicalBatchBytes: string;
}
/**
 * Seam port: durable scope-outbox-v1 batch publication (6A-S0b). A port is
 * admitted only when it declares that profile: `segmentRecord` contributes
 * the batch record to the caller's own atomic unit, so the batch and the
 * watermark that publishes it commit together or not at all, and its key is
 * the frozen [memory-outbox-v1, through_cursor, batch_digest] tuple.
 */
export interface DreamingScopeOutboxPortV1 {
  readonly profile: 'scope-outbox-v1';
  segmentKey(throughCursor: string, batchDigest: string): string;
  segmentRecord(batch: DreamingOutboxBatchV1): AtomicUnit['records'][number];
}
export interface DreamingExtinctionInputV1 {
  readonly targetDomain: string; readonly canonicalSubjectKey: string;
  readonly sortedCitationDigests: readonly string[]; readonly trackTemplateVersion: string;
}
export interface DreamingPassTupleV1 {
  readonly tenantId: string; readonly workspaceId: string; readonly moduleId: string;
  readonly triggerKind: string; readonly canonicalWindowId: string;
  readonly fromJournalCursor: string; readonly throughJournalCursor: string; readonly policyDigest: string;
}
export interface DreamingPassReceiptV1 extends DreamingPassTupleV1 {
  readonly passIdempotencyKey: string; readonly batchDigest: string; readonly outboxSegmentKey: string;
  readonly receiptDigest: string;
}
/** A pass that settled a receipt: `synthesised` is true only for the writer. */
export interface DreamingPassOutcomeV1 extends DreamingPassReceiptV1 {
  readonly kind: 'receipt';
  readonly synthesised: boolean;
}
/**
 * A pass with zero model calls: deterministic work only. The model cursor is
 * preserved, so no pass receipt exists to deduplicate on. `degraded` reports
 * whether the model port itself was unavailable (D17).
 */
export interface DreamingDeterministicPassV1 extends DreamingScopeV1 {
  readonly kind: 'deterministic_only';
  readonly passIdempotencyKey: string;
  readonly triggerKind: string;
  readonly deterministicThroughCursor: string;
  readonly modelSynthesisThroughCursor: string;
  readonly degradedDeterministicOnly: boolean;
  /** R4-M2: the stage is complete only at the tuple's through cursor. */
  readonly deterministicComplete: boolean;
}
export type DreamingPassResultV1 = DreamingPassOutcomeV1 | DreamingDeterministicPassV1;
export type DreamingPassRefusalCodeV1 = 'PASS_IN_FLIGHT' | 'PASS_EFFECT_UNKNOWN' | 'PASS_OWNERSHIP_LOST';
/**
 * A live reservation excludes other owners. Recovery after a possible model
 * effect requires an idempotent adapter in the original effect domain.
 */
export class DreamingPassRefusal extends Error {
  readonly code: DreamingPassRefusalCodeV1; readonly status = 409;
  constructor(code: DreamingPassRefusalCodeV1, message: string) {
    super(message); this.name = 'DreamingPassRefusal'; this.code = code;
  }
}
export const DREAMING_PASS_RESERVATION_LEASE_MS = 60_000 as const;
/**
 * D10 mandate: a dreaming pass executes on the local plane only. The
 * admission context carries the quiescence clock the scheduler seam owns, so
 * the runner refuses a non-quiescent scope instead of trusting arithmetic.
 */
export interface DreamingPassAdmissionV1 {
  readonly plane: 'local';
  readonly nowMs: number;
  readonly lastActivityMs: number;
  readonly reservationLeaseMs?: number;
}
/** The frozen attestation request: exactly what execution would run. */
export interface DreamingAdmissionAttestationInputV1 {
  readonly passIdempotencyKey: string;
  readonly tuple: DreamingPassTupleV1;
  readonly admission: DreamingPassAdmissionV1;
}
/**
 * M3 authoritative admission provenance: the scheduler/host seam (the
 * unmerged 3-H1 trigger client and WD-2 scheduler sit behind this port).
 * The authority is bound once at store creation by trusted host wiring and
 * attests the frozen admission projection; caller-supplied clocks are
 * claims to be attested, never proof. Anything but an explicit `true`
 * refuses execution, and no authority bound fails closed — a settled
 * receipt replay performs no execution and needs no attestation.
 */
export interface DreamingAdmissionAuthorityV1 {
  attest(input: DreamingAdmissionAttestationInputV1): Promise<boolean>;
}
/** Frozen input of one execution stage: the canonical pass key and its tuple. */
export interface DreamingExecutionInputV1 {
  readonly passIdempotencyKey: string;
  readonly tuple: DreamingPassTupleV1;
}
/**
 * D23/D17 deterministic execution port: the pass runs its deterministic work
 * through this typed seam and advances the cursor only to the point the port
 * reports, so a pass never claims work it did not perform.
 *
 * R4-M3 contract, declared here because the store relies on it: `process`
 * MUST be idempotent for a given execution input (same pass key and tuple) —
 * re-execution after an interruption or an incomplete report replays the
 * same slice and must be safe to repeat; it MUST NOT perform model calls or
 * other external effects (all durable effects of the stage commit through
 * the store's own watermark transaction); and it reports the cumulative
 * cursor it has processed within the pass window. The store snapshots the
 * bound process at creation, owns the pass durably before invoking it, and
 * releases ownership when the stage fails or stops short (resumption).
 */
export interface DreamingDeterministicPortV1 {
  process(input: DreamingExecutionInputV1): Promise<{ readonly throughCursor: string }>;
}
/**
 * Model-synthesis adapter. `idempotentOnRecovery` is an adapter-level
 * capability and `idempotencyDomain` names the external effect domain it
 * deduplicates in: only a replacement adapter that declares the capability
 * *and* shares the interrupted adapter's domain may re-execute, because the
 * previous external effect is otherwise unknown (B1/N1).
 */
export interface DreamingSynthesisAdapterV1 {
  readonly idempotentOnRecovery: boolean;
  readonly idempotencyDomain: string;
  /**
   * R4-M1: returns the actual synthesis batch as canonical JCS bytes plus
   * their sha256 digest. The store verifies sha256(canonicalBatchBytes)
   * equals batchDigest before publishing, so the durable outbox segment
   * carries reconstructable synthesis output, never a descriptor restating
   * the segment identity.
   */
  synthesise(input: DreamingExecutionInputV1): Promise<{ readonly batchDigest: string;
    readonly canonicalBatchBytes: string }>;
}
export const DREAMING_LOCAL_QUIESCENCE_MS = 900_000 as const;
/** Bounded attempt budget for one dreaming transaction: five attempts in all,
 * retries included, so the name and the loop agree. */
const DREAMING_TRANSACTION_ATTEMPTS = 5 as const;
/** Local quiescence predicate: pure time math, zero timers, zero daemons. */
export const isDreamingLocalQuiescent = (nowMs: number, lastActivityMs: number): boolean =>
  Number.isFinite(nowMs) && Number.isFinite(lastActivityMs) && nowMs - lastActivityMs >= DREAMING_LOCAL_QUIESCENCE_MS;
const GATE_STATES: readonly DreamingGateStateV1[] = ['shadow_below_threshold', 'threshold_met_eligible', 'pending_independent_family'];
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const PASS_KEY_RE = /^idem:dream:v1:[0-9a-f]{64}$/;
/** The index digest stays constant when a reservation changes ownership or phase. */
const RESERVATION_DIGEST = 'dreaming-pass-reservation-v1';
/** Persisted phase, token, expiry, effect domain and recovery capability. */
const RESERVATION_HASH_RE = /^(pre-effect:v2|effect-possible:v2|held:v1):(sha256:[0-9a-f]{64}):([0-9]{1,15}):(sha256:[0-9a-f]{64}):([01])$/;
const RELEASED_HASH_RE = /^released:v([12]):sha256:[0-9a-f]{64}$/;
/** The reservation entry persists a 15-digit millisecond expiry: a wider one
 * could never be read back, so it is refused before the reservation exists. */
const MAX_RESERVATION_EXPIRY_MS = 999_999_999_999_999;
/** A stable external-effect domain name, never a free-form label. */
const EFFECT_DOMAIN_RE = /^[a-z0-9][a-z0-9:._/-]{0,127}$/;
const sha256Hex = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
/** sha256_jcs extinction marker over the refused proposal tuple (spec 1.4). */
export const dreamingExtinctionMarkerDigest = (input: DreamingExtinctionInputV1): string =>
  `sha256:${sha256Hex(canonicalizeMemoryJcs({
    target_domain: input.targetDomain, canonical_subject_key: input.canonicalSubjectKey,
    sorted_citation_digests: [...input.sortedCitationDigests].sort(), track_template_version: input.trackTemplateVersion,
  }))}`;
/** Frozen scope-outbox-v1 segment key: ["memory-outbox-v1", through_cursor, batch_digest]. */
export const dreamingOutboxSegmentKey = (throughCursor: string, batchDigest: string): string => {
  if (!isCanonicalU64(throughCursor)) throw new StorageInvalidCommandError('dreaming outbox segment requires a canonical u64 cursor');
  if (!DIGEST_RE.test(batchDigest)) throw new StorageInvalidCommandError('dreaming outbox segment requires a sha256 batch digest');
  return JSON.stringify(['memory-outbox-v1', throughCursor, batchDigest]);
};
/**
 * The durable batch record for one frozen segment identity (M2/N4). Bytes
 * derive from the identity *and* from the published batch, so a redelivered
 * (cursor, digest) segment is byte-identical and the outbox reader can
 * reconstruct the batch it addresses instead of only its identity.
 */
export const dreamingOutboxSegmentRecord = (batch: DreamingOutboxBatchV1): AtomicUnit['records'][number] => {
  const key = dreamingOutboxSegmentKey(batch.throughCursor, batch.batchDigest);
  const data = canonicalizeMemoryJcs({ segment_key: key, through_cursor: batch.throughCursor,
    batch_digest: batch.batchDigest, batch: JSON.parse(batch.canonicalBatchBytes) as unknown });
  return { key, bytes: { format: 'utf8', data }, contentHash: sha256Hex(data) };
};
/** The canonical publication request for one (cursor, digest) batch. */
const outboxBatch = (throughCursor: string, batchDigest: string, payload: unknown): DreamingOutboxBatchV1 =>
  Object.freeze({ throughCursor, batchDigest, canonicalBatchBytes: canonicalizeMemoryJcs(payload) });
/**
 * The one segment gate (M2/N4), run on the bind probe and on every emission:
 * the record must answer to the frozen [memory-outbox-v1, through_cursor,
 * batch_digest] identity the store asked for, and it must carry exactly the
 * batch bytes of that request. A port that publishes a different, empty or
 * unreachable batch is refused before its unit can commit.
 */
const assertOutboxSegment = (port: DreamingScopeOutboxPortV1,
  record: AtomicUnit['records'][number] | undefined,
  batch: DreamingOutboxBatchV1): AtomicUnit['records'][number] => {
  const expectedKey = dreamingOutboxSegmentKey(batch.throughCursor, batch.batchDigest);
  if (port.segmentKey(batch.throughCursor, batch.batchDigest) !== expectedKey) {
    throw new StorageInvalidCommandError('dreaming outbox segment key does not follow the frozen outbox tuple');
  }
  if (record?.key !== expectedKey) {
    throw new StorageInvalidCommandError('dreaming outbox segment record disagrees with its segment key');
  }
  if (record.bytes?.format !== 'utf8' || typeof record.bytes.data !== 'string'
    || record.contentHash !== sha256Hex(record.bytes.data)) {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry its own content hash');
  }
  let decoded: Record<string, unknown>;
  try {
    decoded = decodeValue(record.bytes);
  } catch {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry JSON bytes');
  }
  if (decoded['segment_key'] !== expectedKey || decoded['through_cursor'] !== batch.throughCursor
    || decoded['batch_digest'] !== batch.batchDigest) {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not match the batch it publishes');
  }
  // R4-M4: the envelope is closed and canonical, not only its nested payload.
  // Exactly the four frozen fields, and the stored bytes must be their
  // canonical JCS form byte for byte — equivalent payloads under different
  // envelope formatting or with additional fields cannot pass under the same
  // immutable segment key, so redelivery is byte-identical.
  const fields = Object.keys(decoded).sort();
  if (fields.length !== 4 || fields[0] !== 'batch' || fields[1] !== 'batch_digest'
    || fields[2] !== 'segment_key' || fields[3] !== 'through_cursor') {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry the closed canonical segment envelope');
  }
  let canonicalEnvelope: string;
  try {
    canonicalEnvelope = canonicalizeMemoryJcs(decoded);
  } catch {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry the closed canonical segment envelope');
  }
  if (canonicalEnvelope !== record.bytes.data) {
    throw new StorageInvalidCommandError('dreaming outbox segment record is not byte-identical to the closed canonical segment envelope');
  }
  let published: string;
  try {
    published = canonicalizeMemoryJcs(decoded['batch']);
  } catch {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry the published batch');
  }
  if (published !== batch.canonicalBatchBytes) {
    throw new StorageInvalidCommandError('dreaming outbox segment record does not carry the published batch bytes');
  }
  return record;
};
const DREAMING_OUTBOX_PORT: DreamingScopeOutboxPortV1 = Object.freeze({
  profile: 'scope-outbox-v1', segmentKey: dreamingOutboxSegmentKey, segmentRecord: dreamingOutboxSegmentRecord });
/**
 * Outbox capability check at bind: a port that cannot name the profile it
 * publishes under, or whose batch record does not carry the batch it is
 * given, is refused here instead of publishing an unreachable batch. The probe
 * runs the same gate as every emission, so bind admits nothing weaker.
 */
/**
 * The deterministic port is snapshotted at bind (R4-M3), like the adapter at
 * entry: replacing `process` on the caller's object after creation cannot
 * redirect the stage that runs under a reservation.
 */
const bindDeterministicPort = (candidate: DreamingDeterministicPortV1 | undefined):
  DreamingDeterministicPortV1 | undefined => {
  if (candidate === undefined) return undefined;
  if (typeof candidate.process !== 'function') {
    throw new StorageInvalidCommandError('dreaming deterministic port requires a process function');
  }
  const { process } = candidate;
  return Object.freeze({ process: (input: DreamingExecutionInputV1) => process.call(candidate, input) });
};
/** The admission authority is snapshotted at bind (M3), like every seam. */
const bindAdmissionAuthority = (candidate: DreamingAdmissionAuthorityV1 | undefined):
  DreamingAdmissionAuthorityV1 | undefined => {
  if (candidate === undefined) return undefined;
  if (typeof candidate.attest !== 'function') {
    throw new StorageInvalidCommandError('dreaming admission authority requires an attest function');
  }
  const { attest } = candidate;
  return Object.freeze({ attest: (input: DreamingAdmissionAttestationInputV1) => attest.call(candidate, input) });
};
const assertDreamingOutboxPort = (candidate: DreamingScopeOutboxPortV1 | undefined): DreamingScopeOutboxPortV1 => {
  if (candidate === undefined) return DREAMING_OUTBOX_PORT;
  if (candidate.profile !== 'scope-outbox-v1') {
    throw new StorageInvalidCommandError('dreaming outbox port does not declare the scope-outbox-v1 profile');
  }
  for (const member of ['segmentKey', 'segmentRecord'] as const) {
    if (typeof candidate[member] !== 'function') {
      throw new StorageInvalidCommandError(`dreaming outbox port does not implement ${member}`);
    }
  }
  const probe = outboxBatch('0', `sha256:${'0'.repeat(64)}`, { probe: 'scope-outbox-v1' });
  assertOutboxSegment(candidate, candidate.segmentRecord(probe), probe);
  return candidate;
};
/** Layer 1 idempotency key: one pass, one identity (spec section 1.4). */
export const dreamingPassIdempotencyKey = (input: DreamingPassTupleV1): string =>
  `idem:dream:v1:${sha256Hex(canonicalizeMemoryJcs({
    tenant_id: input.tenantId, workspace_id: input.workspaceId, module_id: input.moduleId,
    trigger_kind: input.triggerKind, canonical_window_id: input.canonicalWindowId,
    from_journal_cursor: input.fromJournalCursor, through_journal_cursor: input.throughJournalCursor,
    policy_digest: input.policyDigest,
  }))}`;
export interface DreamingStageProposalV1 extends DreamingExtinctionInputV1 {
  readonly proposalId: string; readonly trackControlled?: boolean; readonly [field: string]: unknown;
}
export interface DreamingLocalStore extends DreamingQueryReader {
  readonly scope: DreamingScopeV1;
  readWatermark(scope: DreamingScopeV1, triggerKind: string): Promise<DreamingWatermarkRowV1 | null>;
  advanceWatermark(scope: DreamingScopeV1, triggerKind: string,
    cursors: { readonly deterministicThroughCursor?: string; readonly modelSynthesisThroughCursor?: string }): Promise<DreamingWatermarkRowV1>;
  readShadowGateState(scope: DreamingScopeV1, lineage: string, targetDomain: string, cohortKey: string): Promise<DreamingShadowGateStateV1 | null>;
  writeShadowGateState(scope: DreamingScopeV1,
    state: { readonly lineage: string; readonly targetDomain: string; readonly cohortKey: string; readonly gateState: DreamingGateStateV1 }): Promise<DreamingShadowGateStateV1>;
  putDreamingRecord(kind: DreamingRecordKindV1, id: string, value: Record<string, unknown>): Promise<void>;
  readDreamingRecord(kind: DreamingRecordKindV1, id: string): Promise<Record<string, unknown> | null>;
  listRecallBoosts(ids: readonly string[]): Promise<readonly Record<string, unknown>[]>;
  recordRefusalExtinction(input: DreamingExtinctionInputV1): Promise<string>;
  findRefusalExtinction(extinctionMarkerDigest: string): Promise<Record<string, unknown> | null>;
  stageProposal(proposal: DreamingStageProposalV1): Promise<void>;
  findPassReceipt(passIdempotencyKey: string): Promise<DreamingPassReceiptV1 | null>;
  runPass(input: DreamingPassTupleV1, admission: DreamingPassAdmissionV1,
    adapter?: DreamingSynthesisAdapterV1): Promise<DreamingPassResultV1>;
}
export interface DreamingLocalStoreOptions {
  readonly kernel: SqliteKernel; readonly grant: ScopeGrant<unknown>;
  readonly llm?: DreamingLlmPortV1; readonly outbox?: DreamingScopeOutboxPortV1;
  /** D23 deterministic stage: absent = no deterministic execution path. */
  readonly deterministic?: DreamingDeterministicPortV1;
  /** M3: scheduler-owned admission attestation, bound once at creation. */
  readonly admissionAuthority?: DreamingAdmissionAuthorityV1;
}
const emptyUnit = (extra: Partial<AtomicUnit>): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [], ...extra });
const decodeValue = (value: { readonly format: string; readonly data: string }): Record<string, unknown> =>
  JSON.parse(value.format === 'base64' ? Buffer.from(value.data, 'base64').toString('utf8') : value.data) as Record<string, unknown>;

/**
 * The scoped-runtime surface this store consumes, checked at bind time.
 * `SqliteKernel.bindNew` is declared to return `unknown`, so the binding is
 * admitted through a capability guard instead of a cast to a facade type:
 * a kernel that does not expose the surface refuses here, at bind.
 */
export interface DreamingBoundRuntime {
  transact<T>(options: Readonly<Record<string, unknown>>, operation: (tx: KernelTransaction) => Promise<T>): Promise<{ readonly value: T }>;
  readAggregate(key: string): Promise<{ readonly version: number; readonly value: { readonly format: string; readonly data: string } } | null>;
  readRecord(key: string): Promise<{ readonly bytes: { readonly format: string; readonly data: string }; readonly contentHash: string } | null>;
  indexGet(key: string): Promise<{ readonly digest: string; readonly resultIds: readonly string[]; readonly resultHash: string | null } | null>;
}
const asDreamingBoundRuntime = (candidate: unknown): DreamingBoundRuntime => {
  const required = ['transact', 'readAggregate', 'readRecord', 'indexGet'] as const;
  if (typeof candidate !== 'object' || candidate === null
    || required.some((name) => typeof (candidate as Readonly<Record<string, unknown>>)[name] !== 'function')) {
    throw new StorageInvalidCommandError('dreaming kernel binding does not expose the scoped runtime surface');
  }
  return candidate as DreamingBoundRuntime;
};

/**
 * Grant gate before binding (Point 6A mechanicality): the store stages and
 * extinguishes, so it needs write *and* maintain, a pinned authority and
 * policy revision, and a bounded lifetime. A read-only grant is refused
 * here instead of at the first write.
 */
const assertDreamingGrant = (grant: ScopeGrant<unknown> | undefined): ScopeGrant<unknown> => {
  if (grant?.moduleId !== 'engram-memory') throw new StorageDeniedError('dreaming local store requires the engram-memory grant');
  const operations = grant.operations as readonly string[];
  for (const required of ['read', 'write', 'maintain']) {
    if (!operations.includes(required)) {
      throw new StorageDeniedError(`dreaming local store requires the ${required} operation`);
    }
  }
  for (const field of ['authorityRevision', 'policyRevision'] as const) {
    // A revision is a decimal counter (the canonical grant shape), not any
    // non-empty string: an unpinned or opaque revision cannot fence a write.
    if (!isDecimalCounter(grant[field])) {
      throw new StorageDeniedError(`dreaming local store requires a decimal ${field}`);
    }
  }
  if (grant.lifetime?.kind === 'invocation'
    && (typeof grant.lifetime.invocationId !== 'string' || grant.lifetime.invocationId.length === 0)) {
    throw new StorageDeniedError('dreaming invocation grant requires an invocation id');
  }
  // The lifetime allowlist and its payload shape are the canonical ones, so an
  // unknown kind or a lease without an expiry never binds.
  const lifetime = validateGrantLifetime(grant.lifetime);
  if (!lifetime.ok) {
    throw new StorageDeniedError('dreaming local store requires an invocation or lease lifetime');
  }
  return grant;
};

/**
 * A callback that observed state and hands it back without committing: the
 * kernel refuses a transaction that applies nothing, so an observation — a
 * settled receipt (N3) or a bounded multi-record list read (N9) — leaves the
 * transaction through this typed signal. The carried value is returned and
 * nothing commits.
 */
class DreamingObservationSignal<T> extends Error {
  readonly value: T;
  constructor(value: T) {
    super('dreaming callback observed state without committing');
    this.name = 'DreamingObservationSignal';
    this.value = value;
  }
}

export const createDreamingLocalStore = (options: DreamingLocalStoreOptions): DreamingLocalStore => {
  const grant = assertDreamingGrant(options?.grant);
  const scope: DreamingScopeV1 = { tenantId: grant.scope.tenantId, workspaceId: grant.scope.workspaceId };
  if (!scope.tenantId || !scope.workspaceId) throw new StorageInvalidCommandError('dreaming scope requires tenant and workspace');
  const bound = asDreamingBoundRuntime(options.kernel.bindNew(grant));
  /** The outbox capability is admitted once, at bind, never per pass. */
  const outbox = assertDreamingOutboxPort(options?.outbox);
  /** The deterministic port is admitted and snapshotted once, at bind. */
  const deterministic = bindDeterministicPort(options?.deterministic);
  /** The admission authority is admitted and snapshotted once, at bind. */
  const admissionAuthority = bindAdmissionAuthority(options?.admissionAuthority);
  /** This store's reservation owner identity: two bindings never share one. */
  const ownerId = randomUUID();
  const assertScope = (candidate: DreamingScopeV1): void => {
    if (candidate?.tenantId !== scope.tenantId || candidate?.workspaceId !== scope.workspaceId) {
      throw new StorageDeniedError('dreaming operation is bound to its tenant and workspace scope');
    }
  };
  /** Caller-supplied trigger kind, validated as input, never as own output. */
  const watermarkKey = (triggerKind: unknown): string => {
    if (typeof triggerKind !== 'string' || !(MEMORY_DREAMING_TRIGGER_KINDS as readonly string[]).includes(triggerKind)) {
      throw new StorageInvalidCommandError(`unregistered dreaming trigger kind: ${String(triggerKind)}`);
    }
    const key = JSON.stringify(['dreaming-watermark-v1', triggerKind]);
    if (!parseDreamingAggregateKey(key)) throw new StorageInvalidCommandError(`unregistered dreaming trigger kind: ${triggerKind}`);
    return key;
  };
  const gateKey = (lineage: string, targetDomain: string, cohortKey: string): string => {
    const key = JSON.stringify(['dreaming-shadow-gate-v1', lineage, targetDomain, cohortKey]);
    if (!parseDreamingAggregateKey(key)) throw new StorageInvalidCommandError('unregistered dreaming shadow gate key');
    return key;
  };
  const recordKey = (kind: DreamingRecordKindV1, id: string): string => {
    const family = Object.keys(MEMORY_DREAMING_RECORD_KINDS).find((name) => MEMORY_DREAMING_RECORD_KINDS[name] === kind);
    if (!family || typeof id !== 'string' || id.length === 0) {
      throw new StorageInvalidCommandError(`unknown dreaming record kind: ${String(kind)}`);
    }
    const key = JSON.stringify([family, id]);
    if (!parseDreamingRecordKey(key)) throw new StorageInvalidCommandError(`malformed dreaming record key for kind: ${kind}`);
    return key;
  };
  const readAggregate = async (key: string): Promise<Record<string, unknown> | null> => {
    const found = await bound.readAggregate(key);
    return found ? decodeValue(found.value) : null;
  };
  const watermarkRow = (triggerKind: string, value: Record<string, unknown> | null): DreamingWatermarkRowV1 | null =>
    value === null ? null : { ...scope, triggerKind,
      deterministicThroughCursor: String(value['deterministic_through_cursor'] ?? '0'),
      modelSynthesisThroughCursor: String(value['model_synthesis_through_cursor'] ?? '0'),
      degradedDeterministicOnly: value['degraded_deterministic_only'] === true };
  const readWatermark: DreamingLocalStore['readWatermark'] = async (candidate, triggerKind) => {
    assertScope(candidate);
    return watermarkRow(triggerKind, await readAggregate(watermarkKey(triggerKind)));
  };
  /**
   * Optimistic exclusion: a concurrent writer that published between this
   * transaction's capture and its commit invalidates it (the kernel rechecks
   * the captured visibility root). Re-running the callback is mandatory, not
   * cosmetic: the retry observes the committed reservation and refuses,
   * instead of overwriting another writer's ownership.
   */
  const transactWithRetry = async <T>(operation: (tx: KernelTransaction) => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return (await bound.transact({}, operation)).value;
      } catch (error) {
        // An observation that changed nothing leaves the transaction by the
        // observation signal: the carried value is returned and nothing commits.
        if (error instanceof DreamingObservationSignal) return error.value as T;
        if (!(error instanceof StorageCasConflictError) || attempt >= DREAMING_TRANSACTION_ATTEMPTS) throw error;
      }
    }
  };
  /** One watermark write inside an already-open transaction; shared by the
   * explicit advance and by a D17 degraded pass. */
  const watermarkWriteIn = async (tx: KernelTransaction, triggerKind: string,
    cursors: { readonly deterministicThroughCursor?: string; readonly modelSynthesisThroughCursor?: string },
    synthesising: boolean): Promise<DreamingWatermarkRowV1> => {
    const key = watermarkKey(triggerKind);
    const found = await tx.readAggregate(key);
    const current = found ? decodeValue(found.value) : null;
    const currentDeterministic = String(current?.['deterministic_through_cursor'] ?? '0');
    const currentModel = String(current?.['model_synthesis_through_cursor'] ?? '0');
    const deterministic = cursors.deterministicThroughCursor ?? currentDeterministic;
    const model = synthesising ? cursors.modelSynthesisThroughCursor ?? currentModel : currentModel;
    if (BigInt(deterministic) < BigInt(currentDeterministic) || BigInt(model) < BigInt(currentModel)) {
      throw new StorageInvalidCommandError('dreaming watermark cursor must not regress');
    }
    // D17 invariant: model synthesis never runs ahead of the deterministic cursor.
    if (BigInt(model) > BigInt(deterministic)) {
      throw new StorageInvalidCommandError('dreaming model cursor must not pass the deterministic cursor');
    }
    const value = { deterministic_through_cursor: deterministic, model_synthesis_through_cursor: model,
      degraded_deterministic_only: !synthesising };
    const batchDigest = `sha256:${sha256Hex(canonicalizeMemoryJcs(value))}`;
    // The batch record comes from the outbox port, not from this module, and it
    // must carry these exact batch bytes: the published segment and the
    // watermark it publishes commit together or not at all (M2/N4).
    const batch = outboxBatch(deterministic, batchDigest, value);
    const segment = assertOutboxSegment(outbox, outbox.segmentRecord(batch), batch);
    const unit = emptyUnit({
      updates: [{ key, version: (found?.version ?? 0) + 1, value: memoryJcs(value) }],
      // The outbox segment is committed with the watermark it publishes.
      records: [segment],
    });
    await validateMemoryEffects(unit);
    await tx.apply(unit);
    return { ...scope, triggerKind, deterministicThroughCursor: deterministic,
      modelSynthesisThroughCursor: model, degradedDeterministicOnly: !synthesising };
  };
  const advanceWatermark: DreamingLocalStore['advanceWatermark'] = async (candidate, triggerKind, cursors) => {
    assertScope(candidate);
    for (const cursor of [cursors.deterministicThroughCursor, cursors.modelSynthesisThroughCursor]) {
      if (cursor !== undefined && !isCanonicalU64(cursor)) throw new StorageInvalidCommandError('dreaming watermark cursor must be a canonical u64');
    }
    // D17 invariant on the caller's pair, before a degraded pass can clamp the
    // model cursor away: synthesis never targets a point the deterministic
    // pass has not reached.
    if (cursors.deterministicThroughCursor !== undefined && cursors.modelSynthesisThroughCursor !== undefined
      && BigInt(cursors.modelSynthesisThroughCursor) > BigInt(cursors.deterministicThroughCursor)) {
      throw new StorageInvalidCommandError('dreaming model cursor must not pass the deterministic cursor');
    }
    const synthesising = options.llm?.modelSynthesisAvailable === true;
    return transactWithRetry((tx) => watermarkWriteIn(tx, triggerKind, cursors, synthesising));
  };
  const readShadowGateState: DreamingLocalStore['readShadowGateState'] = async (candidate, lineage, targetDomain, cohortKey) => {
    assertScope(candidate);
    const value = await readAggregate(gateKey(lineage, targetDomain, cohortKey));
    return value ? { ...scope, lineage, targetDomain, cohortKey, gateState: String(value['gate_state']) as DreamingGateStateV1 } : null;
  };
  /**
   * Point 6A, judged on both sides inside the write transaction: an existing
   * track-controlled record is never overwritten, and an amendment may not
   * promote an incumbent to Track control by carrying the flag itself.
   */
  const assertPoint6A = (incumbent: Record<string, unknown> | null, incoming: Record<string, unknown>): void => {
    if (incumbent !== null && (incoming['trackControlled'] === true || incumbent['trackControlled'] === true)) {
      throw new DreamingRefusal('TRACK_CONTROLLED_IMMUTABLE',
        'track-controlled dreaming record is immutable (Point 6A)');
    }
  };
  const writeShadowGateState: DreamingLocalStore['writeShadowGateState'] = async (candidate, state) => {
    assertScope(candidate);
    if (!(MEMORY_LINEAGES as readonly string[]).includes(state.lineage)) throw new StorageInvalidCommandError(`unknown dreaming lineage: ${state.lineage}`);
    if (!GATE_STATES.includes(state.gateState)) throw new StorageInvalidCommandError(`unknown dreaming gate state: ${state.gateState}`);
    const key = gateKey(state.lineage, state.targetDomain, state.cohortKey);
    await transactWithRetry(async (tx) => {
      const found = await tx.readAggregate(key);
      const unit = emptyUnit({ updates: [{ key, version: (found?.version ?? 0) + 1, value: memoryJcs({ gate_state: state.gateState }) }] });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
    });
    return { ...scope, ...state };
  };
  /**
   * Resolve a declared supersession inside the write transaction: the target
   * proposal must exist, and a Track-controlled incumbent routes to a refusal
   * instead of a supersession. The resolved incumbent content hash is stamped
   * on the new proposal, so the resolution is durable, not a read that leaves
   * no trace.
   */
  const resolveSupersession = async (tx: KernelTransaction,
    value: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const target = value['supersedesProposalId'];
    const declared = value['supersedesDigest'];
    if (target === undefined) {
      // N8: a digest without a target is an orphan claim, never stored.
      if (declared !== undefined) {
        throw new StorageInvalidCommandError('dreaming supersession digest requires a proposal id');
      }
      return value;
    }
    if (typeof target !== 'string' || target.length === 0) {
      throw new StorageInvalidCommandError('dreaming supersession requires a proposal id');
    }
    const found = await tx.readRecord(recordKey('dreaming-proposal', target));
    if (!found) throw new StorageInvalidCommandError('dreaming supersession target does not exist');
    if (decodeValue(found.bytes)['trackControlled'] === true) {
      throw new DreamingRefusal('TRACK_CONTROLLED_IMMUTABLE',
        'track-controlled dreaming record is immutable (Point 6A)');
    }
    const resolved = `sha256:${found.contentHash}`;
    // A digest the caller supplied must name this incumbent: a disagreeing one
    // is refused instead of silently overwritten.
    if (declared !== undefined && declared !== resolved) {
      throw new StorageInvalidCommandError('dreaming supersession supersedesDigest does not match the resolved incumbent');
    }
    return { ...value, supersedesDigest: resolved };
  };
  /**
   * The one admission decision for every dreaming record write: per-kind
   * representation, then the terminal extinction invariant, then the
   * supersession resolution. Callers cannot pick a weaker route.
   */
  const admitRecordWrite = async (tx: KernelTransaction, kind: DreamingRecordKindV1,
    id: string, value: Record<string, unknown>): Promise<Record<string, unknown>> => {
    assertDreamingRecordValue(kind, id, value);
    if (kind !== 'dreaming-proposal') return value;
    const digest = dreamingExtinctionMarkerDigest(value as unknown as DreamingExtinctionInputV1);
    const extinct = await tx.readRecord(recordKey('dreaming-refusal-extinction', digest));
    if (extinct) {
      throw new DreamingRefusal('REFUSED_PROPOSAL_EXTINCT',
        'proposal matches a terminal Track refusal extinction marker', 409);
    }
    const resolved = await resolveSupersession(tx, value);
    assertDreamingRecordValue(kind, id, resolved);
    return resolved;
  };
  /** Record write helper inside an already-open unit: the mandatory boundary
   * for representation, extinction, supersession, 6A and byte limits. */
  const recordWriteIn = async (tx: KernelTransaction, kind: DreamingRecordKindV1,
    id: string, value: Record<string, unknown>): Promise<AtomicUnit['records'][number]> => {
    const admitted = await admitRecordWrite(tx, kind, id, value);
    const key = recordKey(kind, id);
    const data = canonicalizeMemoryJcs(admitted);
    if (Buffer.byteLength(data, 'utf8') > MEMORY_STORAGE_LIMITS.maxEncodedBytes) {
      throw new StorageInvalidCommandError('dreaming record exceeds the encoded byte limit');
    }
    const contentHash = sha256Hex(data);
    const existing = await tx.readRecord(key);
    // Point 6A runs before the identical-replay allowance: a flagged
    // incumbent refuses every rewrite, byte-identical included.
    assertPoint6A(existing ? decodeValue(existing.bytes) : null, admitted);
    if (existing) {
      if (existing.bytes.data === data && existing.contentHash === contentHash) return { key, bytes: { format: 'utf8', data }, contentHash };
      throw new StorageInvalidCommandError('dreaming record representations are immutable');
    }
    return { key, bytes: { format: 'utf8', data }, contentHash };
  };
  /** Kinds with a dedicated writer: the generic route never bypasses their
   * invariants (B2). */
  const SPECIALIZED_RECORD_KINDS: readonly DreamingRecordKindV1[] = Object.freeze(
    ['dreaming-proposal', 'dreaming-pass-receipt', 'dreaming-refusal-extinction']);
  const putDreamingRecord: DreamingLocalStore['putDreamingRecord'] = async (kind, id, value) => {
    if (SPECIALIZED_RECORD_KINDS.includes(kind)) {
      throw new StorageInvalidCommandError(`dreaming ${kind} records are written through their dedicated seam`);
    }
    await transactWithRetry(async (tx) => {
      const record = await recordWriteIn(tx, kind, id, value);
      const unit = emptyUnit({ records: [record] });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
    });
  };
  const readDreamingRecord: DreamingLocalStore['readDreamingRecord'] = async (kind, id) => {
    const found = await bound.readRecord(recordKey(kind, id));
    return found ? decodeValue(found.bytes) : null;
  };
  /**
   * One bounded multi-record read from a single captured visibility root
   * (N9): the scoped runtime exposes its batch read on the transaction, not
   * on the handle, so a list is answered inside exactly one transaction and
   * leaves it uncommitted. Reading key by key on the handle would let an
   * insertion land between two rows of the same list. A list is only ever
   * issued from a query handler, never from inside this store's own write
   * transaction, so the observation never marks a live unit rollback-only.
   */
  const listRecords = async (kind: DreamingRecordKindV1, ids: readonly string[]): Promise<readonly Record<string, unknown>[]> => {
    if (!Array.isArray(ids) || ids.length > MEMORY_STORAGE_LIMITS.maxRecords) {
      throw new StorageInvalidCommandError(`dreaming list requires at most ${MEMORY_STORAGE_LIMITS.maxRecords} ids`);
    }
    const keys = ids.map((id) => recordKey(kind, id));
    if (keys.length === 0) return [];
    return transactWithRetry<readonly Record<string, unknown>[]>((tx) => readListIn(tx, keys));
  };
  /** The observation half of a list read: no unit is ever applied. */
  const readListIn = async (tx: KernelTransaction, keys: readonly string[]): Promise<readonly Record<string, unknown>[]> => {
    const rows = await tx.readRecords(keys, { maxRecords: MEMORY_STORAGE_LIMITS.maxRecords,
      maxEncodedBytes: MEMORY_STORAGE_LIMITS.maxEncodedBytes });
    throw new DreamingObservationSignal(rows.map((row) => decodeValue(row.bytes)));
  };
  const listRecallBoosts: DreamingLocalStore['listRecallBoosts'] = async (ids) => listRecords('dreaming-recall-boost', ids);
  const findRefusalExtinction: DreamingLocalStore['findRefusalExtinction'] = async (digest) => {
    if (!DIGEST_RE.test(digest)) throw new StorageInvalidCommandError('extinction marker digest must be a sha256 digest');
    return readDreamingRecord('dreaming-refusal-extinction', digest);
  };
  const recordRefusalExtinction: DreamingLocalStore['recordRefusalExtinction'] = async (input) => {
    const digest = dreamingExtinctionMarkerDigest(input);
    await transactWithRetry(async (tx) => {
      const record = await recordWriteIn(tx, 'dreaming-refusal-extinction', digest, { extinctionMarkerDigest: digest,
        targetDomain: input.targetDomain, canonicalSubjectKey: input.canonicalSubjectKey,
        sortedCitationDigests: [...input.sortedCitationDigests].sort(), trackTemplateVersion: input.trackTemplateVersion });
      const unit = emptyUnit({ records: [record] });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
    });
    return digest;
  };
  /**
   * The proposal writer: one transaction, and every invariant (extinction,
   * supersession, 6A, representation) is enforced by the shared record
   * boundary rather than here. The digest tuple is normalized to sorted
   * citations so the extinction key is canonical.
   */
  const stageProposal: DreamingLocalStore['stageProposal'] = async (proposal) => {
    await transactWithRetry(async (tx) => {
      const record = await recordWriteIn(tx, 'dreaming-proposal', proposal.proposalId,
        { ...proposal, sortedCitationDigests: [...proposal.sortedCitationDigests].sort() });
      const unit = emptyUnit({ records: [record] });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
    });
  };
  const assertPassKey = (passIdempotencyKey: string): string => {
    if (typeof passIdempotencyKey !== 'string' || !PASS_KEY_RE.test(passIdempotencyKey)) {
      throw new StorageInvalidCommandError('dreaming pass receipt requires a derived idem:dream:v1: key');
    }
    return passIdempotencyKey;
  };
  const receiptKey = (passIdempotencyKey: string): string => recordKey('dreaming-pass-receipt', passIdempotencyKey);
  const reservationKey = (passIdempotencyKey: string): string =>
    passIdempotencyKey.replace('idem:dream:v1:', 'idem:dream-reserve:v1:');
  /**
   * A settled receipt is reachable only through the identity that produced
   * it, and it must agree with its command index on all three identities. A
   * broken reference is a storage-integrity failure, never a silent
   * "nothing applied" that the caller reports as a fresh success (M1).
   */
  const indexedReceiptKey = (entry: { readonly resultIds: readonly string[] }): string => {
    if (entry.resultIds.length !== 1 || typeof entry.resultIds[0] !== 'string') {
      throw new StorageUnavailableError('dreaming pass receipt index is inconsistent');
    }
    return entry.resultIds[0];
  };
  /**
   * The single receipt gate (M1/N6), shared by persistence and retrieval: the
   * stored tuple must re-derive the identity it is indexed under, the receipt
   * digest must re-derive from that identity, the outbox reference must
   * re-derive from the receipt's own cursor and batch digest, the stored bytes
   * must be the canonical representation, and the command index — when there
   * is one — must name this record, this batch digest and this digest. A
   * receipt that fails any of them is never handed back as a settled pass.
   */
  const assertReceipt = (passIdempotencyKey: string, bytes: { readonly format: string; readonly data: string },
    entry?: { readonly digest: string; readonly resultIds: readonly string[]; readonly resultHash: string | null }): DreamingPassReceiptV1 => {
    const receipt = decodeValue(bytes) as unknown as DreamingPassReceiptV1;
    assertDreamingRecordValue('dreaming-pass-receipt', passIdempotencyKey, receipt as unknown as Record<string, unknown>);
    if (dreamingPassIdempotencyKey(receipt) !== passIdempotencyKey) {
      throw new StorageUnavailableError('dreaming pass receipt tuple does not derive its indexed idempotency key');
    }
    const derivedDigest = `sha256:${sha256Hex(canonicalizeMemoryJcs({ pass_idempotency_key: passIdempotencyKey,
      batch_digest: receipt.batchDigest }))}`;
    if (receipt.receiptDigest !== derivedDigest) {
      throw new StorageUnavailableError('dreaming pass receipt digest does not derive from its identity');
    }
    // R4-M5: the reference is derived through the frozen canonical key
    // function, never through the (adapter-supplied) outbox port.
    if (receipt.outboxSegmentKey !== dreamingOutboxSegmentKey(receipt.throughJournalCursor, receipt.batchDigest)) {
      throw new StorageUnavailableError('dreaming pass receipt outbox reference does not derive from its tuple');
    }
    if (canonicalizeMemoryJcs(receipt) !== bytes.data) {
      throw new StorageUnavailableError('dreaming pass receipt is not stored in canonical form');
    }
    if (entry) {
      if (indexedReceiptKey(entry) !== receiptKey(passIdempotencyKey)) {
        throw new StorageUnavailableError('dreaming pass receipt index names another record');
      }
      if (receipt.batchDigest !== entry.digest || receipt.receiptDigest !== entry.resultHash) {
        throw new StorageUnavailableError('dreaming pass receipt index is inconsistent');
      }
    }
    return receipt;
  };
  /**
   * R4-M5/M1: retrieval independently establishes outbox integrity. The
   * segment the receipt cites must exist, carry its own content hash, be
   * the closed canonical envelope byte for byte, match the receipt's cursor
   * and batch digest, and carry a payload whose sha256 is that digest —
   * the same relationship settlePass verified before publishing. A receipt
   * beside a missing or inconsistent segment is a storage-integrity
   * failure, never a settled pass.
   */
  const assertReceiptSegment = async (
    readRecord: (key: string) => Promise<{ readonly bytes: { readonly format: string; readonly data: string };
      readonly contentHash: string } | null>,
    receipt: DreamingPassReceiptV1): Promise<void> => {
    const fail = (message: string): never => { throw new StorageUnavailableError(message); };
    const segment = await readRecord(receipt.outboxSegmentKey);
    if (!segment) throw new StorageUnavailableError('dreaming pass receipt references a missing outbox segment');
    if (segment.bytes.format !== 'utf8' || typeof segment.bytes.data !== 'string'
      || segment.contentHash !== sha256Hex(segment.bytes.data)) {
      fail('dreaming pass receipt outbox segment does not carry its own content hash');
    }
    let decoded: Record<string, unknown>;
    try {
      decoded = decodeValue(segment.bytes);
    } catch {
      return fail('dreaming pass receipt outbox segment does not carry JSON bytes');
    }
    const fields = Object.keys(decoded).sort();
    if (fields.length !== 4 || fields[0] !== 'batch' || fields[1] !== 'batch_digest'
      || fields[2] !== 'segment_key' || fields[3] !== 'through_cursor') {
      fail('dreaming pass receipt outbox segment is not the closed canonical segment envelope');
    }
    let canonicalEnvelope: string;
    try {
      canonicalEnvelope = canonicalizeMemoryJcs(decoded);
    } catch {
      return fail('dreaming pass receipt outbox segment is not the closed canonical segment envelope');
    }
    if (canonicalEnvelope !== segment.bytes.data) {
      fail('dreaming pass receipt outbox segment is not byte-identical to the closed canonical segment envelope');
    }
    if (decoded['segment_key'] !== receipt.outboxSegmentKey
      || decoded['through_cursor'] !== receipt.throughJournalCursor
      || decoded['batch_digest'] !== receipt.batchDigest) {
      fail('dreaming pass receipt outbox segment does not match its receipt');
    }
    let published: string;
    try {
      published = canonicalizeMemoryJcs(decoded['batch']);
    } catch {
      return fail('dreaming pass receipt outbox segment does not carry the published batch');
    }
    if (`sha256:${sha256Hex(published)}` !== receipt.batchDigest) {
      fail('dreaming pass receipt outbox segment payload does not derive the batch digest');
    }
  };
  const readReceiptIn = async (tx: KernelTransaction, passIdempotencyKey: string): Promise<DreamingPassReceiptV1 | null> => {
    const entry = await tx.findIdempotency({ key: passIdempotencyKey });
    if (!entry) return null;
    const found = await tx.readRecord(indexedReceiptKey(entry));
    if (!found) throw new StorageUnavailableError('dreaming pass receipt index references a missing receipt');
    const receipt = assertReceipt(passIdempotencyKey, found.bytes, entry);
    await assertReceiptSegment((key) => tx.readRecord(key), receipt);
    return receipt;
  };
  type HeldReservation = { readonly kind: 'held'; readonly token: string; readonly expiresAtMs: number;
    readonly domainDigest: string; readonly idempotent: boolean; readonly effectPossible: boolean };
  type DreamingReservation = HeldReservation
    | { readonly kind: 'available' | 'legacy-release' | 'settled' };
  // A v1 hold could already have called the model. A v1 release could have
  // erased its domain, making automatic recovery unsafe.
  const parseReservation = (entry: { readonly resultIds: readonly string[]; readonly resultHash: string | null } | null): DreamingReservation => {
    if (!entry) return { kind: 'available' };
    if (entry.resultIds.length === 1) return { kind: 'settled' };
    const released = RELEASED_HASH_RE.exec(entry.resultHash ?? '');
    if (entry.resultIds.length === 0 && released) {
      return { kind: released[1] === '1' ? 'legacy-release' : 'available' };
    }
    const match = RESERVATION_HASH_RE.exec(entry.resultHash ?? '');
    if (entry.resultIds.length !== 0 || !match) throw new StorageUnavailableError('dreaming pass reservation is inconsistent');
    return { kind: 'held', token: match[2]!, expiresAtMs: Number(match[3]),
      domainDigest: match[4]!, idempotent: match[5] === '1', effectPossible: match[1] !== 'pre-effect:v2' };
  };
  const heldReservationHash = (state: HeldReservation): string =>
    `${state.effectPossible ? 'effect-possible:v2' : 'pre-effect:v2'}:${state.token}:${state.expiresAtMs}:${state.domainDigest}:${state.idempotent ? '1' : '0'}`;
  const writeReservationIn = async (tx: KernelTransaction, passIdempotencyKey: string, resultHash: string): Promise<void> => {
    const unit = emptyUnit({ indexWrites: [{ key: reservationKey(passIdempotencyKey), digest: RESERVATION_DIGEST,
      resultIds: [], resultHash }] });
    await validateMemoryEffects(unit);
    await tx.apply(unit);
  };
  const findPassReceipt: DreamingLocalStore['findPassReceipt'] = async (passIdempotencyKey) => {
    const key = assertPassKey(passIdempotencyKey);
    const entry = await bound.indexGet(key);
    if (!entry) return null;
    const found = await bound.readRecord(indexedReceiptKey(entry));
    if (!found) throw new StorageUnavailableError('dreaming pass receipt index references a missing receipt');
    const receipt = assertReceipt(key, found.bytes, entry);
    await assertReceiptSegment((recordKey) => bound.readRecord(recordKey), receipt);
    return receipt;
  };
  /**
   * R4-B2/B1: one immutable adapter binding, captured synchronously at entry.
   * The domain, the capability and the synthesise function identity are
   * snapshotted and frozen, and that binding — never the caller's mutable
   * object — is what the reservation persists and what synthesis invokes
   * after every asynchronous boundary. A replacement installed on the
   * caller's object during reservation cannot redirect either. Stable
   * domain-level deduplication is required before any effect: a missing or
   * free-form idempotency domain cannot be compared against an interrupted
   * reservation, so it never binds.
   */
  const bindSynthesisAdapter = (adapter: DreamingSynthesisAdapterV1): DreamingSynthesisAdapterV1 => {
    if (typeof adapter?.idempotencyDomain !== 'string' || !EFFECT_DOMAIN_RE.test(adapter.idempotencyDomain)) {
      throw new StorageInvalidCommandError('dreaming synthesis adapter requires a stable idempotency domain');
    }
    if (typeof adapter.idempotentOnRecovery !== 'boolean') {
      throw new StorageInvalidCommandError('dreaming synthesis adapter requires an idempotentOnRecovery capability');
    }
    if (typeof adapter.synthesise !== 'function') {
      throw new StorageInvalidCommandError('dreaming synthesis adapter requires a synthesise function');
    }
    const { idempotencyDomain, idempotentOnRecovery, synthesise } = adapter;
    return Object.freeze({ idempotencyDomain, idempotentOnRecovery,
      synthesise: (input: DreamingExecutionInputV1) => synthesise.call(adapter, input) });
  };
  const requireRecoveryAdapter = (state: HeldReservation, domainDigest: string, idempotent: boolean): void => {
    if (!state.idempotent || !idempotent || state.domainDigest !== domainDigest) {
      throw new DreamingPassRefusal('PASS_EFFECT_UNKNOWN',
        'dreaming pass recovery requires idempotency within the interrupted adapter domain');
    }
  };
  /** Claim ownership and carry forward any prior model-effect fence. */
  const reservePass = async (passIdempotencyKey: string, admitted: DreamingPassAdmissionV1,
    adapter: DreamingSynthesisAdapterV1): Promise<
    { readonly kind: 'replay'; readonly receipt: DreamingPassReceiptV1 } | { readonly kind: 'owned'; readonly token: string }> => {
    const leaseMs = admitted.reservationLeaseMs ?? DREAMING_PASS_RESERVATION_LEASE_MS;
    const domainDigest = `sha256:${sha256Hex(adapter.idempotencyDomain)}`;
    const idempotent = adapter.idempotentOnRecovery;
    return transactWithRetry(async (tx) => {
      // A settled receipt leaves the callback without applying anything (N3).
      const settled = await readReceiptIn(tx, passIdempotencyKey);
      if (settled) throw new DreamingObservationSignal({ kind: 'replay' as const, receipt: settled });
      const state = parseReservation(await tx.findIdempotency({ key: reservationKey(passIdempotencyKey) }));
      if (state.kind === 'settled') throw new StorageUnavailableError('dreaming pass reservation is settled without a receipt');
      if (state.kind === 'legacy-release') {
        throw new DreamingPassRefusal('PASS_EFFECT_UNKNOWN', 'dreaming pass legacy release has no recoverable effect domain');
      }
      const effectPossible = state.kind === 'held' && state.effectPossible;
      if (state.kind === 'held') {
        if (admitted.nowMs < state.expiresAtMs) {
          throw new DreamingPassRefusal('PASS_IN_FLIGHT', 'dreaming pass synthesis is owned by another writer');
        }
        if (state.effectPossible) requireRecoveryAdapter(state, domainDigest, idempotent);
      }
      // Derived, not random: a retried callback re-writes the same ownership.
      const token = `sha256:${sha256Hex(canonicalizeMemoryJcs({ owner: ownerId,
        pass_idempotency_key: passIdempotencyKey, admitted_at_ms: admitted.nowMs }))}`;
      await writeReservationIn(tx, passIdempotencyKey, heldReservationHash({ kind: 'held',
        token, expiresAtMs: admitted.nowMs + leaseMs, domainDigest, idempotent, effectPossible }));
      return { kind: 'owned' as const, token };
    });
  };
  const requireOwnedReservation = async (tx: KernelTransaction, passIdempotencyKey: string,
    token: string): Promise<HeldReservation> => {
    const state = parseReservation(await tx.findIdempotency({ key: reservationKey(passIdempotencyKey) }));
    if (state.kind !== 'held' || state.token !== token || state.expiresAtMs === 0) {
      throw new DreamingPassRefusal('PASS_OWNERSHIP_LOST', 'dreaming pass reservation is no longer owned by this writer');
    }
    return state;
  };
  /** Release only this token. A zero expiry relinquishes the lease while retaining the effect fence. */
  const releasePass = async (passIdempotencyKey: string, token: string): Promise<void> => {
    try {
      await transactWithRetry(async (tx) => {
        const state = parseReservation(await tx.findIdempotency({ key: reservationKey(passIdempotencyKey) }));
        if (state.kind !== 'held' || state.token !== token || state.expiresAtMs === 0) {
          throw new DreamingObservationSignal(undefined);
        }
        await writeReservationIn(tx, passIdempotencyKey, state.effectPossible
          ? heldReservationHash({ ...state, expiresAtMs: 0 })
          : `released:v2:${token}`);
      });
    } catch {
      // The existing lease and effect fence survive a failed release.
    }
  };
  /**
   * R4-M1: the publication batch is the adapter's actual synthesis output.
   * Its bytes must be canonical JCS within the encoded record budget, and
   * their sha256 must be the reported batchDigest: the digest is then a
   * verifiable name for the payload the segment carries, and a redelivery
   * of the same batch stays byte-identical because the digest fixes the
   * bytes. Anything else is refused before a segment can be published.
   */
  const synthesisBatch = (tuple: DreamingPassTupleV1,
    synthesis: { readonly batchDigest: string; readonly canonicalBatchBytes: string }): DreamingOutboxBatchV1 => {
    if (typeof synthesis?.batchDigest !== 'string' || !DIGEST_RE.test(synthesis.batchDigest)) {
      throw new StorageInvalidCommandError('dreaming synthesis adapter requires a sha256 batch digest');
    }
    const bytes = synthesis.canonicalBatchBytes;
    if (typeof bytes !== 'string' || bytes.length === 0
      || Buffer.byteLength(bytes, 'utf8') > MEMORY_STORAGE_LIMITS.maxEncodedBytes) {
      throw new StorageInvalidCommandError('dreaming synthesis adapter requires bounded canonical batch bytes');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes) as unknown;
    } catch {
      throw new StorageInvalidCommandError('dreaming synthesis batch bytes are not JSON');
    }
    if (canonicalizeMemoryJcs(parsed) !== bytes) {
      throw new StorageInvalidCommandError('dreaming synthesis batch bytes are not canonical JCS');
    }
    if (`sha256:${sha256Hex(bytes)}` !== synthesis.batchDigest) {
      throw new StorageInvalidCommandError('dreaming synthesis batch digest does not derive from its bytes');
    }
    return outboxBatch(tuple.throughJournalCursor, synthesis.batchDigest, parsed);
  };
  type DreamingSettleOutcomeV1 =
    | { readonly kind: 'settled'; readonly receipt: DreamingPassReceiptV1 }
    | { readonly kind: 'raced'; readonly receipt: DreamingPassReceiptV1 };
  const settlePass = async (tuple: DreamingPassTupleV1, passIdempotencyKey: string, token: string,
    batch: DreamingOutboxBatchV1): Promise<DreamingSettleOutcomeV1> => {
    const batchDigest = batch.batchDigest;
    const receipt: DreamingPassReceiptV1 = { ...tuple, passIdempotencyKey, batchDigest,
      outboxSegmentKey: dreamingOutboxSegmentKey(tuple.throughJournalCursor, batchDigest),
      receiptDigest: `sha256:${sha256Hex(canonicalizeMemoryJcs({ pass_idempotency_key: passIdempotencyKey, batch_digest: batchDigest }))}` };
    return transactWithRetry(async (tx) => {
      const prior = await readReceiptIn(tx, passIdempotencyKey);
      // Another writer settled this pass while this one was synthesising: the
      // observation commits nothing and returns the settled receipt (N3).
      if (prior) throw new DreamingObservationSignal({ kind: 'raced' as const, receipt: prior });
      await requireOwnedReservation(tx, passIdempotencyKey, token);
      const record = await recordWriteIn(tx, 'dreaming-pass-receipt', passIdempotencyKey,
        receipt as unknown as Record<string, unknown>);
      // The receipt is re-derived from what is about to be committed, not from
      // the object that built it (M1/N6).
      assertReceipt(passIdempotencyKey, record.bytes);
      const segment = assertOutboxSegment(outbox, outbox.segmentRecord(batch), batch);
      const unit = emptyUnit({
        records: [record, segment],
        indexWrites: [
          { key: passIdempotencyKey, digest: batchDigest, resultIds: [receiptKey(passIdempotencyKey)], resultHash: receipt.receiptDigest },
          { key: reservationKey(passIdempotencyKey), digest: RESERVATION_DIGEST,
            resultIds: [receiptKey(passIdempotencyKey)], resultHash: receipt.receiptDigest },
        ],
      });
      await validateMemoryEffects(unit);
      await tx.apply(unit);
      return { kind: 'settled' as const, receipt };
    });
  };
  /**
   * B4/N2: the caller's object is validated field by field and projected into a
   * frozen copy holding exactly the registered tuple, so a caller that keeps
   * mutating its own object cannot change the identity this pass reserves,
   * synthesises and persists.
   */
  const projectPassTuple = (input: DreamingPassTupleV1): DreamingPassTupleV1 => {
    const field = (name: string): string => {
      const value = (input as unknown as Record<string, unknown> | null | undefined)?.[name];
      if (typeof value !== 'string') throw new StorageInvalidCommandError(`dreaming pass requires a string ${name}`);
      return value;
    };
    const tenantId = field('tenantId');
    const workspaceId = field('workspaceId');
    const moduleId = field('moduleId');
    const triggerKind = field('triggerKind');
    const canonicalWindowId = field('canonicalWindowId');
    const fromJournalCursor = field('fromJournalCursor');
    const throughJournalCursor = field('throughJournalCursor');
    const policyDigest = field('policyDigest');
    if (tenantId !== scope.tenantId || workspaceId !== scope.workspaceId) {
      throw new StorageDeniedError('dreaming pass tuple is bound to its tenant and workspace scope');
    }
    if (moduleId !== grant.moduleId) {
      throw new StorageDeniedError('dreaming pass tuple is bound to the engram-memory grant');
    }
    if (!(MEMORY_DREAMING_TRIGGER_KINDS as readonly string[]).includes(triggerKind)) {
      throw new StorageInvalidCommandError(`unregistered dreaming trigger kind: ${triggerKind}`);
    }
    if (canonicalWindowId.length === 0) {
      throw new StorageInvalidCommandError('dreaming pass requires a canonical window id');
    }
    if (!isCanonicalU64(fromJournalCursor) || !isCanonicalU64(throughJournalCursor)) {
      throw new StorageInvalidCommandError('dreaming pass cursors must be canonical u64');
    }
    if (BigInt(fromJournalCursor) > BigInt(throughJournalCursor)) {
      throw new StorageInvalidCommandError('dreaming pass from cursor must not pass its through cursor');
    }
    if (!DIGEST_RE.test(policyDigest)) {
      throw new StorageInvalidCommandError('dreaming pass requires a sha256 policy digest');
    }
    return Object.freeze({ tenantId, workspaceId, moduleId, triggerKind, canonicalWindowId,
      fromJournalCursor, throughJournalCursor, policyDigest });
  };
  /**
   * M3/N7: D10 locality, the scheduler-owned quiescence clock and the values
   * the reservation entry can actually persist are checked on a frozen
   * projection, instead of being trusted from the arithmetic.
   */
  const projectAdmission = (admission: DreamingPassAdmissionV1): DreamingPassAdmissionV1 => {
    const supplied = (admission ?? {}) as unknown as Record<string, unknown>;
    if (supplied['plane'] !== 'local') {
      throw new StorageDeniedError('dreaming local pass requires the local execution plane (D10)');
    }
    const nowMs = supplied['nowMs'];
    const lastActivityMs = supplied['lastActivityMs'];
    if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(lastActivityMs)
      || (nowMs as number) < 0 || (lastActivityMs as number) < 0) {
      throw new StorageInvalidCommandError('dreaming pass admission clock must be a non-negative safe integer');
    }
    if (!isDreamingLocalQuiescent(nowMs as number, lastActivityMs as number)) {
      throw new StorageDeniedError('dreaming local pass requires a quiescent scope');
    }
    const lease = supplied['reservationLeaseMs'];
    if (lease !== undefined && (!Number.isSafeInteger(lease) || (lease as number) < 1)) {
      throw new StorageInvalidCommandError('dreaming pass reservation lease must be a positive integer');
    }
    // The entry persists a 15-digit millisecond expiry: a wider one could never
    // be read back, so it is refused before the reservation exists.
    const leaseMs = (lease as number | undefined) ?? DREAMING_PASS_RESERVATION_LEASE_MS;
    if ((nowMs as number) + leaseMs > MAX_RESERVATION_EXPIRY_MS) {
      throw new StorageInvalidCommandError('dreaming pass reservation expiry exceeds the persisted bound');
    }
    const base = { plane: 'local' as const, nowMs: nowMs as number, lastActivityMs: lastActivityMs as number };
    return Object.freeze(lease === undefined ? base : { ...base, reservationLeaseMs: leaseMs });
  };
  const settledOutcome = (receipt: DreamingPassReceiptV1, synthesised: boolean): DreamingPassOutcomeV1 =>
    ({ ...receipt, kind: 'receipt', synthesised });
  const deterministicOutcome = (triggerKind: string, passIdempotencyKey: string,
    row: DreamingWatermarkRowV1, complete: boolean, degraded: boolean): DreamingDeterministicPassV1 =>
    ({ kind: 'deterministic_only', ...scope, passIdempotencyKey, triggerKind,
      deterministicThroughCursor: row.deterministicThroughCursor,
      modelSynthesisThroughCursor: row.modelSynthesisThroughCursor, degradedDeterministicOnly: degraded,
      deterministicComplete: complete });
  /**
   * D23: the deterministic stage runs through its port and reports the cursor
   * it actually reached. A non-canonical cursor, or one outside this pass's own
   * window, is refused: a pass never advances past work it did not do (B3/N5).
   */
  const runDeterministic = async (tuple: DreamingPassTupleV1, passIdempotencyKey: string): Promise<string> => {
    if (deterministic === undefined) {
      throw new StorageUnavailableError('dreaming pass requires a deterministic execution port');
    }
    const { throughCursor } = await deterministic.process(Object.freeze({ passIdempotencyKey, tuple }));
    if (!isCanonicalU64(throughCursor)) {
      throw new StorageInvalidCommandError('dreaming deterministic port reported a non-canonical u64 cursor');
    }
    if (BigInt(throughCursor) < BigInt(tuple.fromJournalCursor)
      || BigInt(throughCursor) > BigInt(tuple.throughJournalCursor)) {
      throw new StorageInvalidCommandError('dreaming deterministic port reported a cursor outside the pass window');
    }
    return throughCursor;
  };
  // R4-B1/B4: `tuple` and `admitted` arrive here as the exact frozen
  // projections runPass built synchronously at entry; no caller-owned object
  // is re-read after an asynchronous boundary, so the queued identity and the
  // executed identity cannot diverge.
  const runPassOnce: (tuple: DreamingPassTupleV1, admitted: DreamingPassAdmissionV1,
    adapter?: DreamingSynthesisAdapterV1) => Promise<DreamingPassResultV1> = async (tuple, admitted, adapter) => {
    assertScope(tuple);
    const passIdempotencyKey = dreamingPassIdempotencyKey(tuple);
    const existing = await findPassReceipt(passIdempotencyKey);
    if (existing) return settledOutcome(existing, false);
    const synthesises = options.llm?.modelSynthesisAvailable === true && adapter !== undefined;
    // R4-M2/B3/N5: the deterministic stage is mandatory for every pass —
    // model-only execution without it never settles — and it runs before any
    // model call. Without a port there is no execution path at all, so the
    // pass is refused instead of reporting work it never performed.
    if (deterministic === undefined) {
      throw new StorageUnavailableError('dreaming pass requires a deterministic execution port');
    }
    // M3: authoritative admission provenance, checked on the frozen
    // projections after the settled-receipt replay above (a replay executes
    // nothing) and before reservation, deterministic or model effects.
    if (admissionAuthority === undefined) {
      throw new StorageUnavailableError('dreaming pass requires an admission authority');
    }
    const attested = await admissionAuthority.attest(
      Object.freeze({ passIdempotencyKey, tuple, admission: admitted }));
    if (attested !== true) {
      throw new StorageDeniedError('dreaming pass admission is not attested by the admission authority');
    }
    // R4-M3 ordering: durable ownership is established BEFORE the
    // deterministic stage on a synthesising pass. A concurrent binding is
    // then refused (or replays a settled receipt) before performing any
    // deterministic work of its own, and no caller can commit a watermark
    // for a pass it does not own. A deterministic-only pass holds no
    // reservation: its port is idempotent by contract and the watermark
    // transaction is monotonic, so concurrent identical stages converge.
    let token: string | undefined;
    if (synthesises) {
      if (adapter === undefined) {
        throw new StorageUnavailableError('dreaming synthesising pass requires a synthesis adapter');
      }
      const reservation = await reservePass(passIdempotencyKey, admitted, adapter);
      if (reservation.kind === 'replay') return settledOutcome(reservation.receipt, false);
      token = reservation.token;
    }
    let throughCursor: string;
    let row: DreamingWatermarkRowV1;
    try {
      throughCursor = await runDeterministic(tuple, passIdempotencyKey);
      row = await transactWithRetry(async (tx) => {
        if (token !== undefined) {
          const state = await requireOwnedReservation(tx, passIdempotencyKey, token);
          // Committing full progress authorizes synthesis. Persist the effect
          // fence in the same transaction so takeover sees the same boundary.
          if (throughCursor === tuple.throughJournalCursor && !state.effectPossible) {
            await writeReservationIn(tx, passIdempotencyKey, heldReservationHash({ ...state, effectPossible: true }));
          }
        }
        return watermarkWriteIn(tx, tuple.triggerKind, { deterministicThroughCursor: throughCursor }, synthesises);
      });
    } catch (error) {
      // Release this lease for immediate resumption while keeping any effect
      // fence established by an earlier owner.
      if (token !== undefined) await releasePass(passIdempotencyKey, token);
      throw error;
    }
    // R4-M2 stage completion: the deterministic stage is complete only when
    // it reports the tuple's through cursor (canonical u64, so string
    // equality is exact). Partial progress is committed above — the
    // deterministic transaction is independent (spec 5.2) — but while
    // mandatory work remains outstanding this pass must not synthesise or
    // settle a receipt claiming the whole window: a settled receipt replays
    // forever and the outstanding cursors could never be resumed through
    // this tuple. The outcome reports the partial cursor instead, and a
    // later execution of the same tuple resumes the remaining slice.
    const complete = throughCursor === tuple.throughJournalCursor;
    if (!complete || !synthesises) {
      if (token !== undefined) await releasePass(passIdempotencyKey, token);
      return deterministicOutcome(tuple.triggerKind, passIdempotencyKey, row, complete, !synthesises);
    }
    if (adapter === undefined || token === undefined) {
      throw new StorageUnavailableError('dreaming synthesising pass requires a synthesis adapter');
    }
    const synthesis = await adapter.synthesise(Object.freeze({ passIdempotencyKey, tuple }));
    // R4-M1: the actual batch bytes are verified against their digest and
    // published atomically with the receipt in settlePass.
    const batch = synthesisBatch(tuple, synthesis);
    const settled = await settlePass(tuple, passIdempotencyKey, token, batch);
    return settled.kind === 'raced' ? settledOutcome(settled.receipt, false) : settledOutcome(settled.receipt, true);
  };
  // Overlapping wakeups in this process (drumbeatTick + SessionStart) queue
  // per pass identity, so the second caller observes the first caller's
  // receipt instead of taking the in-flight refusal.
  const passChains = new Map<string, Promise<DreamingPassResultV1>>();
  const runPass: DreamingLocalStore['runPass'] = async (input, admission, adapter) => {
    // R4-B1/B4: tuple and admission are projected (validated, frozen copies)
    // synchronously at entry, before any await, and those exact objects are
    // what the queue carries into execution. A caller mutating its own
    // objects afterwards — while queued or while synthesis is parked — cannot
    // change the identity or admission this pass reserves and settles.
    const tuple = projectPassTuple(input);
    const admitted = projectAdmission(admission);
    // R4-B2/B1: the adapter binding is captured here too, so the declarations
    // the reservation persists are the ones bound before any asynchronous work.
    const boundAdapter = adapter === undefined ? undefined : bindSynthesisAdapter(adapter);
    const key = dreamingPassIdempotencyKey(tuple);
    const previous: Promise<DreamingPassResultV1 | undefined> = passChains.get(key) ?? Promise.resolve(undefined);
    const current: Promise<DreamingPassResultV1> = previous.then(
      () => runPassOnce(tuple, admitted, boundAdapter),
      () => runPassOnce(tuple, admitted, boundAdapter),
    );
    passChains.set(key, current);
    const cleanup = (): void => { if (passChains.get(key) === current) passChains.delete(key); };
    void current.then(cleanup, cleanup);
    return current;
  };
  const readWatermarkRow: DreamingQueryReader['readWatermarkRow'] = async (input) =>
    (await readWatermark(scope, input.triggerKind)) as unknown as Record<string, unknown> | null;
  const readShadowGateStateRow: DreamingQueryReader['readShadowGateStateRow'] = async (input) =>
    (await readShadowGateState(scope, input.lineage, input.targetDomain, input.cohortKey)) as unknown as Record<string, unknown> | null;
  const listDreamingRecordRows: DreamingQueryReader['listDreamingRecordRows'] = async (kind, ids) => listRecords(kind, ids);
  const findRefusalExtinctionRow: DreamingQueryReader['findRefusalExtinctionRow'] = async (digest) => findRefusalExtinction(digest);
  return Object.freeze({ scope, readWatermark, advanceWatermark, readShadowGateState, writeShadowGateState,
    putDreamingRecord, readDreamingRecord, listRecallBoosts, recordRefusalExtinction, findRefusalExtinction, stageProposal,
    findPassReceipt, runPass, readWatermarkRow, readShadowGateStateRow, listDreamingRecordRows, findRefusalExtinctionRow });
};
