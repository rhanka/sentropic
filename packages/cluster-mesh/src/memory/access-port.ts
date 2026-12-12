// Row 21 (6A-S1c): the R12 /memory access port (MCP-L6). Serves the health
// status with D17=degraded over the neutral scoped store, the session-db
// citation seam on session-front ingest, and the Point 6A write gate over
// DomainBlindRecordEnvelope batches.
//
// Storage contract: the port is storage-agnostic — the host injects the scoped
// store, whose single commitAtomic call carries engram-memory records, the
// neutral L3a scope-outbox-v1 units, aggregate updates (protection markers,
// template heads, drain watermark, causal sequence) and the guard expectations
// in ONE kernel transaction, so a record and its outbox unit commit or roll
// back together and never a memory-specific sidecar store. The production
// binding of that contract to the fenced neutral kernel profiles is composed by
// plan/10 rows 22/28 (api projection / loaders); this file defines the contract
// and enforces every guarantee that is decidable inside it: durable causal
// sequencing and drain watermark, single-flight causal drain before the healthy
// transition, per-record Point 6A protection with a persisted marker, in-
// transaction re-enforcement of every guard decision, and a closed, verified
// session-db citation that never duplicates transcript bytes into engram-memory.
//
// Authority scope note: transport/host authentication and signed-mandate
// verification on the memory path are owned by plan/10 rows 23/24; this port
// performs input validation and the structural Point 6A witness only and does
// not claim cryptographic verification.

import '../modules/topology-guard.js';
import { createHash } from 'node:crypto';
import {
  guardTrackControlledWrite,
  hasTrackAuthorityWitness,
  isSha256Digest,
  trackControlMarkerKey,
  type GuardedWriteRecord,
  type OntologyTemplateEnvelopeRef,
  type Sha256Digest,
  type TrackControlWriteGuardResult,
} from './track-guard.js';

export {
  guardTrackControlledWrite,
  hasTrackAuthorityWitness,
  isSha256Digest,
  readTrackTemplateHead,
  templateHeadKey,
  trackControlMarkerKey,
  TrackGuardError,
} from './track-guard.js';
export type {
  OntologyTemplateEnvelopeRef,
  RefusedConcurrentTemplate,
  Sha256Digest,
  TrackControlWriteGuardResult,
  TrackHeadUpdate,
  TrackRecordDecision,
  TrackTemplateHead,
} from './track-guard.js';

export const MEMORY_ACCESS_NAMESPACE = '/memory' as const;
export const MEMORY_PROJECTION_OUTBOX_KIND = 'memory-projection-outbox' as const;
/** D17: the remote probe budget bounds the degraded transition. */
export const DEFAULT_PROBE_BUDGET_MS = 1500;
/** D17 hard cap: a configured budget above this is capped, never honored. */
export const MAX_PROBE_BUDGET_MS = 1500;

/** Validate and cap the probe budget (never above the 1500 ms maximum). */
export const resolveProbeBudgetMs = (configured: number | undefined): number => {
  if (configured === undefined) return DEFAULT_PROBE_BUDGET_MS;
  if (typeof configured !== 'number' || !Number.isFinite(configured) || configured <= 0) {
    throw new MemoryAccessInputError('probeBudgetMs must be a positive finite number of milliseconds');
  }
  return Math.min(Math.floor(configured), MAX_PROBE_BUDGET_MS);
};

export type MemoryAccessMode = 'embedded-local' | 'external-host';

export type DegradedModeReason =
  | 'remote_unreachable'
  | 'context_service_unavailable'
  | 'remote_auth_expired'
  | 'replication_lag_exceeded';

export interface ClusterMeshMemoryHealthStatus {
  readonly state: 'healthy' | 'degraded';
  readonly mode: MemoryAccessMode;
  readonly degradedReason?: DegradedModeReason;
  readonly degradedSince?: string;
  /** Non-null whenever state === 'degraded' (D17 mandatory dual signaling). */
  readonly userVisibleBanner: string | null;
  readonly pendingOutboxUnits: number;
  readonly localFenceId: string;
}

export type MemoryMetamodelClass =
  | 'raw_event'
  | 'typed_node'
  | 'typed_edge'
  | 'turn_text'
  | 'ontology_template'
  | 'control_verdict'
  | 'context_log'
  | 'context_summary';

export const MEMORY_METAMODEL_CLASSES: readonly MemoryMetamodelClass[] = Object.freeze([
  'raw_event', 'typed_node', 'typed_edge', 'turn_text',
  'ontology_template', 'control_verdict', 'context_log', 'context_summary',
]);

/** First-rank metamodel classes raw session-front ingress may record (D19). */
export const SESSION_FRONT_INGEST_CLASSES: readonly MemoryMetamodelClass[] = Object.freeze(['raw_event', 'turn_text']);

