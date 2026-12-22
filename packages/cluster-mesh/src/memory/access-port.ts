// Row 21 (6A-S1c): the R12 /memory access port (MCP-L6). Serves the health
// status with D17=degraded over the neutral scoped store, the session-db
// citation seam on session-front ingest, and the Point 6A write gate over
// DomainBlindRecordEnvelope batches.
//
// Storage contract: the port is storage-agnostic — the host injects the scoped
// store, whose single commitAtomic call carries engram-memory records, the
// neutral L3a scope-outbox-v1 units, aggregate updates (protection markers,
// template heads, drain watermark, causal sequence, drain lease) and the guard
// expectations in ONE kernel transaction, so a record and its outbox unit commit
// or roll back together and never a memory-specific sidecar store. The enabled
// /memory namespace composition refuses to mount without the storage kernel's
// atomic neutral-outbox capability (compose/memory.ts); rows 22/28 wire the
// production kernels and loaders behind that contract.
//
// Authority contract (fail closed as shipped): every write path — and every
// Point 6A gate decision — refuses unless the request carries a mandate carrier
// that the row-20 cryptographic verifier (verifyH2AMandateCarrier over the
// injected H2AMandateTrustRootPort) accepts. Caller-supplied mandate data alone
// is never sufficient: the structural witness in a payload never authorizes a
// Track-controlled transition without the cryptographically verified
// track:control right. Rows 23/24/28 may relax the transport wiring; as shipped,
// this port refuses rather than expose a guarantee it does not enforce.

import '../modules/topology-guard.js';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import {
  verifyH2AMandateCarrier,
  type H2AMandateTrustRootPort,
  type VerifiedH2AMandateV1,
} from '../runtime/h2a-mandate-verifier.js';
import {
  conflictProposalKey,
  guardTrackControlledWrite,
  hasTrackAuthorityWitness,
  isSha256Digest,
  trackControlMarkerKey,
  type GuardedWriteRecord,
  type OntologyTemplateEnvelopeRef,
  type Sha256Digest,
  type TemplateRegistration,
  type TrackControlWriteGuardResult,
} from './track-guard.js';

export {
  conflictProposalKey,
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
  TemplateRegistration,
  TrackControlWriteGuardResult,
  TrackGuardAuthority,
  TrackHeadUpdate,
  TrackRecordDecision,
  TrackTemplateHead,
} from './track-guard.js';

// The production bindings of this port on the durable session-db kernel.
export {
  createKernelMemoryStore, createKernelSessionDb, createSessionCallerDirectory, sealedTurnRecord, SessionCallerMismatchError,
  type KernelMemoryStoreOptions, type SessionCallerDirectory,
} from './kernel-bindings.js';

export const MEMORY_ACCESS_NAMESPACE = '/memory' as const;
export const MEMORY_PROJECTION_OUTBOX_KIND = 'memory-projection-outbox' as const;
/** D17: the remote probe budget bounds the degraded transition. */
export const DEFAULT_PROBE_BUDGET_MS = 1500;
/** D17 hard cap: a configured budget above this is capped, never honored. */
export const MAX_PROBE_BUDGET_MS = 1500;
/** Default durable drain-lease duration: one drain owner per (storeId, fenceId). */
export const DEFAULT_DRAIN_LEASE_MS = 30_000;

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

/** The request's mandate carrier, as read from the transport by the caller
 * (for example the X-Sentropic-H2A-Mandate header through
 * readH2AMandateCarrier). The port itself performs the cryptographic
 * verification: a bare carrier value is never trusted, it is verified. */
export interface MemoryAccessAuthorityRequest {
  readonly carrier: unknown;
}

/** The verified authority object as summarized into outbox intents, produced by
 * the row-20 mandate verifier — never reconstructed from caller data. */
export interface OutboxVerifiedAuthority {
  readonly mandateId: string;
  readonly instance: string;
  readonly role: VerifiedH2AMandateV1['role'];
  readonly rights: readonly string[];
  readonly envelopeDigest: string;
  readonly authorityKind: 'instance' | 'quorum';
  readonly signers: readonly string[];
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
 * remote consumer can reconstruct, authorize and enforce Point 6A on the
 * operation from the unit alone (canonical key, metamodel class, template
 * reference, original idempotency key, the structural authority witness and
 * the verified authority of the admitting port). */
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
  readonly verifiedAuthority: OutboxVerifiedAuthority;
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

/** The storage kernel's atomic neutral-outbox capability for the scoped store:
 * produced by the kernel's bound runtime (capability('scope-outbox-v1')), never
 * fabricated by the caller. The access port is constructed WITH this artifact
 * (provenance bound at construction, B2) and composition accepts only the
 * identical artifact the port was constructed with. */
export interface AtomicNeutralOutboxCapability {
  readonly profile: 'scope-outbox-v1';
  readonly version: string;
  readonly digest: string;
  /** The kernel-bound profile ports (read, checkpoint, inspect, ...). */
  readonly port: Readonly<Record<string, unknown>>;
}

/** The scoped store: one commitAtomic call carries engram-memory records, outbox
 * units, aggregate updates and guard expectations together in one transaction.
 * Store implementations classify their own failures: MemoryStoreTransientError
 * for transient faults (retriable), anything else is treated as permanent. */
export interface MemoryScopedStorePort {
  /** The bound runtime's own scope-outbox-v1 capability artifact, when the
   * store adapter can name it; port construction rejects a capability that
   * is not this identical artifact. */
  readonly outboxCapability?: AtomicNeutralOutboxCapability;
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
  /** Atomic insert-or-confirm on the (sessionId, entryId, ordinal) identity
   * (B11 contract): the first seal wins durably; a concurrent identical seal
   * confirms (resolves without rewriting); a divergent seal under the same
   * identity is refused (rejects) and NEVER overwrites the sealed entry. */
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
  readonly retriable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryAccessInputError';
  }
}

/** The mandate carrier is absent or fails cryptographic verification: the write
 * is refused (HTTP 401). Never retriable — a retry needs a valid mandate. */
export class MemoryAccessUnauthorizedError extends Error {
  readonly code = 'authority_unverified' as const;
  readonly retriable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryAccessUnauthorizedError';
  }
}

/** A transient storage fault (lock contention, retryable IO): mapped to the D17
 * degraded error (retriable). Store implementations throw this deliberately. */
export class MemoryStoreTransientError extends Error {
  readonly code = 'memory_store_transient' as const;
  readonly retriable = true;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryStoreTransientError';
  }
}

/** A permanent storage failure. Unknown store errors are classified this way:
 * the public API never advertises a retry guarantee it cannot establish. */
export class MemoryStorePermanentError extends Error {
  readonly code = 'memory_store_permanent' as const;
  readonly retriable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryStorePermanentError';
  }
}

/** The neutral session-db refused the operation: classified, fail closed. */
export class MemorySessionDbError extends Error {
  readonly code = 'session_db_refused' as const;
  readonly retriable = false;
  constructor(message: string) {
    super(message);
    this.name = 'MemorySessionDbError';
  }
}

/** The workspace has not opted in to memory: the citation ingest recorded
 * nothing (HTTP 403). Permanent — the opt-in is a governance act. */
