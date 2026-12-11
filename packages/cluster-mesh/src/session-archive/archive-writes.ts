// Prepared-write boundary (R3-2) and stale-snapshot detection (N1).
//
// A ledger write is accepted only when preparation issued it: the batch is
// frozen, bound to one state directory, and carries the digest of every row it
// observed. Every persisted invariant is re-derived here, inside the write
// transaction, so correctness never depends on a caller-supplied callback.
// Issuance stays internal: the public subpath (`index.ts`) does not export it.
import { createHash } from 'node:crypto';
import { SessionArchiveConflictError, SessionArchiveLedgerError } from './errors.js';
import { canonicalStringify } from './json.js';
import { legacyArchiveId, type ArchiveRow, type ArchiveUpsert } from './ledger-types.js';
import { assertObservationProvenance, type LocalObservationResult, type ObservationProvenance } from './local-hash.js';
import { deriveCompleteness, discrepanciesOf, evidenceLevelsOf, missingFieldsOf } from './register-report.js';

/** One prepared write: the upsert plus the rows it was prepared against. */
export interface ArchiveWrite {
  readonly upsert: ArchiveUpsert;
  /** One digest per row observed during preparation; divergence is staleness. */
  readonly observed: readonly string[];
  /** Proof that `upsert.metadata.localObserved` came from hashing (R3-2). */
  readonly observation: ObservationProvenance;
}

/** Writes issued together for one target ledger. */
export interface ArchiveBatch {
  readonly stateDir: string;
  readonly writes: readonly ArchiveWrite[];
}

const ISSUED = new WeakSet<object>();

const deepFreeze = (value: unknown): void => {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const item of Object.values(value as Record<string, unknown>)) deepFreeze(item);
};

const digestOf = (value: unknown): string => createHash('sha256').update(canonicalStringify(value)).digest('hex');

/** Digest of one stored row: identity, lifecycle and the decrypted metadata. */
const rowDigest = (row: ArchiveRow): string => digestOf({
  archiveId: row.archiveId, namespaceId: row.namespaceId, objectKey: row.objectKey, versionId: row.versionId,
  status: row.status, completeness: row.completeness, kid: row.kid,
  ciphertextSizeBytes: row.ciphertextSizeBytes, deletionEligible: row.deletionEligible, metadata: row.metadata,
});

/** The snapshot a preparation records and the transaction re-checks (N1). */
export const archiveRowSnapshot = (rows: readonly ArchiveRow[]): string[] => rows.map(rowDigest);

/** Issue a batch: frozen, bound to its ledger, and registered as issued. */
export const issueArchiveBatch = (stateDir: string, writes: readonly ArchiveWrite[]): ArchiveBatch => {
  const batch: ArchiveBatch = {
    stateDir,
    writes: writes.map((write) => ({ upsert: write.upsert, observed: [...write.observed], observation: write.observation })),
  };
  deepFreeze(batch);
  ISSUED.add(batch);
  return batch;
};

/** Refuse anything preparation did not issue, including a structural copy. */
export const assertIssuedBatch = (candidate: ArchiveBatch): ArchiveBatch => {
  if (candidate === null || typeof candidate !== 'object' || !ISSUED.has(candidate)) {
    throw new SessionArchiveLedgerError('an archive write batch must be issued by preparation, never constructed by hand');
  }
  return candidate;
};

/** Batch-wide uniqueness: one write per object key, identity and destination. */
export const assertBatchInvariants = (batch: ArchiveBatch): void => {
  const keys = new Set<string>();
  const identities = new Set<string>();
  const destinations = new Set<string>();
  for (const { upsert: item } of batch.writes) {
    const key = `${item.namespaceId}\u0000${item.objectKey}`;
    if (keys.has(key)) throw new SessionArchiveConflictError(`one batch carries two writes for ${item.objectKey}`);
    keys.add(key);
    if (identities.has(item.archiveId)) throw new SessionArchiveConflictError(`one batch carries two writes for identity ${item.archiveId}`);
    identities.add(item.archiveId);
    const previous = item.previousArchiveId;
    if (previous !== undefined) {
      if (destinations.has(previous)) throw new SessionArchiveConflictError(`one batch retires ${previous} toward two destinations`);
      destinations.add(previous);
    }
  }
  for (const destination of destinations) {
    if (identities.has(destination)) throw new SessionArchiveConflictError('one batch retires an identity toward a destination it also writes');
  }
};

const fieldsOf = (entry: ArchiveUpsert['metadata']['entry']): Record<string, string | number | null> => ({
  versionId: entry.remoteReceipt.versionId,
  etag: entry.remoteReceipt.etag,
  ciphertextSizeBytes: entry.remoteReceipt.ciphertextSizeBytes,
  ciphertextSha256: entry.remoteReceipt.ciphertextSha256,
  ciphertextSha256Excerpt: entry.remoteReceipt.ciphertextSha256Excerpt,
  retentionMode: entry.remoteReceipt.retentionMode,
  retentionUntil: entry.remoteReceipt.retentionUntil,
  compressedSizeBytes: entry.plaintext.compressedSizeBytes,
  compressedSha256: entry.plaintext.compressedSha256,
  compressedSha256Excerpt: entry.plaintext.compressedSha256Excerpt,
  kid: entry.crypto.kid,
});