/** Metamodel classes whose records must carry a template reference. */
const TEMPLATE_BOUND_CLASSES: ReadonlySet<MemoryMetamodelClass> = new Set([
  'typed_node', 'typed_edge', 'control_verdict', 'ontology_template',
]);

/** Domain-blind crossing envelope (Point 1B/6A): keyed by metamodel class and
 * template reference, never by a closed list of Track types. */
export interface DomainBlindRecordEnvelope {
  readonly recordId: string;
  readonly metamodelClass: MemoryMetamodelClass;
  readonly templateRef: OntologyTemplateEnvelopeRef | null;
  readonly entityTypeId: string | null;
  readonly payloadBytesUtf8Jcs: string;
  readonly payloadDigestSha256: Sha256Digest;
  readonly trackControlled: boolean;
  readonly idempotencyKey: string;
}

/** The session-db tuple an engram record cites (plus branchEpoch / parentEntryId on forks). */
export interface SessionDbCitation {
  readonly sessionId: string;
  readonly entryId: string;
  readonly ordinal: number;
  readonly contentDigest: Sha256Digest;
  readonly branchEpoch?: number;
  readonly parentEntryId?: string;
}

export interface SessionDbEntry extends SessionDbCitation {
  /** Raw operational transcript: owned by the neutral session-db only. */
  readonly transcriptUtf8?: string;
}

export interface SessionFrontIngestInput {
  readonly citation: SessionDbCitation;
  readonly metamodelClass: MemoryMetamodelClass;
  readonly payloadDigestSha256: Sha256Digest;
  readonly idempotencyKey: string;
  readonly transcriptUtf8?: string;
}

export interface SessionFrontIngestReceipt {
  readonly commitId: string;
  readonly journalCursor: string;
  readonly citation: SessionDbCitation;
  readonly degraded: boolean;
  readonly pendingOutboxUnits: number;
}

/** The complete canonical mutation intent carried by one outbox unit, so the
 * remote consumer can reconstruct and authorize the operation from the unit
 * alone (canonical key, metamodel class, template reference, original
 * idempotency key and the structural authority witness). */
export interface OutboxMutationIntent {
  readonly op: 'write-record' | 'session-front-ingest';
  readonly recordId: string;
  readonly key: string;
  readonly metamodelClass: MemoryMetamodelClass;
  readonly templateRef: OntologyTemplateEnvelopeRef | null;
  readonly entityTypeId: string | null;
  readonly citation?: SessionDbCitation;
  readonly payloadBytesUtf8Jcs: string;
  readonly payloadDigestSha256: Sha256Digest;
  readonly trackControlled: boolean;
  readonly idempotencyKey: string;
  readonly trackAuthorityWitness: unknown | null;
}

/** Port-side outbox draft; the store allocates storeId/fenceId/causalSeq
 * durably inside the commit transaction, in commit order. */
export interface ScopedOutboxUnitDraft {
  readonly idempotencyKey: string;
  readonly intentHash: string;
  readonly kind: typeof MEMORY_PROJECTION_OUTBOX_KIND;
  /** Canonical JSON of the complete OutboxMutationIntent. */
  readonly payloadUtf8Jcs: string;
}

/** One neutral L3a scope-outbox-v1 unit, keyed by (store_id, fence_id, causal_seq, idempotency_key, intent_hash). */
export interface ScopedOutboxUnit extends ScopedOutboxUnitDraft {
  readonly storeId: string;
  readonly fenceId: string;
  readonly causalSeq: number;
}

/** A guard expectation re-enforced INSIDE the commit transaction, closing the
 * TOCTOU window between the port's decision read and the commit. */
export type MemoryCommitGuard =
  | { readonly kind: 'incumbent-hash'; readonly key: string; readonly contentHash: string | null }
  | { readonly kind: 'aggregate-version'; readonly key: string; readonly version: number };

export interface MemoryStoreRecord {
  readonly key: string;
  readonly bytes: { readonly format: 'utf8'; readonly data: string };
  readonly contentHash: string;
}

export interface MemoryAggregateUpdate {
  readonly key: string;
  readonly version: number;
  readonly value: { readonly format: 'utf8'; readonly data: string };
}

export interface MemoryRemoteEndpointPort {
  /** Bounded probe; rejects when the remote endpoint is unreachable. */
  probe(timeoutMs: number): Promise<void>;
}

/** The scoped store: one commitAtomic call carries engram-memory records, outbox
 * units, aggregate updates and guard expectations together in one transaction. */
export interface MemoryScopedStorePort {
  commitAtomic(input: {
    readonly records?: readonly MemoryStoreRecord[];
    readonly outboxUnits?: readonly ScopedOutboxUnitDraft[];
    readonly updates?: readonly MemoryAggregateUpdate[];
    readonly guards?: readonly MemoryCommitGuard[];
    readonly idempotencyKey: string;
  }): Promise<{
    readonly commitId: string;
    readonly journalCursor: string;
    /** Units as allocated by the store, with their durable causal sequences. */
    readonly units: readonly ScopedOutboxUnit[];
  }>;
  readRecord(key: string): Promise<MemoryStoreRecord | null>;
  readAggregate(key: string): Promise<{
    readonly version: number;
    readonly value: { readonly format: string; readonly data: string };
  } | null>;
  /** Pending outbox units after a causal sequence, in ascending causal order. */
  readOutboxUnits(afterCausalSeq: number): Promise<readonly ScopedOutboxUnit[]>;
}