export class MemoryWorkspaceNotEnrolledError extends Error {
  readonly code = 'memory_workspace_not_enrolled' as const;
  readonly retriable = false;
  constructor() {
    super('the workspace has not opted in to memory');
    this.name = 'MemoryWorkspaceNotEnrolledError';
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
  /** The bound storage runtime's scope-outbox-v1 capability artifact (B2):
   * required at construction — atomic neutral-outbox support is a
   * construction invariant of this port, never a caller assertion. */
  readonly outbox: AtomicNeutralOutboxCapability;
  readonly sessionDb: SessionDbPort;
  readonly remote: MemoryRemoteEndpointPort;
  /** The H2A mandate trust root (row 20): every write is verified against it. */
  readonly trustRoot: H2AMandateTrustRootPort;
  readonly storeId: string;
  readonly fenceId: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  /** The durable workspace opt-in of this deployment (MEM-C1). Required: the
   * citation ingest records nothing for a workspace that has not opted in,
   * exactly as the session journal and the host adapter already refuse it. */
  readonly isEnrolled: () => Promise<boolean>;
  readonly clock?: () => string;
  readonly probeBudgetMs?: number;
  /** Durable drain-lease duration (one drain owner per scope); default 30 s. */
  readonly drainLeaseMs?: number;
  /** Mandatory structured audit sink (D17 dual signaling); scope-bound identity rides on every event.
   * Delivery is at-least-once and in order: a throwing sink never loses an
   * event — undelivered notifications are buffered and retried on the next emit. */
  readonly audit: (event: MemoryAccessAuditEvent) => void;
  /** Spec 6B drain handoff: applies one outbox unit remotely, in causal order.
   * Delivery is at-least-once: each unit's durable identity (idempotency key,
   * intent hash, causal sequence) makes remote application idempotent.
   * Mandatory: without it the port never acknowledges a unit and never leaves degraded. */
  readonly drainUnit: (unit: ScopedOutboxUnit) => Promise<void>;
}

export interface MemoryAccessPort {
  /** The identical capability artifact this port was constructed with (B2);
   * composition binds to it by identity. */
  readonly outboxCapability: AtomicNeutralOutboxCapability;
  status(): ClusterMeshMemoryHealthStatus;
  refreshHealth(): Promise<ClusterMeshMemoryHealthStatus>;
  ingestSessionTurn(input: SessionFrontIngestInput, authority: MemoryAccessAuthorityRequest): Promise<SessionFrontIngestReceipt>;
  writeRecords(envelopes: readonly DomainBlindRecordEnvelope[], authority: MemoryAccessAuthorityRequest): Promise<MemoryWriteReceipt>;
}

const sha256Digest = (data: string): Sha256Digest =>
  `sha256:${createHash('sha256').update(data, 'utf8').digest('hex')}`;

/** Canonical JCS bytes for every payload this port generates (B12/A7): the
 * advertised `payloadUtf8Jcs` is exactly the canonical persisted bytes, and
 * hashes are taken over those same bytes — never over a JSON.stringify
 * serialization whose property order is not RFC 8785. */
const canonJson = (value: unknown): string => canonicalizeMemoryJcs(value);

const drainWatermarkKey = (storeId: string, fenceId: string): string =>
  JSON.stringify(['memory-projection-outbox-drain-v1', storeId, fenceId]);

const drainLeaseKey = (storeId: string, fenceId: string): string =>
  JSON.stringify(['memory-projection-outbox-drain-lease-v1', storeId, fenceId]);

/** Durable conflict-notification backlog (B13/A8): undelivered
 * track.control.conflict_routed events persist atomically with the proposal
 * commit and are redelivered, deduplicated by auditId, after a restart. */
const notificationBacklogKey = (storeId: string, fenceId: string): string =>
  JSON.stringify(['memory-notification-backlog-v1', storeId, fenceId]);

const writeReceiptKey = (canonicalIntentHash: Sha256Digest): string =>
  JSON.stringify(['memory-write-receipt-v1', canonicalIntentHash]);

/** Mutable companion of the immutable receipt record (A9): records are
 * insert-or-confirm at the kernel, so the real storage commit identity —
 * only known after the commit — persists in this versioned aggregate and
 * merges into every replayed receipt. */
const writeReceiptCommitKey = (canonicalIntentHash: Sha256Digest): string =>
  JSON.stringify(['memory-write-receipt-commit-v1', canonicalIntentHash]);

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
  const ref = envelope.templateRef ?? null;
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

/** RFC 8785 JCS canonicality through the project codec (never JSON.stringify
 * equality): property ordering and numeric keys are canonicalized, and the
 * bytes must already be the canonical form. */
const validateCanonicalJsonPayload = (payload: string): Record<string, unknown> => {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new MemoryAccessInputError('record payload is not valid JSON');
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new MemoryAccessInputError('record payload must be a JSON object');
  }
  let canonical: string;
  try {
    canonical = canonicalizeMemoryJcs(value);
  } catch {
    throw new MemoryAccessInputError('record payload is not canonical JSON');
  }
  if (canonical !== payload) {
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
    || typeof envelope.idempotencyKey !== 'string' || envelope.idempotencyKey.length === 0
    || typeof envelope.trackControlled !== 'boolean'
    || !(envelope.entityTypeId === null || typeof envelope.entityTypeId === 'string')) {
    throw new MemoryAccessInputError('record envelope fails validation or its payload digest');
  }
  validateCanonicalJsonPayload(envelope.payloadBytesUtf8Jcs);
  // A missing template reference normalizes to null; anything else must be a
  // well-shaped reference (undefined never slips a template-bound record into
  // the plain key family).
  const ref = envelope.templateRef ?? null;
  if (ref !== null
    && (typeof ref !== 'object'
      || typeof ref.lineage !== 'string' || ref.lineage.length === 0
      || typeof ref.templateId !== 'string' || ref.templateId.length === 0
      || typeof ref.templateVersion !== 'string' || ref.templateVersion.length === 0
      || !isSha256Digest(ref.templateDigestSha256)
      || !(ref.parentTemplateDigestSha256 === undefined || isSha256Digest(ref.parentTemplateDigestSha256)))) {
    throw new MemoryAccessInputError('template reference fails validation');
  }
  if (TEMPLATE_BOUND_CLASSES.has(envelope.metamodelClass) && ref === null) {
    throw new MemoryAccessInputError(`${envelope.metamodelClass} records require a template reference`);
  }
};

