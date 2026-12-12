// Row 21 (6A-S1c): the Point 6A write gate at the /memory access port.
// cluster-mesh never overwrites a Track-controlled record on collision (the
// incumbent bytes stay and the incoming payload is staged as a non-authoritative
// proposal), and concurrent offline Track template versions are refused and
// routed to Track instead of picking a winner. Domain-blind (T-M-C): protection
// is read from the persisted marker aggregate and the record key only, never
// from a closed list of Track domain types, and it is enforced for every record
// key family, not only keys that parse as metamodel keys.
//
// Authority scope note: the witness checked here is structural (an embedded
// sentropic.h2a MANDATE envelope carrying the track:control right and the exact
// predecessor digest). Cryptographic signature verification on the memory path
// is owned by plan/10 rows 23/24 (MCP composition / registry dispatch wiring)
// over the row-20 verifier; this gate does not claim it. The same structural
// witness is re-enforced at storage-commit time inside the kernel transaction
// (assertMemoryTrackOverwrite in engram-memory, wired through the neutral
// handle), so a forged caller-controlled flag alone never authorizes a
// Track-lineage overwrite.

export type Sha256Digest = `sha256:${string}`;

const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/u;

export const isSha256Digest = (value: unknown): value is Sha256Digest =>
  typeof value === 'string' && SHA256_DIGEST_RE.test(value);

export interface OntologyTemplateEnvelopeRef {
  readonly lineage: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
  readonly parentTemplateDigestSha256?: Sha256Digest;
}

/** One stored key/value row, as the guard reads it. */
export interface GuardRecordRow {
  readonly bytes: { readonly format: string; readonly data: string };
  readonly contentHash: string;
}

export interface GuardAggregateRow {
  readonly version: number;
  readonly value: { readonly format: string; readonly data: string };
}

/** Read-only store view the guard needs; satisfied by the scoped memory store. */
export interface TrackGuardRecordStore {
  readRecord(key: string): Promise<GuardRecordRow | null>;
  readAggregate(key: string): Promise<GuardAggregateRow | null>;
}

export interface GuardedWriteRecord {
  readonly recordId: string;
  readonly key: string;
  readonly payloadBytesUtf8Jcs: string;
  readonly payloadDigestSha256: Sha256Digest;
  readonly trackControlled: boolean;
  readonly idempotencyKey: string;
}

export interface RefusedConcurrentTemplate {
  readonly templateRef: OntologyTemplateEnvelopeRef;
  readonly incumbentDigestSha256: Sha256Digest;
  readonly reason: 'divergent_digest_for_same_version' | 'concurrent_offline_template_head';
  readonly resolutionAuthority: 'track';
}

/** One record's transactional decision, bound to its canonical storage key. */
export interface TrackRecordDecision {
  readonly key: string;
  readonly recordId: string;
  readonly commit: boolean;
  /** Incumbent content hash observed for the key (null when absent); re-checked inside the commit transaction. */
  readonly incumbentContentHash: string | null;
  /** Observed version of the persisted protection marker aggregate for the key. */
  readonly markerVersion: number;
}

/** One durable template-head advance for an accepted registration. */
export interface TrackHeadUpdate {
  readonly key: string;
  readonly observedVersion: number;
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
}

export interface TrackControlWriteGuardResult {
  readonly committedRecordIds: readonly string[];
  /** Point 6A: authoritative Track-controlled records left untouched on collision/conflict. */
  readonly preservedTrackControlledIds: readonly string[];
  /** Actual staged proposal identities (status:recordId:operation idempotency key). */
  readonly stagedConflictProposalIds: readonly string[];
  /** Point 6A: concurrent offline template versions refused and routed to Track. */
  readonly refusedConcurrentTemplates: readonly RefusedConcurrentTemplate[];
  /** Per-record decisions keyed by canonical storage key, so batch filtering can never mix identities. */
  readonly recordDecisions: readonly TrackRecordDecision[];
  /** Durable template-head advances with the observed aggregate version (in-transaction CAS). */
  readonly templateHeadUpdates: readonly TrackHeadUpdate[];
}

/** Durable template-head aggregate key for one (lineage, templateId). */
export const templateHeadKey = (lineage: string, templateId: string): string =>
  JSON.stringify(['memory-ontology-template-head-v1', lineage, templateId]);

/** Durable protection-marker aggregate key for one record key. The marker is
 * persisted independently of the caller-controlled payload bytes, so an
 * envelope with trackControlled: true is protected even when its payload omits
 * the property. */