export interface SessionDbPort {
  writeEntry(entry: SessionDbEntry): Promise<void>;
  readEntry(sessionId: string, entryId: string): Promise<SessionDbEntry | null>;
}

export type MemoryAccessAuditEvent =
  | {
    readonly event: 'memory.access.degraded_entered';
    readonly auditId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly degradedReason: DegradedModeReason;
    readonly degradedSince: string;
    readonly storeId: string;
    readonly fenceId: string;
  }
  | {
    readonly event: 'memory.access.degraded_recovered';
    readonly auditId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly storeId: string;
    readonly fenceId: string;
    readonly drainedUnits: number;
  }
  | {
    readonly event: 'track.control.conflict_routed';
    readonly auditId: string;
    readonly tenantId: string;
    readonly workspaceId: string;
    readonly recordId: string;
    readonly proposalId: string;
    readonly resolutionAuthority: 'track';
  };

/** Audit event as emitted by the port, before the scope-bound identity is attached. */
type MemoryAccessAuditEventInput =
  | {
    readonly event: 'memory.access.degraded_entered';
    readonly degradedReason: DegradedModeReason;
    readonly degradedSince: string;
    readonly storeId: string;
    readonly fenceId: string;
  }
  | {
    readonly event: 'memory.access.degraded_recovered';
    readonly storeId: string;
    readonly fenceId: string;
    readonly drainedUnits: number;
  }
  | {
    readonly event: 'track.control.conflict_routed';
    readonly recordId: string;
    readonly proposalId: string;
    readonly resolutionAuthority: 'track';
  };

export class MemoryAccessInputError extends Error {
  readonly code = 'invalid_schema' as const;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryAccessInputError';
  }
}

/** A guard expectation failed inside the commit transaction: the transaction
 * rolled back entirely, so nothing was committed. */
export class MemoryCommitGuardError extends Error {
  readonly code = 'commit_guard_failed' as const;
  constructor(readonly failures: readonly { readonly guard: MemoryCommitGuard; readonly detail: string }[]) {
    super(`commit guard failed: ${failures.map((failure) => failure.detail).join('; ')}`);
    this.name = 'MemoryCommitGuardError';
  }
}

/** D17: the local fenced store refused a commit while degraded — the 503 the hosts fail closed on. */
export class ClusterMeshMemoryDegradedError extends Error {
  readonly code = 'cluster_mesh_memory_degraded' as const;
  readonly retriable = true;
  constructor(message: string) {
    super(message);
    this.name = 'ClusterMeshMemoryDegradedError';
  }
}

export interface MemoryWriteReceipt extends TrackControlWriteGuardResult {
  readonly commitId: string;
  readonly journalCursor: string;
}

export interface MemoryAccessPortOptions {
  readonly mode: MemoryAccessMode;
  readonly store: MemoryScopedStorePort;
  readonly sessionDb: SessionDbPort;
  readonly remote: MemoryRemoteEndpointPort;
  readonly storeId: string;
  readonly fenceId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly clock?: () => string;
  readonly probeBudgetMs?: number;
  /** Mandatory structured audit sink (D17 dual signaling); scope-bound identity rides on every event. */
  readonly audit: (event: MemoryAccessAuditEvent) => void;
  /** Spec 6B drain handoff: applies one outbox unit remotely, in causal order.
   * Mandatory: without it the port never acknowledges a unit and never leaves degraded. */
  readonly drainUnit: (unit: ScopedOutboxUnit) => Promise<void>;
}