/** Whether a sealed session turn is the one a citation names. */
export const entryMatchesCitation = (
  entry: SessionDbEntry | null,
  citation: SessionDbCitation,
  transcript: string | undefined,
): boolean => entry !== null
  && entry.sessionId === citation.sessionId
  && entry.entryId === citation.entryId
  && entry.ordinal === citation.ordinal
  && entry.contentDigest === citation.contentDigest
  && entry.branchEpoch === citation.branchEpoch
  && entry.parentEntryId === citation.parentEntryId
  && (transcript === undefined || entry.transcriptUtf8 === transcript);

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
  if (!options.trustRoot || typeof options.trustRoot !== 'object'
    || typeof options.trustRoot.keys !== 'function' || typeof options.trustRoot.authority !== 'function') {
    throw new MemoryAccessInputError('memory access port requires the H2A mandate trust root');
  }
  // B2 construction invariant: atomic neutral-outbox support is bound to the
  // storage runtime at construction. A missing or structurally incomplete
  // capability is refused, and when the store adapter names its bound
  // artifact the presented capability must be that identical artifact — a
  // structurally compatible claim from another runtime never substitutes.
  const outboxCapability = options.outbox as AtomicNeutralOutboxCapability | undefined;
  if (!outboxCapability || typeof outboxCapability !== 'object'
    || outboxCapability.profile !== 'scope-outbox-v1'
    || typeof outboxCapability.version !== 'string' || outboxCapability.version.length === 0
    || typeof outboxCapability.digest !== 'string' || outboxCapability.digest.length === 0
    || outboxCapability.port === null || typeof outboxCapability.port !== 'object'
    || Object.values(outboxCapability.port).length === 0
    || !Object.values(outboxCapability.port).every((entry) => typeof entry === 'function')) {
    throw new MemoryAccessInputError('memory access port requires the bound outbox capability (scope-outbox-v1) of its storage runtime');
  }
  const advertisedCapability = options.store.outboxCapability;
  if (advertisedCapability !== undefined && advertisedCapability !== outboxCapability) {
    throw new MemoryAccessInputError('memory access port outbox capability is not bound to the store runtime (capability provenance mismatch)');
  }
  if (typeof options.audit !== 'function') {
    throw new MemoryAccessInputError('memory access port requires the mandatory structured audit sink');
  }
  if (typeof options.drainUnit !== 'function') {
    // Without a valid drain handoff the port could acknowledge undelivered
    // units; refuse construction instead (never drop an outbox unit).
    throw new MemoryAccessInputError('memory access port requires the drainUnit handoff');
  }
  if (typeof options.isEnrolled !== 'function') {
    // Without the opt-in the ingest seam could record for a workspace that
    // never enrolled; refuse construction instead (never assume enrollment).
    throw new MemoryAccessInputError('memory access port requires the workspace enrollment check');
  }
  const clock = options.clock ?? (() => new Date().toISOString());
  const budget = resolveProbeBudgetMs(options.probeBudgetMs);
  const drainLeaseMs = options.drainLeaseMs ?? DEFAULT_DRAIN_LEASE_MS;
  const bootId = randomUUID();
  // A fresh port fails closed: it never advertises healthy before hydration
  // and a successful probe+drain prove recovery (B4) — D17's degraded state is
  // the safe default until refreshHealth establishes the remote.
  let state: 'healthy' | 'degraded' = 'degraded';
  let degradedReason: DegradedModeReason | undefined = 'remote_unreachable';
  let degradedSince: string | undefined;
  let auditSeq = 0;
  const auditBuffer: MemoryAccessAuditEvent[] = [];
  // Durable recovery state, hydrated from the store (never rebuilt from memory):
  // the drain watermark and the pending backlog survive a process restart.
  let hydrated = false;
  let watermark = 0;
  let watermarkVersion = 0;
  let pending: readonly ScopedOutboxUnit[] = [];
  // Instance-local commit serialization: every commit and the drain's terminal
  // reconciliation run through one queue, so a write can never interleave
  // between the drain's final empty read and the healthy transition (N5).
  let tail: Promise<unknown> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = tail.then(operation, operation);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };

  const auditId = (): string => `${options.storeId}/${options.fenceId}/${bootId}/audit-${(auditSeq += 1)}`;
  const emitAudit = (event: MemoryAccessAuditEventInput): void => {
    const full: MemoryAccessAuditEvent = {
      ...event,
      auditId: auditId(),
      tenantId: options.tenantId,
      workspaceId: options.workspaceId,
    } as MemoryAccessAuditEvent;
    try {
      // At-least-once, in order: previously failed notifications are retried first.
      while (auditBuffer.length > 0) {
        options.audit(auditBuffer[0] as MemoryAccessAuditEvent);
        auditBuffer.shift();
      }
      options.audit(full);
    } catch {
      auditBuffer.push(full); // retained; redelivered on the next emit
    }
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
  enterDegraded('remote_unreachable');

  // A10/M6: every store failure — commit or read, in the decision phase
  // included — crosses this boundary classified. A raw store error never
  // escapes the port: transient faults are the retriable degraded error,
  // anything unknown is permanent (fail closed), and the underlying reason
  // is preserved for operators.
  const classifyStoreError = (error: unknown, operation: 'commit' | 'read' = 'commit'): Error => {
    if (error instanceof MemoryAccessInputError
      || error instanceof MemoryAccessUnauthorizedError
      || error instanceof MemoryCommitGuardError
      || error instanceof MemorySessionDbError
      || error instanceof MemoryStorePermanentError
      || error instanceof ClusterMeshMemoryDegradedError) {
      return error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof MemoryStoreTransientError) {
      return new ClusterMeshMemoryDegradedError(`local fenced store refused the ${operation} (transient): ${reason}`);
    }
    return new MemoryStorePermanentError(`local fenced store refused the ${operation}: ${reason}`);
  };

  const storeReadRecord = async (key: string): Promise<MemoryStoreRecord | null> => {
    try {
      return await options.store.readRecord(key);
    } catch (error) {
      throw classifyStoreError(error, 'read');
    }
  };

  const storeReadAggregate = async (key: string): Promise<Awaited<ReturnType<MemoryScopedStorePort['readAggregate']>>> => {
    try {
      return await options.store.readAggregate(key);
    } catch (error) {
      throw classifyStoreError(error, 'read');
    }
  };

  const storeReadOutboxUnits = async (afterCausalSeq: number): Promise<readonly ScopedOutboxUnit[]> => {
    try {
      return await options.store.readOutboxUnits(afterCausalSeq);
    } catch (error) {
      throw classifyStoreError(error, 'read');
    }
  };

  // The Track guard reads through the same classified boundary: its
  // decision-phase reads are store reads like any other.
  const classifiedGuardStore = {
    readRecord: storeReadRecord,
    readAggregate: storeReadAggregate,
  };

  // Single-flight hydration: concurrent callers (the construction-time
  // prefetch and the first refresh/write) share one read sequence — the store
  // never sees overlapping hydrate operations from one port.
  /** Re-read the durable watermark and its aggregate version from the store. */
  const rehydrateWatermark = async (): Promise<void> => {
    const row = await storeReadAggregate(drainWatermarkKey(options.storeId, options.fenceId));
    const parsed = row ? Number(row.value.data) : 0;
    // A malformed watermark fails safe: re-drain from zero, which the drain
    // contract makes idempotent (units are keyed by causal_seq + intent hash).
    watermark = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
    watermarkVersion = row?.version ?? 0;
    hydrated = true;
  };

  let hydrateInFlight: Promise<void> | null = null;
  const hydrate = async (): Promise<void> => {
    if (hydrated) return;
    if (hydrateInFlight !== null) return hydrateInFlight;
    hydrateInFlight = (async () => {
      await rehydrateWatermark();
      pending = [...await storeReadOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
    })();
    try {
      await hydrateInFlight;
    } catch (error) {
      // A failed hydration is not cached: the next caller retries against the store.
      hydrateInFlight = null;
      throw error;
    }
  };
  // Kick off hydration at construction so the durable backlog is visible to
  // status() as soon as the store answers; the state stays degraded until
  // refreshHealth proves the remote and drains the backlog.
  void hydrate().catch(() => undefined);

  const reloadPending = async (): Promise<void> => {
    pending = [...await storeReadOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
  };

  const commitLocally = async (input: Parameters<MemoryScopedStorePort['commitAtomic']>[0]): Promise<{
    commitId: string;
    journalCursor: string;
    units: readonly ScopedOutboxUnit[];
  }> => {
    try {
      return await options.store.commitAtomic(input);
    } catch (error) {
      throw classifyStoreError(error);
    }
  };

  const sessionDbCall = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof MemoryAccessInputError) throw error;
      // The session-db is durable storage too: a fault it names transient is
      // the same retriable degraded response as a transient store fault.
      if (error instanceof MemoryStoreTransientError) throw new ClusterMeshMemoryDegradedError(error.message);
      throw new MemorySessionDbError('the neutral session-db refused the operation');
    }
  };

  // --- Durable conflict notifications (B13/A8) ---
  // Conflict events carry a deterministic auditId derived from the proposal
  // identity, persist in the notification backlog INSIDE the proposal commit,
  // and are delivered only after that commit succeeds — before any post-commit
  // read that could fail (A8). Delivery is at-least-once in order; delivered
  // ids are removed from the backlog in a follow-up commit, and a sink outage
  // or restart redelivers the remainder exactly once per successful removal.

  type ConflictNotificationEvent = Extract<MemoryAccessAuditEvent, { readonly event: 'track.control.conflict_routed' }>;

  const conflictNotificationEvent = (recordId: string, proposalId: string): ConflictNotificationEvent => ({
    event: 'track.control.conflict_routed',
    auditId: `${options.storeId}/${options.fenceId}/${proposalId}`,
    tenantId: options.tenantId,
    workspaceId: options.workspaceId,
    recordId,
    proposalId,
    resolutionAuthority: 'track',
  });

  const readNotificationBacklog = async (): Promise<{ readonly events: readonly ConflictNotificationEvent[]; readonly version: number }> => {
    const key = notificationBacklogKey(options.storeId, options.fenceId);
    const row = await storeReadAggregate(key);
    if (row === null) return { events: [], version: 0 };
    try {
      const parsed: unknown = JSON.parse(row.value.data);
      return { events: Array.isArray(parsed) ? parsed as ConflictNotificationEvent[] : [], version: row.version };
    } catch {
      return { events: [], version: row.version };
    }
  };

  const flushVolatileAuditBuffer = (): void => {
    try {
      while (auditBuffer.length > 0) {
        const event = auditBuffer[0] as MemoryAccessAuditEvent;
        options.audit(event);
        auditBuffer.shift();
      }
    } catch {
      // Retained in the volatile buffer; retried on the next emit.
    }
  };

  const deliverNotifications = async (candidates: readonly ConflictNotificationEvent[]): Promise<void> => {
    flushVolatileAuditBuffer(); // global order: volatile notices precede durable ones
    const deliveredIds: string[] = [];
    for (const event of candidates) {
      try {
        options.audit(event);
        deliveredIds.push(event.auditId);
      } catch {
        break; // the remainder stays in the durable backlog for redelivery
      }
    }
    if (deliveredIds.length === 0) return;
    try {
      const current = await readNotificationBacklog();
      const remaining = current.events.filter((event) => !deliveredIds.includes(event.auditId));
      const key = notificationBacklogKey(options.storeId, options.fenceId);
      await commitLocally({
        idempotencyKey: `notification-ack:${sha256Digest(deliveredIds.join('\n'))}`,
        updates: [{
          key,
          version: current.version + 1,
          value: { format: 'utf8', data: canonJson(remaining) },
        }],
        guards: [{ kind: 'aggregate-version', key, version: current.version }],
      });
    } catch {
      // Removal failed: the events redeliver later (at-least-once), and the
      // deterministic auditId lets sinks deduplicate.
    }
  };

  const flushNotificationBacklog = async (): Promise<void> => {
    const { events } = await readNotificationBacklog();
    if (events.length > 0) await deliverNotifications(events);
  };

  /** Verify the request's mandate carrier with the row-20 verifier, require the
   * rights (all, or any of) AND the port workspace — the only path to a
   * verified authority. A mandate of another workspace never authorizes a
   * write here, however validly it is signed. */
  const verifyAuthority = async (
    authority: MemoryAccessAuthorityRequest,
    requiredRights: readonly string[],
    mode: 'all' | 'any',
  ): Promise<OutboxVerifiedAuthority> => {
    const verification = await verifyH2AMandateCarrier(authority?.carrier, options.trustRoot, { now: clock() });
    if (!verification.ok) {
      throw new MemoryAccessUnauthorizedError(
        `mandate verification refused: ${verification.code} (${verification.reason})`,
      );
    }
    if (verification.mandate.scope !== options.workspaceId) {
      throw new MemoryAccessUnauthorizedError('the verified mandate is scoped to another workspace');
    }
    const has = (right: string): boolean => verification.mandate.rights.includes(right);
    const satisfied = mode === 'all' ? requiredRights.every(has) : requiredRights.some(has);
    if (!satisfied) {
      throw new MemoryAccessUnauthorizedError(
        `the verified mandate lacks the required right (${requiredRights.join(mode === 'all' ? ' and ' : ' or ')})`,
      );
    }
    return {
      mandateId: verification.mandate.mandateId,
      instance: verification.mandate.instance,
      role: verification.mandate.role,
      rights: verification.mandate.rights,
      envelopeDigest: verification.mandate.envelopeDigest,
      authorityKind: verification.authorityKind,
      signers: verification.signers,
    };
  };

  // --- D17 recovery: single-flight drain, one durable owner per scope ---

  let drainInFlight: Promise<number> | null = null;
  let refreshInFlight: Promise<ClusterMeshMemoryHealthStatus> | null = null;
  let drainedSoFar = 0;

  /** The scoped causal sequence contract (N14), enforced before delivery and
   * acknowledgement: identity must match the scope and the next unit must be
   * exactly watermark + 1, so a missing earlier unit can never be passed. */
  const validateDrainUnit = (unit: ScopedOutboxUnit): void => {
    if (unit.storeId !== options.storeId || unit.fenceId !== options.fenceId
      || !Number.isSafeInteger(unit.causalSeq) || unit.causalSeq !== watermark + 1) {
      throw new MemoryStorePermanentError('outbox unit violates the scoped causal sequence contract');
    }
  };

  /** Durable drain-owner lease per (storeId, fenceId): a CAS claim through the
   * store's aggregate-version guard establishes one drain owner per scope;
   * an unexpired foreign lease blocks the drain (fail closed) and expires by
   * the clock, so a crashed owner cannot wedge recovery forever. The owner
   * RENEWS the lease inside every acknowledgement transaction (fenced by the
   * observed lease version), verifies ownership before each delivery, and
   * RELEASES the lease (ownerId null) when the drain completes (B5/A1). */
  let leaseClaimSeq = 0;
  let leaseVersion = 0;
  let leaseUntil = '';
  let leaseHeld = false;

  /** Continuing-ownership check (A1): the durable lease row must still name
   * this port, unexpired, at delivery and terminal-reconciliation time. */
  const verifyLeaseOwnership = async (): Promise<boolean> => {
    if (!leaseHeld) return false;
    const row = await storeReadAggregate(drainLeaseKey(options.storeId, options.fenceId));
    if (row === null) return false;
    try {
      const lease = JSON.parse(row.value.data) as { ownerId?: unknown; leaseUntil?: unknown };
      return lease.ownerId === bootId && typeof lease.leaseUntil === 'string'
        && Date.parse(lease.leaseUntil) > Date.parse(clock());
    } catch {
      return false;
    }
  };
  const claimDrainLease = (): Promise<boolean> => serialized(async (): Promise<boolean> => {
    const key = drainLeaseKey(options.storeId, options.fenceId);
    const row = await storeReadAggregate(key);
    if (row !== null) {
      try {
        const lease = JSON.parse(row.value.data) as { ownerId?: unknown; leaseUntil?: unknown };
        if (typeof lease.ownerId === 'string' && typeof lease.leaseUntil === 'string'
          && lease.ownerId !== bootId && Date.parse(lease.leaseUntil) > Date.parse(clock())) {
          return false; // another owner holds the scope's drain
        }
      } catch {
        // A malformed lease fails closed: treat as expired and reclaim via CAS.
      }
    }
    leaseUntil = new Date(Date.parse(clock()) + drainLeaseMs).toISOString();
    leaseClaimSeq += 1;
    try {
      await options.store.commitAtomic({
        idempotencyKey: `drain-lease:${options.storeId}:${options.fenceId}:${bootId}:${leaseClaimSeq}`,
        updates: [{
          key,
          version: (row?.version ?? 0) + 1,
          value: { format: 'utf8', data: canonJson({ ownerId: bootId, leaseUntil }) },
        }],
        guards: [{ kind: 'aggregate-version', key, version: row?.version ?? 0 }],
      });
    } catch (error) {
      if (error instanceof MemoryCommitGuardError) return false; // a competing claim won the CAS
      throw classifyStoreError(error);
    }
    leaseVersion = (row?.version ?? 0) + 1;
    leaseHeld = true;
    return true;
  });

  const deliverPendingUnits = async (): Promise<number> => {
    let drained = 0;
    for (;;) {
      const units = [...await storeReadOutboxUnits(watermark)].sort((a, b) => a.causalSeq - b.causalSeq);
      if (units.length === 0) return drained;
      for (const unit of units) {
        validateDrainUnit(unit);
        // A1: continuing exclusive ownership is verified before every
        // delivery; a long delivery that outlives its lease fails closed
        // here instead of acknowledging under a foreign owner.
        if (!(await verifyLeaseOwnership())) {
          throw new MemoryStorePermanentError('drain lease ownership lost during delivery');
        }
        // At-least-once: the unit's durable identity makes remote application idempotent.
        await options.drainUnit(unit);
        // The acknowledgement RENEWs the lease and is fenced by both the
        // observed watermark version and the observed lease version (A1):
        // a stalled former owner's late ack rolls back against the takeover
        // owner's lease version and never advances the watermark twice.
        await serialized(() => commitLocally({
          idempotencyKey: `drain:${options.storeId}:${options.fenceId}:${unit.causalSeq}`,
          updates: [
            {
              key: drainWatermarkKey(options.storeId, options.fenceId),
              version: watermarkVersion + 1,
              value: { format: 'utf8', data: String(unit.causalSeq) },
            },
            {
              key: drainLeaseKey(options.storeId, options.fenceId),
              version: leaseVersion + 1,
              value: {
                format: 'utf8',
                data: canonJson({
                  ownerId: bootId,
                  leaseUntil: new Date(Date.parse(clock()) + drainLeaseMs).toISOString(),
                }),
              },
            },
          ],
          guards: [
            { kind: 'aggregate-version', key: drainWatermarkKey(options.storeId, options.fenceId), version: watermarkVersion },
            { kind: 'aggregate-version', key: drainLeaseKey(options.storeId, options.fenceId), version: leaseVersion },
          ],
        }));
        watermark = unit.causalSeq;
        watermarkVersion += 1;
        leaseVersion += 1;
        leaseUntil = new Date(Date.parse(clock()) + drainLeaseMs).toISOString();
        drained += 1;
        drainedSoFar += 1;
      }
    }
  };

  /** Single-flight causal drain: concurrent refreshes share one drain pass, the
   * durable watermark advances only after confirmed remote application of each
   * unit, and the backlog is reconciled — under the commit mutex — before the
   * pass completes, so a write committed during the drain is never stranded and
   * recovery never reports healthy with undelivered units. */
  const drainOutbox = async (onQuiescent: (() => void) | undefined): Promise<number> => {
    if (drainInFlight) return drainInFlight;
    drainInFlight = (async () => {
      try {
        await hydrate();
        drainedSoFar = 0;
        if (!(await claimDrainLease())) {
          // One drain owner per scope: this pass acknowledges nothing; the
          // owner drains and the state transition is not claimed here.
          await reloadPending();
          return 0;
        }
        // B4/A2: ownership acquired — re-read the durable watermark and its
        // version NOW. A port hydrated before a previous owner advanced the
        // watermark must never redeliver acknowledged units or ack against a
        // stale watermark version.
        await rehydrateWatermark();
        await reloadPending();
        let drained = await deliverPendingUnits();
        for (;;) {
          // Terminal reconciliation under the commit mutex: a unit committed
          // after the last empty read blocks the completion here and re-enters
          // the drain; the healthy transition happens inside the mutex.
          const quiescent = await serialized(async (): Promise<boolean> => {
            const fresh = await storeReadOutboxUnits(watermark);
            if (fresh.length > 0) return false;
            await reloadPending();
            if (pending.length > 0) return false;
            // A3: recovery completes only under continuing ownership — the
            // healthy transition is never inferred from a refused or lost
            // lease claim. Losing ownership here fails the pass closed.
            if (!(await verifyLeaseOwnership())) {
              throw new MemoryStorePermanentError('drain lease ownership lost at recovery completion');
            }
            onQuiescent?.();
            return true;
          });
          if (quiescent) break;
          drained += await deliverPendingUnits();
        }
        // A1: release ownership on completion — the lease row persists as
        // CAS history with ownerId null, so the next owner claims without
        // waiting for the expiry clock.
        if (leaseHeld) {
          leaseClaimSeq += 1;
          await serialized(() => commitLocally({
            idempotencyKey: `drain-lease-release:${options.storeId}:${options.fenceId}:${bootId}:${leaseClaimSeq}`,
            updates: [{
              key: drainLeaseKey(options.storeId, options.fenceId),
              version: leaseVersion + 1,
              value: { format: 'utf8', data: canonJson({ ownerId: null, leaseUntil }) },
            }],
            guards: [{ kind: 'aggregate-version', key: drainLeaseKey(options.storeId, options.fenceId), version: leaseVersion }],
          }));
          leaseVersion += 1;
          leaseHeld = false;
        }
        await reloadPending();
        return drained;
      } finally {
        drainInFlight = null;
      }
    })();
    return drainInFlight;
  };

  const refreshHealth = async (): Promise<ClusterMeshMemoryHealthStatus> => {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      try {
        try {
          await hydrate();
        } catch (error) {
          throw classifyStoreError(error);
        }
        // B13/A8: durable conflict notifications survive restarts — flush
        // any backlog a previous process left undelivered.
        try {
          await flushNotificationBacklog();
        } catch {
          // Best effort: the backlog remains durable for the next refresh.
        }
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
        try {
          await drainOutbox(() => {
            if (state === 'degraded') {
              state = 'healthy';
              degradedReason = undefined;
              degradedSince = undefined;
              emitAudit({
                event: 'memory.access.degraded_recovered',
                storeId: options.storeId,
                fenceId: options.fenceId,
                drainedUnits: drainedSoFar,
              });
            }
          });
          // A3: a previously healthy port that lost the lease claim must not
          // report healthy over an undrained backlog it did not drain.
          if (state === 'healthy' && pending.length > 0) enterDegraded('remote_unreachable');
        } catch {
          // The remote application or the sequence contract failed: fail closed
          // into degraded, acknowledge nothing and keep the backlog pending.
          if (state === 'healthy') enterDegraded('remote_unreachable');
          await reloadPending();
        }
        return status();
      } finally {
        refreshInFlight = null;
      }
    })();
    return refreshInFlight;
  };

  const ingestSessionTurn = async (
    input: SessionFrontIngestInput,
    authority: MemoryAccessAuthorityRequest,
  ): Promise<SessionFrontIngestReceipt> => {
    const verifiedAuthority = await verifyAuthority(authority, ['memory:capture'], 'all');
    // The durable workspace opt-in gates the citation ingest before any effect,
    // exactly as it gates the session journal and the host adapter.
    if (!(await options.isEnrolled())) throw new MemoryWorkspaceNotEnrolledError();
    return serialized(async (): Promise<SessionFrontIngestReceipt> => {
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
      // The authoritative sealed entry is read FIRST: a pre-existing entry must
      // already match the citation (then no session-db write happens at all),
      // and a mismatch refuses the ingest with zero session-db effects.
      const sealed = await sessionDbCall(() => options.sessionDb.readEntry(citation.sessionId, citation.entryId));
      if (sealed === null) {
        await sessionDbCall(() => options.sessionDb.writeEntry({
          ...citation,
          ...(transcript !== undefined ? { transcriptUtf8: transcript } : {}),
        }));
        // Verify the tuple against the authoritative sealed session entry:
        // ordinal, content digest, fork lineage and transcript bytes must
        // match what session-db actually holds.
        const entry = await sessionDbCall(() => options.sessionDb.readEntry(citation.sessionId, citation.entryId));
        if (!entryMatchesCitation(entry, citation, transcript)) {
          throw new MemoryAccessInputError('citation does not match the authoritative session-db entry');
        }
      } else if (!entryMatchesCitation(sealed, citation, transcript)) {
        throw new MemoryAccessInputError('citation does not match the authoritative session-db entry');
      }
      const recordKey = JSON.stringify([
        'memory-record-v1', 'session-front', citation.sessionId, citation.entryId, String(citation.ordinal),
      ]);
      let recordValue = canonJson({
        metamodelClass: input.metamodelClass,
        citation,
        payloadDigestSha256: input.payloadDigestSha256,
        contentRef: 'session-db',
      });
      // Insert-or-confirm on the tuple-keyed anchor (B11): the first sealed
      // anchor wins; a concurrent identical seal reuses its exact bytes
      // (identical rewrite) instead of conflicting on a divergent caller
      // payload-digest claim, and a divergent anchor citation is refused.
      const existingAnchor = await storeReadRecord(recordKey);
      if (existingAnchor !== null) {
        let anchorCitation: unknown;
        try {
          anchorCitation = (JSON.parse(existingAnchor.bytes.data) as { citation?: unknown }).citation;
        } catch {
          anchorCitation = undefined;
        }
        if (canonJson(anchorCitation ?? null) !== canonJson(citation)) {
          throw new MemoryAccessInputError('session-front anchor for the tuple cites a divergent sealed entry');
        }
        recordValue = existingAnchor.bytes.data;
      }
      const buildAnchorCommit = (value: string): { record: MemoryStoreRecord; intentJson: string } => {
        const intent: OutboxMutationIntent = {
          op: 'session-front-ingest',
          recordId: recordKey,
          key: recordKey,
          metamodelClass: input.metamodelClass,
          templateRef: null,
          entityTypeId: null,
          citation,
          payloadBytesUtf8Jcs: value,
          payloadDigestSha256: sha256Digest(value),
          trackControlled: false,
          idempotencyKey: input.idempotencyKey,
          trackAuthorityWitness: null,
          verifiedAuthority,
        };
        return {
          record: {
            key: recordKey,
            bytes: { format: 'utf8', data: value },
            contentHash: sha256Digest(value),
          },
          intentJson: canonJson(intent),
        };
      };
      // Cross-instance insert-or-confirm (B11): when no anchor was observed,
      // the commit carries an absence guard on the anchor key. A concurrent
      // identical seal landing first turns into a guard refusal, not a kernel
      // immutable-conflict: re-read the winner, require the same citation,
      // and confirm by re-committing its exact bytes; a divergent winner is
      // refused as an input error with no second unit.
      let anchor = buildAnchorCommit(recordValue);
      let receipt!: Awaited<ReturnType<MemoryScopedStorePort['commitAtomic']>>;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          receipt = await commitLocally({
            records: [anchor.record],
            outboxUnits: [{
              idempotencyKey: input.idempotencyKey,
              intentHash: sha256Digest(anchor.intentJson),
              kind: MEMORY_PROJECTION_OUTBOX_KIND,
              payloadUtf8Jcs: anchor.intentJson,
            }],
            // Attempt 0 always carries the absence guard: a sequential
            // identical retry dedupes on the store idempotency key before
            // guards evaluate, so the guard never fires there; the confirm
            // retry (attempt 1) carries none.
            guards: attempt === 0
              ? [{ kind: 'incumbent-hash', key: recordKey, contentHash: null }]
              : [],
            idempotencyKey: `ingest:${input.idempotencyKey}`,
          });
          break;
        } catch (error) {
          if (!(error instanceof MemoryCommitGuardError) || attempt === 1) throw error;
          const winner = await storeReadRecord(recordKey);
          if (winner === null) throw error;
          let winnerCitation: unknown;
          try {
            winnerCitation = (JSON.parse(winner.bytes.data) as { citation?: unknown }).citation;
          } catch {
            winnerCitation = undefined;
          }
          if (canonJson(winnerCitation ?? null) !== canonJson(citation)) {
            throw new MemoryAccessInputError('session-front anchor for the tuple cites a divergent sealed entry');
          }
          anchor = buildAnchorCommit(winner.bytes.data);
        }
      }
      await reloadPending();
      return {
        commitId: receipt.commitId,
        journalCursor: receipt.journalCursor,
        citation,
        degraded: state === 'degraded',
        pendingOutboxUnits: pending.length,
      };
    });
  };

  const writeRecords = async (
    envelopes: readonly DomainBlindRecordEnvelope[],
    authority: MemoryAccessAuthorityRequest,
  ): Promise<MemoryWriteReceipt> => {
    const verifiedAuthority = await verifyAuthority(authority, ['memory:capture', 'track:control'], 'any');
    const hasTrackControlRight = verifiedAuthority.rights.includes('track:control');
    return serialized(async (): Promise<MemoryWriteReceipt> => {
      if (!Array.isArray(envelopes)) throw new MemoryAccessInputError('write batch must be an array');
      for (const envelope of envelopes) validateEnvelope(envelope);
      if (envelopes.length === 0) {
        return {
          committedRecordIds: [], preservedTrackControlledIds: [], stagedConflictProposalIds: [],
          refusedConcurrentTemplates: [], recordDecisions: [], templateHeadUpdates: [],
          commitId: 'none', journalCursor: 'none',
        };
      }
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

      // The canonical caller intent (the envelopes alone, never the
      // transaction-derived guards or effects) identifies the operation: an
      // identical retry returns the original authoritative receipt instead of
      // re-deriving state-dependent guards (N6/M7). The verified authority is
      // part of that identity (A6): decisions depend on the caller's rights,
      // so a receipt minted under one authority never replays under another.
      let canonicalIntent: string;
      try {
        canonicalIntent = canonicalizeMemoryJcs({
          envelopes,
          authority: {
            mandateId: verifiedAuthority.mandateId,
            instance: verifiedAuthority.instance,
            role: verifiedAuthority.role,
            rights: [...verifiedAuthority.rights].sort(),
            envelopeDigest: verifiedAuthority.envelopeDigest,
            authorityKind: verifiedAuthority.authorityKind,
          },
        });
      } catch {
        throw new MemoryAccessInputError('record envelopes are not canonicalizable JSON intent');
      }
      const canonicalIntentHash = sha256Digest(canonicalIntent);
      const replayKey = writeReceiptKey(canonicalIntentHash);
      const replayRow = await storeReadRecord(replayKey);
      if (replayRow !== null) {
        // A replayed receipt never re-emits its notifications (they were
        // delivered or durably backlogged at commit time); flush any
        // undelivered durable backlog best-effort before returning.
        try {
          await flushNotificationBacklog();
        } catch {
          // Best effort: the backlog remains durable for the next flush.
        }
        const persisted = JSON.parse(replayRow.bytes.data) as MemoryWriteReceipt;
        const commitIdsRow = await storeReadAggregate(writeReceiptCommitKey(canonicalIntentHash));
        if (commitIdsRow !== null) {
          const ids = JSON.parse(commitIdsRow.value.data) as { commitId: string; journalCursor: string };
          return { ...persisted, commitId: ids.commitId, journalCursor: ids.journalCursor };
        }
        return persisted;
      }

      // Decide, then re-enforce every decision inside the commit transaction.
      // A guard failure rolls the whole transaction back and is retried once
      // against fresh state; after that the write fails closed.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const records: GuardedWriteRecord[] = envelopes.map((envelope) => ({
          recordId: envelope.recordId,
          key: recordKeyFor(envelope),
          payloadBytesUtf8Jcs: envelope.payloadBytesUtf8Jcs,
          payloadDigestSha256: envelope.payloadDigestSha256,
          trackControlled: envelope.trackControlled,
          idempotencyKey: envelope.idempotencyKey,
        }));
        // Template head participation is bound to the registration records.
        const templates: TemplateRegistration[] = envelopes
          .filter((envelope) => envelope.metamodelClass === 'ontology_template' && (envelope.templateRef ?? null) !== null)
          .map((envelope) => ({
            ref: (envelope.templateRef ?? null) as OntologyTemplateEnvelopeRef,
            recordKey: recordKeyFor(envelope),
          }));
        const guard = await guardTrackControlledWrite({
          records,
          templates,
          store: classifiedGuardStore,
          authority: { hasTrackControlRight },
        });
        const decisionByKey = new Map(guard.recordDecisions.map((decision) => [decision.key, decision]));
        // Refused templates are matched by canonical record key (M2/A11): a
        // ref-identity projection cannot distinguish registrations that
        // share version and digest under distinct predecessor claims.
        const refusedRecordKeys = new Set(guard.refusedConcurrentTemplates.map((entry) => entry.recordKey));
        const isRefusedTemplate = (envelope: DomainBlindRecordEnvelope): boolean =>
          refusedRecordKeys.has(recordKeyFor(envelope));

        const memoryRecords: MemoryStoreRecord[] = [];
        const updates: MemoryAggregateUpdate[] = [];
        const commitGuards: MemoryCommitGuard[] = [];
        const outboxDrafts: ScopedOutboxUnitDraft[] = [];
        const stagedProposalIds: string[] = [];
        const stagedProposals: { readonly key: string; readonly value: string }[] = [];
        // Notifications persist atomically with the proposal commit and are
        // delivered only after it succeeds (N10/B13/A8): a rolled-back or
        // retried attempt never notifies, and a committed notification is
        // never lost to a post-commit read failure or a sink outage.
        const bufferedAudits: ConflictNotificationEvent[] = [];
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
            // Every accepted mutation re-enforces the observed incumbent
            // (null = the key must be absent) and the observed marker version,
            // so a newly appearing incumbent or marker cannot slip in (N7/B8).
            commitGuards.push({ kind: 'incumbent-hash', key, contentHash: decision.incumbentContentHash });
            const markerKey = trackControlMarkerKey(key);
            commitGuards.push({ kind: 'aggregate-version', key: markerKey, version: decision.markerVersion });
            // Authoritative protection is derived from the persisted state
            // (marker, incumbent payload) plus the incoming flag — never from
            // the flag alone — and is persisted in the same atomic commit (N8).
            const authoritativelyControlled = envelope.trackControlled
              || decision.markerPresent || decision.incumbentProtected;
            if (authoritativelyControlled) {
              const markerValue = canonJson({
                recordId: envelope.recordId,
                contentHash: envelope.payloadDigestSha256,
                trackControlled: true,
              });
              updates.push({
                key: markerKey,
                version: decision.markerVersion + 1,
                value: { format: 'utf8', data: markerValue },
              });
            }
            const payload = JSON.parse(envelope.payloadBytesUtf8Jcs) as Record<string, unknown>;
            const witness = authoritativelyControlled
              && hasTrackAuthorityWitness(payload, decision.incumbentContentHash ?? '')
              ? payload['trackControl']
              : null;
            const intent: OutboxMutationIntent = {
              op: 'write-record',
              recordId: envelope.recordId,
              key,
              metamodelClass: envelope.metamodelClass,
              templateRef: envelope.templateRef ?? null,
              entityTypeId: envelope.entityTypeId,
              payloadBytesUtf8Jcs: envelope.payloadBytesUtf8Jcs,
              payloadDigestSha256: envelope.payloadDigestSha256,
              trackControlled: authoritativelyControlled,
              idempotencyKey: envelope.idempotencyKey,
              trackAuthorityWitness: witness,
              verifiedAuthority,
            };
            const intentJson = canonJson(intent);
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
            // identity, so zero offline work is lost and Track decides. The
            // complete original envelope is preserved untouched inside the
            // wrapper (never overwritten), and the returned identity is the
            // proposal's canonical stored key (never a colon join).
            const status = refusedTemplate ? 'refused_concurrent_template' : 'conflict_pending_track_control';
            const proposalKey = conflictProposalKey(envelope.recordId, envelope.idempotencyKey);
            const proposalValue = canonJson({
              kind: 'memory-conflict-proposal-v1',
              status,
              resolutionAuthority: 'track',
              incumbentRecordId: envelope.recordId,
              operationIdempotencyKey: envelope.idempotencyKey,
              original: {
                recordId: envelope.recordId,
                metamodelClass: envelope.metamodelClass,
                templateRef: envelope.templateRef ?? null,
                entityTypeId: envelope.entityTypeId,
                payloadBytesUtf8Jcs: envelope.payloadBytesUtf8Jcs,
                payloadDigestSha256: envelope.payloadDigestSha256,
                trackControlled: envelope.trackControlled,
                idempotencyKey: envelope.idempotencyKey,
              },
            });
            memoryRecords.push({
              key: proposalKey,
              bytes: { format: 'utf8', data: proposalValue },
              // Hash the actual persisted bytes, not the original payload.
              contentHash: sha256Digest(proposalValue),
            });
            commitGuards.push({ kind: 'incumbent-hash', key, contentHash: decision.incumbentContentHash });
            stagedProposalIds.push(proposalKey);
            stagedProposals.push({ key: proposalKey, value: proposalValue });
            bufferedAudits.push(conflictNotificationEvent(envelope.recordId, proposalKey));
          }
        }

        // Proposal immutability (B13/A4) + durable notification backlog
        // (B13/A8), both enforced before the commit: an existing proposal
        // under a staged identity must be byte-identical (identical replay
        // reuses it under an incumbent-hash guard; divergent content is
        // refused as an input error with zero effects), a new proposal is
        // insert-guarded by absence, and this attempt's conflict events
        // merge into the durable backlog inside the same commit.
        let notificationEvents: readonly ConflictNotificationEvent[] = [];
        if (stagedProposals.length > 0) {
          for (const staged of stagedProposals) {
            const existing = await storeReadRecord(staged.key);
            if (existing === null) {
              commitGuards.push({ kind: 'incumbent-hash', key: staged.key, contentHash: null });
            } else if (existing.bytes.data === staged.value) {
              commitGuards.push({ kind: 'incumbent-hash', key: staged.key, contentHash: existing.contentHash });
            } else {
              throw new MemoryAccessInputError(
                `conflict proposal ${staged.key} is immutable and already staged with divergent content`,
              );
            }
          }
          const backlog = await readNotificationBacklog();
          const byAuditId = new Map<string, ConflictNotificationEvent>(
            backlog.events.map((event) => [event.auditId, event]),
          );
          for (const event of bufferedAudits) byAuditId.set(event.auditId, event);
          notificationEvents = [...byAuditId.values()];
          const backlogKey = notificationBacklogKey(options.storeId, options.fenceId);
          updates.push({
            key: backlogKey,
            version: backlog.version + 1,
            value: { format: 'utf8', data: canonJson(notificationEvents) },
          });
          commitGuards.push({ kind: 'aggregate-version', key: backlogKey, version: backlog.version });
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
              data: canonJson({
                templateVersion: headUpdate.templateVersion,
                templateDigestSha256: headUpdate.templateDigestSha256,
              }),
            },
          });
          commitGuards.push({ kind: 'aggregate-version', key: headUpdate.key, version: headUpdate.observedVersion });
        }

        // The receipt of this exact operation persists atomically with the
        // effects, so an identical retry replays the original authoritative
        // receipt (N6/M7) instead of deriving divergent transaction guards.
        // A receipt record written inside the commit cannot carry the commit
        // id that only exists after the commit (A9), so the persisted bytes
        // carry an explicit pending sentinel — never a fabricated identity —
        // and the real storage commit and cursor persist immediately after
        // the commit lands in the versioned companion aggregate (below),
        // merged into this return value and every replay.
        // Every receipt field is built from the same finalized transactional
        // decisions (M2/A11): guard.recordDecisions already reflects the
        // template-pass refusals, so a refused template reads commit:false
        // here exactly as committedRecordIds excludes it.
        const finalizedReceipt = {
          committedRecordIds: committedIds,
          preservedTrackControlledIds: preservedIds,
          stagedConflictProposalIds: stagedProposalIds,
          refusedConcurrentTemplates: guard.refusedConcurrentTemplates,
          recordDecisions: guard.recordDecisions,
          templateHeadUpdates: guard.templateHeadUpdates,
          commitId: 'uncommitted',
          journalCursor: 'uncommitted',
        };
        const receiptValue = canonJson(finalizedReceipt);
        const receiptHash = sha256Digest(receiptValue);
        memoryRecords.push({
          key: replayKey,
          bytes: { format: 'utf8', data: receiptValue },
          contentHash: receiptHash,
        });

        try {
          const committed = await commitLocally({
            records: memoryRecords,
            outboxUnits: outboxDrafts,
            updates,
            guards: commitGuards,
            // Unambiguous canonical batch identity: a hash of the canonical
            // caller intent, never a comma join.
            idempotencyKey: `write:${canonicalIntentHash}`,
          });
          // A9: bind the receipt to the real storage commit. Records are
          // immutable, so the ids persist in the versioned companion
          // aggregate, insert-guarded by its absence: a concurrent identical
          // operation that landed first wins, and this caller returns the
          // winner's ids instead of its own view.
          let receiptToReturn: MemoryWriteReceipt = {
            ...finalizedReceipt,
            commitId: committed.commitId,
            journalCursor: committed.journalCursor,
          };
          const receiptCommitKey = writeReceiptCommitKey(canonicalIntentHash);
          try {
            await commitLocally({
              updates: [{
                key: receiptCommitKey,
                version: 1,
                value: { format: 'utf8', data: canonJson({ commitId: committed.commitId, journalCursor: committed.journalCursor }) },
              }],
              guards: [{ kind: 'aggregate-version', key: receiptCommitKey, version: 0 }],
              idempotencyKey: `write-receipt:${canonicalIntentHash}`,
            });
          } catch (bindError) {
            if (bindError instanceof MemoryCommitGuardError) {
              const winner = await storeReadAggregate(receiptCommitKey);
              if (winner !== null) {
                const ids = JSON.parse(winner.value.data) as { commitId: string; journalCursor: string };
                receiptToReturn = { ...receiptToReturn, commitId: ids.commitId, journalCursor: ids.journalCursor };
              }
            }
          }
          // A8: deliver durable notifications immediately after the commit,
          // BEFORE the post-commit backlog reload — a reload failure can
          // reject this write but can never lose a committed notification.
          await deliverNotifications(notificationEvents);
          await reloadPending();
          return receiptToReturn;
        } catch (error) {
          if (error instanceof MemoryCommitGuardError && attempt === 0) continue;
          throw error;
        }
      }
      throw new MemoryAccessInputError('unreachable guard retry state');
    });
  };

  return Object.freeze({ outboxCapability, status, refreshHealth, ingestSessionTurn, writeRecords });
};