/** Stored evidence may be enriched by a later write, never dropped or changed. */
const assertReceiptPreserved = (item: ArchiveUpsert, stored: ArchiveUpsert['metadata']['entry']): void => {
  const recorded = fieldsOf(stored);
  for (const [field, incoming] of Object.entries(fieldsOf(item.metadata.entry))) {
    const had = recorded[field] ?? null;
    if (had === null) continue;
    if (incoming === null) throw new SessionArchiveConflictError(`${item.objectKey} field ${field} would be dropped from the registered receipt`);
    if (incoming !== had) throw new SessionArchiveConflictError(`${item.objectKey} field ${field} differs from the registered receipt`);
  }
};

/**
 * Transactional invariants for one write: identity, evidence, lifecycle and
 * receipt preservation. Called by the ledger inside `BEGIN IMMEDIATE`; it must
 * not depend on anything the caller can choose (R3-2).
 */
export const assertWriteInvariants = (write: ArchiveWrite, current: readonly ArchiveRow[]): void => {
  const item = write.upsert;
  const entry = item.metadata.entry;
  const objectKey = item.objectKey;
  const expected = legacyArchiveId({ namespaceId: item.namespaceId, objectKey, versionId: item.versionId });
  if (item.archiveId !== expected) {
    throw new SessionArchiveConflictError(`${objectKey} identity ${item.archiveId} is not derived from the version it declares`);
  }
  if (entry.objectKey !== objectKey || entry.remoteReceipt.versionId !== item.versionId
    || entry.crypto.kid !== item.kid || entry.remoteReceipt.ciphertextSizeBytes !== item.ciphertextSizeBytes) {
    throw new SessionArchiveConflictError(`${objectKey} identity columns and metadata disagree`);
  }
  // The declared observation must be the one the hashing produced: the ledger
  // recomputes every derived field instead of trusting the write.
  const local: LocalObservationResult = {
    observation: item.metadata.localObserved,
    missing: entry.local.path !== null && item.metadata.localObserved === null,
  };
  const declared = evidenceLevelsOf(item.metadata.localObserved);
  const levels = entry.provenance.evidenceLevels;
  if (levels.some((level) => !declared.includes(level))) {
    throw new SessionArchiveConflictError(`${objectKey} claims evidence ${levels.join(',')} that its recorded observation cannot support`);
  }
  if (item.completeness !== deriveCompleteness(levels)) {
    throw new SessionArchiveConflictError(`${objectKey} completeness ${item.completeness} does not follow its evidence`);
  }
  if (canonicalStringify(item.metadata.discrepancies) !== canonicalStringify(discrepanciesOf(entry, local))) {
    throw new SessionArchiveConflictError(`${objectKey} records discrepancies that its own observation does not support`);
  }
  if (canonicalStringify(item.metadata.missingFields) !== canonicalStringify(missingFieldsOf(entry, item.metadata.localObserved))) {
    throw new SessionArchiveConflictError(`${objectKey} records missing fields that its own evidence does not support`);
  }
  if (item.status !== 'ADOPTION_PENDING') {
    throw new SessionArchiveConflictError(`${objectKey} cannot be persisted in lifecycle state ${item.status} by phase A`);
  }
  const target = current.find((row) => row.archiveId === item.archiveId);
  if (target !== undefined && target.status === 'SUPERSEDED') {
    throw new SessionArchiveConflictError(`${objectKey} identity ${item.archiveId} was superseded and never becomes active again`);
  }
  // Phase A may only re-write a row that is still adoption-pending: an
  // archive under cleanup fencing is never dragged back into the adoption
  // flow by a later registration (N2).
  if (target !== undefined && target.status !== 'ADOPTION_PENDING') {
    throw new SessionArchiveConflictError(`${objectKey} cannot be re-registered in lifecycle state ${target.status}`);
  }
  const active = current.filter((row) => row.status !== 'SUPERSEDED');
  if (active.length > 1) {
    throw new SessionArchiveConflictError(`${objectKey} holds ${active.length} active identities; exactly one is allowed`);
  }
  if (item.versionId === null && current.some((row) => row.versionId !== null)) {
    throw new SessionArchiveConflictError(`${objectKey} is already finalised; a registration without a version id cannot re-create its provisional identity`);
  }
  const provisional = active.find((row) => row.versionId === null);
  if (item.versionId !== null && provisional !== undefined && item.previousArchiveId !== provisional.archiveId) {
    throw new SessionArchiveConflictError(`${objectKey} still holds the active provisional identity ${provisional.archiveId}; finalisation must retire it in the same write`);
  }
  const previousId = item.previousArchiveId;
  if (previousId !== undefined) {
    if (item.versionId === null) throw new SessionArchiveConflictError(`${objectKey} cannot finalise toward a provisional identity`);
    const previous = current.find((row) => row.archiveId === previousId);
    if (previous === undefined || previous.namespaceId !== item.namespaceId || previous.objectKey !== objectKey) {
      throw new SessionArchiveConflictError(`previous identity ${previousId} is not registered for ${objectKey}`);
    }
    if (previous.versionId !== null) throw new SessionArchiveConflictError(`previous identity ${previousId} is not the provisional identity of ${objectKey}`);
    if (previous.status === 'SUPERSEDED') throw new SessionArchiveConflictError(`${objectKey} previous identity ${previousId} was already superseded`);
    if (previous.deletionEligible === true) throw new SessionArchiveConflictError(`${objectKey} carries a deletion-eligible ${previousId}`);
  }
  if (target !== undefined) assertReceiptPreserved(item, target.metadata.entry);
  // Nothing above proves where the observation came from: only the minted
  // provenance does, so it is checked last and refuses a hand-built observation
  // whatever its derived fields claim (R3-2, N6).
  assertObservationProvenance(write.observation, item.metadata.localObserved);
};