export interface MemoryAccessPort {
  status(): ClusterMeshMemoryHealthStatus;
  refreshHealth(): Promise<ClusterMeshMemoryHealthStatus>;
  ingestSessionTurn(input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt>;
  writeRecords(envelopes: readonly DomainBlindRecordEnvelope[]): Promise<MemoryWriteReceipt>;
}

const sha256Digest = (data: string): Sha256Digest =>
  `sha256:${createHash('sha256').update(data, 'utf8').digest('hex')}`;

const drainWatermarkKey = (storeId: string, fenceId: string): string =>
  JSON.stringify(['memory-projection-outbox-drain-v1', storeId, fenceId]);

const METAMODEL_FAMILY: Readonly<Record<MemoryMetamodelClass, string>> = {
  raw_event: 'memory-record-v1',
  turn_text: 'memory-record-v1',
  context_log: 'memory-record-v1',
  context_summary: 'memory-record-v1',
  typed_node: 'memory-metamodel-node-v1',
  typed_edge: 'memory-metamodel-edge-v1',
  control_verdict: 'memory-control-verdict-v1',
  ontology_template: 'memory-ontology-template-v1',
};

const recordKeyFor = (envelope: DomainBlindRecordEnvelope): string => {
  const ref = envelope.templateRef;
  if (ref) {
    return JSON.stringify([
      METAMODEL_FAMILY[envelope.metamodelClass], ref.lineage, ref.templateId,
      ref.templateVersion, ref.templateDigestSha256, envelope.recordId,
    ]);
  }
  return JSON.stringify(['memory-record-v1', envelope.recordId]);
};

const CITATION_KEYS: readonly string[] = Object.freeze([
  'sessionId', 'entryId', 'ordinal', 'contentDigest', 'branchEpoch', 'parentEntryId',
]);

/** A closed citation object holding exclusively the six permitted fields. */
const closedCitation = (citation: SessionDbCitation): SessionDbCitation => ({
  sessionId: citation.sessionId,
  entryId: citation.entryId,
  ordinal: citation.ordinal,
  contentDigest: citation.contentDigest,
  ...(citation.branchEpoch !== undefined ? { branchEpoch: citation.branchEpoch } : {}),
  ...(citation.parentEntryId !== undefined ? { parentEntryId: citation.parentEntryId } : {}),
});

const validateCitation = (citation: SessionDbCitation): void => {
  if (typeof citation !== 'object' || citation === null
    || typeof citation.sessionId !== 'string' || citation.sessionId.length === 0
    || typeof citation.entryId !== 'string' || citation.entryId.length === 0
    || !Number.isSafeInteger(citation.ordinal) || citation.ordinal <= 0
    || !isSha256Digest(citation.contentDigest)) {
    throw new MemoryAccessInputError(
      'session-front ingest requires the (session_id, entry_id, ordinal, content_digest) citation tuple',
    );
  }
  // Closed shape: unknown properties (including any transcript-bearing one) are rejected.
  for (const key of Object.keys(citation)) {
    if (!CITATION_KEYS.includes(key)) {
      throw new MemoryAccessInputError(`citation rejects unknown property '${key}'`);
    }
  }
  // Fork metadata is validated, and branchEpoch / parentEntryId come as a pair.
  const hasEpoch = citation.branchEpoch !== undefined;
  const hasParent = citation.parentEntryId !== undefined;
  if (hasEpoch !== hasParent) {
    throw new MemoryAccessInputError('fork citation requires both branchEpoch and parentEntryId');
  }
  if (hasEpoch) {
    if (!Number.isSafeInteger(citation.branchEpoch) || (citation.branchEpoch as number) < 1
      || typeof citation.parentEntryId !== 'string' || citation.parentEntryId.length === 0) {
      throw new MemoryAccessInputError('fork citation metadata is malformed');
    }
  }
};

const isCanonicalJsonObject = (payload: string): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new MemoryAccessInputError('record payload is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MemoryAccessInputError('record payload must be a JSON object');
  }
  if (JSON.stringify(value) !== payload) {
    throw new MemoryAccessInputError('record payload is not canonical JSON');
  }
  return value as Record<string, unknown>;
};

const validateEnvelope = (envelope: DomainBlindRecordEnvelope): void => {
  if (typeof envelope !== 'object' || envelope === null
    || typeof envelope.recordId !== 'string' || envelope.recordId.length === 0
    || !MEMORY_METAMODEL_CLASSES.includes(envelope.metamodelClass)
    || typeof envelope.payloadBytesUtf8Jcs !== 'string'
    || !isSha256Digest(envelope.payloadDigestSha256)
    || envelope.payloadDigestSha256 !== sha256Digest(envelope.payloadBytesUtf8Jcs)
    || typeof envelope.idempotencyKey !== 'string' || envelope.idempotencyKey.length === 0) {
    throw new MemoryAccessInputError('record envelope fails validation or its payload digest');
  }
  isCanonicalJsonObject(envelope.payloadBytesUtf8Jcs);
  const ref = envelope.templateRef;
  if (ref !== null && ref !== undefined
    && (typeof ref !== 'object'
      || typeof ref.lineage !== 'string' || ref.lineage.length === 0
      || typeof ref.templateId !== 'string' || ref.templateId.length === 0
      || typeof ref.templateVersion !== 'string' || ref.templateVersion.length === 0
      || !isSha256Digest(ref.templateDigestSha256))) {
    throw new MemoryAccessInputError('template reference fails validation');
  }
  if (TEMPLATE_BOUND_CLASSES.has(envelope.metamodelClass) && ref === null) {
    throw new MemoryAccessInputError(`${envelope.metamodelClass} records require a template reference`);
  }
};