export const trackControlMarkerKey = (recordKey: string): string =>
  JSON.stringify(['memory-track-control-marker-v1', recordKey]);

export interface TrackTemplateHead {
  readonly templateVersion: string;
  readonly templateDigestSha256: Sha256Digest;
}

/** Persisted protection metadata is malformed: protection cannot be
 * established, so callers fail closed (treat the record as protected). */
export class TrackGuardError extends Error {
  readonly code = 'track_guard_invalid_state' as const;
  constructor(message: string) {
    super(message);
    this.name = 'TrackGuardError';
  }
}

const parseJsonObject = (data: string): Record<string, unknown> | null => {
  try {
    const value: unknown = JSON.parse(data);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
};

const parseTemplateHead = (data: string, lineage: string, templateId: string): TrackTemplateHead => {
  const value = parseJsonObject(data);
  if (value === null
    || typeof value['templateVersion'] !== 'string' || value['templateVersion'].length === 0
    || !isSha256Digest(value['templateDigestSha256'])) {
    throw new TrackGuardError(`malformed persisted template head for ${lineage}/${templateId}`);
  }
  return { templateVersion: value['templateVersion'], templateDigestSha256: value['templateDigestSha256'] };
};

/** Read the incumbent template head. Absent aggregate -> null; a malformed
 * persisted head throws TrackGuardError (fail closed, never treated as absent). */
export const readTrackTemplateHead = async (
  store: TrackGuardRecordStore,
  lineage: string,
  templateId: string,
): Promise<TrackTemplateHead | null> => {
  const row = await store.readAggregate(templateHeadKey(lineage, templateId));
  if (!row) return null;
  return parseTemplateHead(row.value.data, lineage, templateId);
};

const parseVersion = (version: string): number | null => (/^\d+$/u.test(version) ? Number(version) : null);

/** Structural authority witness (Point 6A): the incoming payload must embed a
 * sentropic.h2a MANDATE envelope carrying the track:control right, a non-empty
 * signature list and the exact incumbent predecessor digest. Signature
 * verification itself is rows 23/24 (plan/10); the storage layer re-checks
 * this same structure at commit time. */
export const hasTrackAuthorityWitness = (
  payload: Record<string, unknown>,
  incumbentContentHash: string,
): boolean => {
  if (payload['trackControlled'] !== true) return false;
  const control = payload['trackControl'];
  if (typeof control !== 'object' || control === null) return false;
  const controlRecord = control as Record<string, unknown>;
  if (controlRecord['expectedRevisionDigestSha256'] !== incumbentContentHash) return false;
  const mandate = controlRecord['mandate'];
  if (typeof mandate !== 'object' || mandate === null) return false;
  const mandateRecord = mandate as Record<string, unknown>;
  const body = mandateRecord['body'];
  const rights = typeof body === 'object' && body !== null
    ? (body as Record<string, unknown>)['rights']
    : undefined;
  return mandateRecord['protocol'] === 'sentropic.h2a'
    && mandateRecord['artifactKind'] === 'MANDATE'
    && Array.isArray(rights) && rights.includes('track:control')
    && Array.isArray(mandateRecord['signatures']) && mandateRecord['signatures'].length > 0;
};

/**
 * Point 6A guard over one write batch. Every record is inspected through the
 * persisted protection marker (any key family) and the incumbent row: a
 * Track-controlled incumbent colliding with an incoming write is preserved
 * byte-for-byte unless the incoming operation carries the structural Track
 * authority witness with an exact causal predecessor match. Track template
 * registrations that diverge from the incumbent head — same version with a
 * different digest, a stale or nonnumeric version, or a version advance without
 * a linear supersedes chain — are refused and routed to Track, including
 * divergent registrations within the same batch (simulated sequentially).
 */
export const guardTrackControlledWrite = async (input: {
  readonly records: readonly GuardedWriteRecord[];
  readonly templates?: readonly OntologyTemplateEnvelopeRef[];
  readonly store: TrackGuardRecordStore;
}): Promise<TrackControlWriteGuardResult> => {
  const committed: string[] = [];
  const preserved: string[] = [];
  const staged: string[] = [];
  const refused: RefusedConcurrentTemplate[] = [];
  const decisions: TrackRecordDecision[] = [];

  // Template heads: simulate the batch sequentially over the persisted head so
  // in-batch divergence is decided deterministically, never by pick-a-winner.
  const persistedHeads = new Map<string, TrackTemplateHead | null>();
  const observedVersions = new Map<string, number>();
  const simHeads = new Map<string, TrackTemplateHead | null>();
  for (const ref of input.templates ?? []) {
    if (ref.lineage !== 'track') continue;
    const key = templateHeadKey(ref.lineage, ref.templateId);
    if (!persistedHeads.has(key)) {
      const row = await input.store.readAggregate(key);
      const head = row === null ? null : parseTemplateHead(row.value.data, ref.lineage, ref.templateId);
      persistedHeads.set(key, head);
      observedVersions.set(key, row?.version ?? 0);
      simHeads.set(key, head);
    }
    const head = simHeads.get(key) ?? null;
    let accepted = false;
    if (!head) {
      accepted = true;
    } else if (ref.templateVersion === head.templateVersion) {
      if (ref.templateDigestSha256 === head.templateDigestSha256) accepted = true; // identical replay, no head change
      else {
        refused.push({
          templateRef: ref,
          incumbentDigestSha256: head.templateDigestSha256,
          reason: 'divergent_digest_for_same_version',
          resolutionAuthority: 'track',
        });
      }
    } else {
      const incoming = parseVersion(ref.templateVersion);
      const incumbent = parseVersion(head.templateVersion);
      if (incoming === null || incumbent === null || incoming < incumbent
        || ref.parentTemplateDigestSha256 !== head.templateDigestSha256) {
        // Nonnumeric versions, stale versions and advances without a linear
        // supersedes chain all fail closed as competing offline heads.
        refused.push({
          templateRef: ref,
          incumbentDigestSha256: head.templateDigestSha256,
          reason: 'concurrent_offline_template_head',
          resolutionAuthority: 'track',
        });
      } else {
        accepted = true;
      }
    }
    if (accepted) simHeads.set(key, { templateVersion: ref.templateVersion, templateDigestSha256: ref.templateDigestSha256 });
  }
  const headUpdates: TrackHeadUpdate[] = [];
  for (const [key, sim] of simHeads) {
    const persisted = persistedHeads.get(key) ?? null;
    if (sim && (!persisted || persisted.templateVersion !== sim.templateVersion
      || persisted.templateDigestSha256 !== sim.templateDigestSha256)) {
      headUpdates.push({
        key,
        observedVersion: observedVersions.get(key) ?? 0,
        templateVersion: sim.templateVersion,
        templateDigestSha256: sim.templateDigestSha256,
      });
    }
  }

  // Records: protection is established from the persisted marker aggregate for
  // every key family, falling back to the incumbent payload; anything
  // unparseable fails closed as protected.
  for (const record of input.records) {
    const markerRow = await input.store.readAggregate(trackControlMarkerKey(record.key));
    const markerProtected = markerRow !== null; // present => protected; malformed => fail closed
    const incumbentRow = await input.store.readRecord(record.key);
    let payloadProtected = false;
    if (incumbentRow) {
      const incumbentPayload = parseJsonObject(incumbentRow.bytes.data);
      payloadProtected = incumbentPayload === null || incumbentPayload['trackControlled'] === true;
    }
    const incumbentContentHash = incumbentRow?.contentHash ?? null;
    let commit = false;
    if (!incumbentRow) {
      commit = true; // creation
    } else if (!markerProtected && !payloadProtected) {
      commit = true; // unprotected incumbent
    } else if (incumbentRow.contentHash === record.payloadDigestSha256
      && incumbentRow.bytes.data === record.payloadBytesUtf8Jcs) {
      commit = true; // identical replay
    } else {
      const payload = parseJsonObject(record.payloadBytesUtf8Jcs);
      commit = record.trackControlled === true && payload !== null
        && hasTrackAuthorityWitness(payload, incumbentRow.contentHash);
    }
    decisions.push({
      key: record.key,
      recordId: record.recordId,
      commit,
      incumbentContentHash,
      markerVersion: markerRow?.version ?? 0,
    });
    if (commit) {
      committed.push(record.recordId);
    } else {
      preserved.push(record.recordId);
      staged.push(`conflict_pending_track_control:${record.recordId}:${record.idempotencyKey}`);
    }
  }

  return Object.freeze({
    committedRecordIds: Object.freeze(committed),
    preservedTrackControlledIds: Object.freeze(preserved),
    stagedConflictProposalIds: Object.freeze(staged),
    refusedConcurrentTemplates: Object.freeze(refused),
    recordDecisions: Object.freeze(decisions),
    templateHeadUpdates: Object.freeze(headUpdates),
  });
};