export const createMemoryAccessPort = (options: MemoryAccessPortOptions): MemoryAccessPort => {
  if (!options || typeof options !== 'object') throw new MemoryAccessInputError('memory access port requires options');
  for (const [name, value] of Object.entries({
    store: options.store, sessionDb: options.sessionDb, remote: options.remote,
  })) {
    if (typeof value !== 'object' || value === null) {
      throw new MemoryAccessInputError(`memory access port requires the ${name} port`);
    }
  }
  for (const [name, value] of Object.entries({
    storeId: options.storeId, fenceId: options.fenceId, tenantId: options.tenantId, workspaceId: options.workspaceId,
  })) {
    if (typeof value !== 'string' || value.length === 0) {
      throw new MemoryAccessInputError(`memory access port requires a non-empty ${name}`);
    }
  }
  if (typeof options.audit !== 'function') {
    throw new MemoryAccessInputError('memory access port requires the mandatory structured audit sink');
  }
  if (typeof options.drainUnit !== 'function') {
    // Without a valid drain handoff the port could acknowledge undelivered
    // units; refuse construction instead (never drop an outbox unit).
    throw new MemoryAccessInputError('memory access port requires the drainUnit handoff');
  }
  const clock = options.clock ?? (() => new Date().toISOString());
  const budget = resolveProbeBudgetMs(options.probeBudgetMs);
  let state: 'healthy' | 'degraded' = 'healthy';
  let degradedReason: DegradedModeReason | undefined;
  let degradedSince: string | undefined;
  let auditSeq = 0;
  // Durable recovery state, hydrated from the store (never rebuilt from memory):
  // the drain watermark and the pending backlog survive a process restart.
  let hydrated = false;
  let watermark = 0;
  let watermarkVersion = 0;
  let pending: readonly ScopedOutboxUnit[] = [];

  const auditId = (): string => `${options.storeId}/${options.fenceId}/audit-${++auditSeq}`;
  const emitAudit = (event: MemoryAccessAuditEventInput): void => {
    options.audit({
      ...event,
      auditId: auditId(),
      tenantId: options.tenantId,
      workspaceId: options.workspaceId,
    });
  };

  const banner = (): string | null => (state === 'degraded'
    ? `[DEGRADED MEMORY] Remote cluster-mesh sync unreachable (${degradedReason} since ${degradedSince}); `
      + 'operating on local fenced store with queued L3a outbox.'
    : null);

  const status = (): ClusterMeshMemoryHealthStatus => ({
    state,
    mode: options.mode,
    ...(state === 'degraded' && degradedReason !== undefined
      ? { degradedReason, ...(degradedSince !== undefined ? { degradedSince } : {}) }
      : {}),
    userVisibleBanner: banner(),
    pendingOutboxUnits: pending.length,
    localFenceId: options.fenceId,
  });

  const enterDegraded = (reason: DegradedModeReason): void => {
    state = 'degraded';
    degradedReason = reason;
    degradedSince = clock();
    emitAudit({
      event: 'memory.access.degraded_entered',
      degradedReason: reason,
      degradedSince,
      storeId: options.storeId,
      fenceId: options.fenceId,
    });
  };

  const hydrate = async (): Promise<void> => {
    if (hydrated) return;
    const row = await options.store.readAggregate(drainWatermarkKey(options.storeId, options.fenceId));
    const parsed = row ? Number(row.value.data) : 0;
    // A malformed watermark fails safe: re-drain from zero, which the drain
    // contract makes idempotent (units are keyed by causal_seq + intent hash).
    watermark = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    watermarkVersion = row?.version ?? 0;
    pending = [...await options.store.readOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
    hydrated = true;
  };

  const reloadPending = async (): Promise<void> => {
    pending = [...await options.store.readOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
  };

  let drainInFlight: Promise<number> | null = null;
  /** Single-flight causal drain: concurrent refreshes share one drain pass, the
   * durable watermark advances only after confirmed remote application of each
   * unit, and the backlog is reconciled before the pass completes so a write
   * committed during the drain is never stranded. */
  const drainOutbox = async (): Promise<number> => {
    if (drainInFlight) return drainInFlight;
    drainInFlight = (async () => {
      try {
        await hydrate();
        let drained = 0;
        for (;;) {
          const units = [...await options.store.readOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
          if (units.length === 0) break;
          for (const unit of units) {
            await options.drainUnit(unit);
            await options.store.commitAtomic({
              idempotencyKey: `drain:${options.storeId}:${options.fenceId}:${unit.causalSeq}`,
              updates: [{
                key: drainWatermarkKey(options.storeId, options.fenceId),
                version: watermarkVersion + 1,
                value: { format: 'utf8', data: String(unit.causalSeq) },
              }],
            });
            watermark = unit.causalSeq;
            watermarkVersion += 1;
            drained += 1;
          }
        }
        await reloadPending();
        return drained;
      } finally {
        drainInFlight = null;
      }
    })();
    return drainInFlight;
  };

  let refreshInFlight: Promise<ClusterMeshMemoryHealthStatus> | null = null;
  const refreshHealth = async (): Promise<ClusterMeshMemoryHealthStatus> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        await hydrate();
        let reachable = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            options.remote.probe(budget),
            new Promise<never>((_, reject) => {
              // Referenced (not unref'd) so the bounded transition completes
              // before process exit; the budget cap bounds the hold to <= 1500 ms.
              timer = setTimeout(() => reject(new Error('remote probe budget exceeded')), budget);
            }),
          ]);
          reachable = true;
        } catch {
          reachable = false;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
        if (!reachable) {
          if (state === 'healthy') enterDegraded('remote_unreachable');
          return status();
        }
        // Drain outstanding units whenever the remote is reachable, regardless
        // of the previous in-memory health state (restart-safe recovery). A
        // failed handoff acknowledges nothing: the backlog stays pending and a
        // degraded state is retained (fail closed, retriable).
        let drained = 0;
        let drainSucceeded = true;
        try {
          drained = await drainOutbox();
        } catch {
          // The remote application failed: fail closed into degraded (the
          // handoff could not confirm delivery), acknowledge nothing and keep
          // the backlog pending.
          drainSucceeded = false;
          if (state === 'healthy') enterDegraded('remote_unreachable');
          await reloadPending();
        }
        if (state === 'degraded' && drainSucceeded) {
          state = 'healthy';
          degradedReason = undefined;
          degradedSince = undefined;
          emitAudit({
            event: 'memory.access.degraded_recovered',
            storeId: options.storeId,
            fenceId: options.fenceId,
            drainedUnits: drained,
          });
        }
        return status();
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };

  const commitLocally = async (input: Parameters<MemoryScopedStorePort['commitAtomic']>[0]): Promise<{
    commitId: string;
    journalCursor: string;
    units: readonly ScopedOutboxUnit[];
  }> => {
    try {
      return await options.store.commitAtomic(input);
    } catch (error) {
      if (state === 'degraded'
        && !(error instanceof MemoryAccessInputError)
        && !(error instanceof MemoryCommitGuardError)) {
        throw new ClusterMeshMemoryDegradedError('local fenced store refused the commit while degraded');
      }
      throw error;
    }
  };

  const ingestSessionTurn = async (input: SessionFrontIngestInput): Promise<SessionFrontIngestReceipt> => {
    if (typeof input !== 'object' || input === null) throw new MemoryAccessInputError('ingest body must be an object');
    validateCitation(input.citation);
    if (!SESSION_FRONT_INGEST_CLASSES.includes(input.metamodelClass)) {
      throw new MemoryAccessInputError('session-front raw ingress is restricted to raw_event and turn_text anchors');
    }
    if (!isSha256Digest(input.payloadDigestSha256)
      || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
      throw new MemoryAccessInputError('ingest requires a payload digest and an idempotency key');
    }
    const transcript = input.transcriptUtf8;
    if (transcript !== undefined && typeof transcript !== 'string') {
      throw new MemoryAccessInputError('transcriptUtf8 must be a string');
    }
    const citation = closedCitation(input.citation);
    if (transcript !== undefined && sha256Digest(transcript) !== citation.contentDigest) {
      throw new MemoryAccessInputError('citation content_digest does not match the transcript bytes');
    }
    await hydrate();
    // The raw transcript belongs to the neutral session-db only; engram-memory
    // receives the citation tuple, never the operational stream bytes (D19/D28).
    await options.sessionDb.writeEntry({
      ...citation,
      ...(transcript !== undefined ? { transcriptUtf8: transcript } : {}),
    });
    // Verify the tuple against the authoritative sealed session entry: ordinal,
    // content digest and fork lineage must match what session-db actually holds.
    const entry = await options.sessionDb.readEntry(citation.sessionId, citation.entryId);
    if (!entry
      || entry.ordinal !== citation.ordinal
      || entry.contentDigest !== citation.contentDigest
      || entry.branchEpoch !== citation.branchEpoch
      || entry.parentEntryId !== citation.parentEntryId
      || (transcript !== undefined && entry.transcriptUtf8 !== transcript)) {
      throw new MemoryAccessInputError('citation does not match the authoritative session-db entry');
    }
    const recordKey = JSON.stringify([
      'memory-record-v1', 'session-front', citation.sessionId, citation.entryId, String(citation.ordinal),
    ]);
    const recordValue = JSON.stringify({
      metamodelClass: input.metamodelClass,
      citation,
      payloadDigestSha256: input.payloadDigestSha256,
      contentRef: 'session-db',
    });
    const record: MemoryStoreRecord = {
      key: recordKey,
      bytes: { format: 'utf8', data: recordValue },
      contentHash: sha256Digest(recordValue),
    };
    const intent: OutboxMutationIntent = {
      op: 'session-front-ingest',
      recordId: recordKey,
      key: recordKey,
      metamodelClass: input.metamodelClass,
      templateRef: null,
      entityTypeId: null,
      citation,
      payloadBytesUtf8Jcs: recordValue,
      payloadDigestSha256: sha256Digest(recordValue),
      trackControlled: false,
      idempotencyKey: input.idempotencyKey,
      trackAuthorityWitness: null,
    };
    const intentJson = JSON.stringify(intent);
    const receipt = await commitLocally({
      records: [record],
      outboxUnits: [{
        idempotencyKey: input.idempotencyKey,
        intentHash: sha256Digest(intentJson),
        kind: MEMORY_PROJECTION_OUTBOX_KIND,
        payloadUtf8Jcs: intentJson,
      }],
      idempotencyKey: `ingest:${input.idempotencyKey}`,
    });
    await reloadPending();
    return {
      commitId: receipt.commitId,
      journalCursor: receipt.journalCursor,
      citation,
      degraded: state === 'degraded',
      pendingOutboxUnits: pending.length,
    };
  };

  const writeRecords = async (envelopes: readonly DomainBlindRecordEnvelope[]): Promise<MemoryWriteReceipt> => {
    if (!Array.isArray(envelopes)) throw new MemoryAccessInputError('write batch must be an array');
    for (const envelope of envelopes) validateEnvelope(envelope);
    // Ambiguous duplicate identities are rejected outright: guard decisions are
    // bound to canonical storage keys, never to a record-id set.
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    for (const envelope of envelopes) {
      if (seenIds.has(envelope.recordId)) {
        throw new MemoryAccessInputError(`batch contains a duplicate recordId '${envelope.recordId}'`);
      }
      const key = recordKeyFor(envelope);
      if (seenKeys.has(key)) {
        throw new MemoryAccessInputError(`batch contains a duplicate canonical record key for '${envelope.recordId}'`);
      }
      seenIds.add(envelope.recordId);
      seenKeys.add(key);
    }
    await hydrate();

    // Decide, then re-enforce every decision inside the commit transaction.
    // A guard failure rolls the whole transaction back and is retried once
    // against fresh state; after that the write fails closed.
    let guard: TrackControlWriteGuardResult | null = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const records: GuardedWriteRecord[] = envelopes.map((envelope) => ({
        recordId: envelope.recordId,
        key: recordKeyFor(envelope),
        payloadBytesUtf8Jcs: envelope.payloadBytesUtf8Jcs,
        payloadDigestSha256: envelope.payloadDigestSha256,
        trackControlled: envelope.trackControlled,
        idempotencyKey: envelope.idempotencyKey,
      }));
      const templates = envelopes
        .filter((envelope) => envelope.metamodelClass === 'ontology_template' && envelope.templateRef !== null)
        .map((envelope) => envelope.templateRef as OntologyTemplateEnvelopeRef);
      guard = await guardTrackControlledWrite({ records, templates, store: options.store });
      const decisionByKey = new Map(guard.recordDecisions.map((decision) => [decision.key, decision]));
      const refusedRefs = new Set(guard.refusedConcurrentTemplates.map((entry) => entry.templateRef));
      const isRefusedTemplate = (envelope: DomainBlindRecordEnvelope): boolean =>
        envelope.templateRef !== null && refusedRefs.has(envelope.templateRef);

      const memoryRecords: MemoryStoreRecord[] = [];
      const updates: MemoryAggregateUpdate[] = [];
      const commitGuards: MemoryCommitGuard[] = [];
      const outboxDrafts: ScopedOutboxUnitDraft[] = [];
      const stagedProposalIds: string[] = [];
      // The receipt reports the finalized transactional decision per record,
      // never the pre-batch guard view: refused template IDs cannot appear in
      // committedRecordIds, and head updates are conditioned on acceptance.
      const committedIds: string[] = [];
      const preservedIds: string[] = [];

      for (const envelope of envelopes) {
        const key = recordKeyFor(envelope);
        const decision = decisionByKey.get(key);
        if (!decision) throw new MemoryAccessInputError('guard decision missing for a batch record');
        const refusedTemplate = isRefusedTemplate(envelope);
        if (decision.commit && !refusedTemplate) {
          committedIds.push(envelope.recordId);
          memoryRecords.push({
            key,
            bytes: { format: 'utf8', data: envelope.payloadBytesUtf8Jcs },
            contentHash: envelope.payloadDigestSha256,
          });
          if (decision.incumbentContentHash !== null) {
            commitGuards.push({ kind: 'incumbent-hash', key, contentHash: decision.incumbentContentHash });
          }
          if (envelope.trackControlled) {
            // Persist authoritative protection metadata independently of the
            // caller-controlled payload, in the same atomic commit.
            const markerKey = trackControlMarkerKey(key);
            const markerValue = JSON.stringify({
              recordId: envelope.recordId,
              contentHash: envelope.payloadDigestSha256,
              trackControlled: true,
            });
            updates.push({ key: markerKey, version: decision.markerVersion + 1, value: { format: 'utf8', data: markerValue } });
            commitGuards.push({ kind: 'aggregate-version', key: markerKey, version: decision.markerVersion });
          }
          const payload = JSON.parse(envelope.payloadBytesUtf8Jcs) as Record<string, unknown>;
          const witness = envelope.trackControlled && hasTrackAuthorityWitness(payload, decision.incumbentContentHash ?? '')
            ? payload['trackControl']
            : null;
          const intent: OutboxMutationIntent = {
            op: 'write-record',
            recordId: envelope.recordId,
            key,
            metamodelClass: envelope.metamodelClass,
            templateRef: envelope.templateRef,
            entityTypeId: envelope.entityTypeId,
            payloadBytesUtf8Jcs: envelope.payloadBytesUtf8Jcs,
            payloadDigestSha256: envelope.payloadDigestSha256,
            trackControlled: envelope.trackControlled,
            idempotencyKey: envelope.idempotencyKey,
            trackAuthorityWitness: witness,
          };
          const intentJson = JSON.stringify(intent);
          outboxDrafts.push({
            idempotencyKey: envelope.idempotencyKey,
            intentHash: sha256Digest(intentJson),
            kind: MEMORY_PROJECTION_OUTBOX_KIND,
            payloadUtf8Jcs: intentJson,
          });
        } else {
          if (!refusedTemplate) preservedIds.push(envelope.recordId);
          // Colliding payloads and refused templates are staged as
          // non-authoritative proposals with a stable, unique operation-derived
          // identity, so zero offline work is lost and Track decides.
          const status = refusedTemplate ? 'refused_concurrent_template' : 'conflict_pending_track_control';
          const proposalKey = JSON.stringify(['memory-record-v1', 'proposal', envelope.recordId, envelope.idempotencyKey]);
          const staged = JSON.stringify({
            ...(JSON.parse(envelope.payloadBytesUtf8Jcs) as Record<string, unknown>),
            status,
            trackControlled: false,
            incumbentRecordId: envelope.recordId,
            resolutionAuthority: 'track',
          });
          memoryRecords.push({
            key: proposalKey,
            bytes: { format: 'utf8', data: staged },
            // Hash the actual persisted bytes, not the original payload.
            contentHash: sha256Digest(staged),
          });
          commitGuards.push({ kind: 'incumbent-hash', key, contentHash: decision.incumbentContentHash });
          stagedProposalIds.push(`${status}:${envelope.recordId}:${envelope.idempotencyKey}`);
          emitAudit({
            event: 'track.control.conflict_routed',
            recordId: envelope.recordId,
            proposalId: `${status}:${envelope.recordId}:${envelope.idempotencyKey}`,
            resolutionAuthority: 'track',
          });
        }
      }

      // Accepted track template registrations advance the durable head in the
      // same atomic commit; the in-transaction aggregate-version guard makes the
      // predecessor check TOCTOU-free (a competing head fails the commit).
      for (const headUpdate of guard.templateHeadUpdates) {
        updates.push({
          key: headUpdate.key,
          version: headUpdate.observedVersion + 1,
          value: {
            format: 'utf8',
            data: JSON.stringify({
              templateVersion: headUpdate.templateVersion,
              templateDigestSha256: headUpdate.templateDigestSha256,
            }),
          },
        });
        commitGuards.push({ kind: 'aggregate-version', key: headUpdate.key, version: headUpdate.observedVersion });
      }

      if (memoryRecords.length === 0 && outboxDrafts.length === 0 && updates.length === 0) {
        // An entirely refused batch commits nothing (the kernel refuses empty
        // transactions); the guard result alone carries the routing decision.
        return {
          ...guard,
          committedRecordIds: committedIds,
          preservedTrackControlledIds: preservedIds,
          stagedConflictProposalIds: stagedProposalIds,
          commitId: 'none',
          journalCursor: 'none',
        };
      }
      try {
        const receipt = await commitLocally({
          records: memoryRecords,
          outboxUnits: outboxDrafts,
          updates,
          guards: commitGuards,
          // Unambiguous canonical batch identity: a hash of the JSON array of
          // operation idempotency keys, never a comma join.
          idempotencyKey: `write:${sha256Digest(JSON.stringify(envelopes.map((envelope) => envelope.idempotencyKey)))}`,
        });
        await reloadPending();
        return {
          ...guard,
          committedRecordIds: committedIds,
          preservedTrackControlledIds: preservedIds,
          stagedConflictProposalIds: stagedProposalIds,
          commitId: receipt.commitId,
          journalCursor: receipt.journalCursor,
        };
      } catch (error) {
        if (error instanceof MemoryCommitGuardError && attempt === 0) continue;
        throw error;
      }
    }
    throw new MemoryAccessInputError('unreachable guard retry state');
  };

  return Object.freeze({ status, refreshHealth, ingestSessionTurn, writeRecords });
};
