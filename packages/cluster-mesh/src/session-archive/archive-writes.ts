// Prepared-write boundary (R3-2) and stale-snapshot detection (N1).
//
// A ledger write is accepted only when preparation issued it: the batch is
// frozen, bound to one state directory, and carries the digest of every row it
// observed. Every persisted invariant is re-derived here, inside the write
// transaction, so correctness never depends on a caller-supplied callback.
// Issuance stays internal: the public subpath (`index.ts`) does not export it.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SessionArchiveConflictError, SessionArchiveLedgerError } from './errors.js';
import { canonicalStringify } from './json.js';
import { legacyArchiveId, type ArchiveRow, type ArchiveUpsert } from './ledger-types.js';
import {
  assertObservationProvenance, isObservationProvenance, OBSERVATION_PROVENANCE,
  observationConfinement, observationPreparation,
  type LocalObservationResult, type ObservationConfinement, type ObservationProvenance,
} from './local-hash.js';
import { assertValidLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from './manifest.js';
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
  /** The phase-A manifest these writes were validated against. */
  readonly manifest: LegacyAdoptionManifest;
  readonly writes: readonly ArchiveWrite[];
}

/** What a caller must present to obtain a batch: never only writes. */
export interface ArchiveBatchInput {
  readonly stateDir: string;
  readonly manifest: LegacyAdoptionManifest;
  readonly writes: readonly ArchiveWrite[];
  /** The genuine preparation these writes were observed under (R3-2, N6). */
  readonly preparation: ArchivePreparation;
}

/**
 * One validated preparation, identified by an object only preparation can
 * create: tokens minted outside it, under another preparation, or under a
 * different confinement policy are not this preparation's observations.
 */
export type ArchivePreparation = object;

export interface ArchivePreparationContext {
  readonly confinement: ObservationConfinement;
  readonly ledger: LedgerBinding;
}

/** What issuance bound a batch to; persistence re-checks every write against it. */
export interface IssuedPreparation {
  readonly preparation: ArchivePreparation;
  readonly confinement: ObservationConfinement;
  readonly ledger: LedgerBinding;
}

/**
 * A state directory captured before asynchronous preparation: its canonical
 * absolute location plus the directory and ledger-file identities (`dev:ino`)
 * observed then, null when absent. Textual path comparison cannot tell two
 * empty ledgers, a moved working directory, or a replaced directory apart
 * (R4-4).
 */
export interface LedgerBinding {
  readonly stateDir: string;
  readonly directoryId: string | null;
  readonly ledgerId: string | null;
}

export const captureLedgerBinding = (stateDir: string): LedgerBinding => {
  const absolute = resolve(stateDir);
  let canonical = absolute;
  try { canonical = realpathSync(absolute); } catch { /* absent: lexical absolute */ }
  const identityOf = (path: string): string | null => {
    try {
      const info = statSync(path, { bigint: true });
      return `${info.dev}:${info.ino}`;
    } catch {
      return null;
    }
  };
  return {
    stateDir: canonical,
    directoryId: identityOf(canonical),
    // The ledger file name is SESSION_ARCHIVE_LEDGER_FILE in ledger.ts.
    ledgerId: identityOf(join(canonical, 'ledger.sqlite3')),
  };
};

const PREPARATIONS = new WeakMap<object, ArchivePreparationContext>();
const BATCH_PREPARATION = new WeakMap<object, IssuedPreparation>();

/** Begin one preparation. Only validated preparation calls this. */
export const beginArchivePreparation = (context: ArchivePreparationContext): ArchivePreparation => {
  const preparation: ArchivePreparation = {};
  PREPARATIONS.set(preparation, context);
  return preparation;
};

/** The preparation and confinement an issued batch is bound to, when genuine. */
export const preparationOf = (batch: ArchiveBatch): IssuedPreparation | undefined =>
  BATCH_PREPARATION.get(batch);

const ISSUED = new WeakSet<object>();

/**
 * Defensive copy of plain data, so the caller keeps no handle on the issued
 * data (R3-2, R5-1): a capability is preserved by identity and only when the
 * private minting registry knows it; accessor-backed input is refused, because
 * a getter would return different data after the copy; and the copy uses
 * `defineProperty` into a null-prototype container when the source has no
 * prototype, so a `__proto__` key stays own data instead of replacing the
 * copy's prototype (N5).
 */
const copyRecord = (value: object): Record<string, unknown> => {
  const copy = Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype) as Record<string, unknown>;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw new SessionArchiveLedgerError(`an archive write must carry plain data, never an accessor-backed ${key}`);
    }
    Object.defineProperty(copy, key, {
      value: copyOf(descriptor.value), enumerable: true, writable: true, configurable: true,
    });
  }
  return copy;
};

const copyOf = <T>(value: T): T => {
  if (value === null || typeof value !== 'object') return value;
  if (isObservationProvenance(value)) return value;
  if (Array.isArray(value)) return value.map((item) => copyOf(item)) as unknown as T;
  return copyRecord(value) as T;
};

/**
 * Freeze every reachable object, including the descendants of an object the
 * caller had already frozen: skipping those left mutable children inside an
 * "issued" batch (R3-2).
 */
const freezeAll = (value: unknown, seen: Set<object> = new Set()): void => {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  Object.freeze(value);
  for (const item of Object.values(value as Record<string, unknown>)) freezeAll(item, seen);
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

/**
 * Merge the incoming entry with what is already registered, field by field.
 * The identity is the incoming entry's: a manifest that names no version never
 * inherits the final identity it was never registered under (R3-1). Preparation
 * and the write transaction derive the persisted entry from the same function,
 * so the ledger can re-derive instead of trusting the write (R3-2).
 */
export const effectiveEntry = (entry: LegacyAdoptionEntry, prior: LegacyAdoptionEntry | undefined): LegacyAdoptionEntry => ({
  ...entry,
  remoteReceipt: {
    versionId: entry.remoteReceipt.versionId,
    etag: entry.remoteReceipt.etag ?? prior?.remoteReceipt.etag ?? null,
    ciphertextSizeBytes: entry.remoteReceipt.ciphertextSizeBytes ?? prior?.remoteReceipt.ciphertextSizeBytes ?? null,
    ciphertextSha256: entry.remoteReceipt.ciphertextSha256 ?? prior?.remoteReceipt.ciphertextSha256 ?? null,
    ciphertextSha256Excerpt: entry.remoteReceipt.ciphertextSha256Excerpt ?? prior?.remoteReceipt.ciphertextSha256Excerpt ?? null,
    retentionMode: entry.remoteReceipt.retentionMode ?? prior?.remoteReceipt.retentionMode ?? null,
    retentionUntil: entry.remoteReceipt.retentionUntil ?? prior?.remoteReceipt.retentionUntil ?? null,
  },
  plaintext: {
    compressedSizeBytes: entry.plaintext.compressedSizeBytes ?? prior?.plaintext.compressedSizeBytes ?? null,
    compressedSha256: entry.plaintext.compressedSha256 ?? prior?.plaintext.compressedSha256 ?? null,
    compressedSha256Excerpt: entry.plaintext.compressedSha256Excerpt ?? prior?.plaintext.compressedSha256Excerpt ?? null,
  },
  local: { path: entry.local.path ?? prior?.local.path ?? null },
  completeness: deriveCompleteness(entry.provenance.evidenceLevels),
});

/** The entry the validated manifest prepares for one object key. */
const preparedEntry = (manifest: LegacyAdoptionManifest, objectKey: string): LegacyAdoptionEntry => {
  const entry = manifest.entries.find((candidate) => candidate.objectKey === objectKey);
  if (entry === undefined) throw new SessionArchiveLedgerError(`preparation never described ${objectKey}; it cannot be issued`);
  return entry;
};

/**
 * Bind one write's observation to this preparation: the token must be the
 * exact observation the write records, minted by the hashing this
 * preparation ran, under the confinement this preparation validated, for the
 * retained archive the effective entry declares. An entry declaring no local
 * archive accepts only the absent token; a required local observation is
 * never satisfied by absent evidence, by a token replayed from another
 * preparation, or by one hashed under another root or forbidden set (R3-2,
 * N6, MAJOR 10). The proven missing flag is returned for its caller to use,
 * never recomputed from the declared observation.
 */
const assertProvenanceBinding = (write: ArchiveWrite, issued: IssuedPreparation): LocalObservationResult => {
  const item = write.upsert;
  const token = write.observation;
  const proven = assertObservationProvenance(token, item.metadata.localObserved);
  if (item.metadata.entry.local.path === null) {
    if (token[OBSERVATION_PROVENANCE] !== 'absent') {
      throw new SessionArchiveLedgerError(`${item.objectKey} records a hashed observation its entry does not declare`);
    }
    return proven;
  }
  if (observationPreparation(token) !== issued.preparation) {
    throw new SessionArchiveLedgerError(`${item.objectKey} has no hashed observation from this preparation`);
  }
  if (token.path !== item.metadata.entry.local.path) {
    throw new SessionArchiveLedgerError(`${item.objectKey} observation is not for the retained archive its entry declares`);
  }
  const confinement = observationConfinement(token);
  const expected = issued.confinement;
  if (confinement === null || confinement.root !== expected.root
    || confinement.forbid.length !== expected.forbid.length
    || confinement.forbid.some((dir, index) => dir !== expected.forbid[index])) {
    throw new SessionArchiveLedgerError(`${item.objectKey} observation was hashed under a different confinement policy`);
  }
  return proven;
};

/**
 * Issue a batch. Issuance is exclusive to validated preparation: the manifest
 * is validated as a whole, every write must be one identity that manifest
 * prepares, and every observation must carry this preparation's hashing
 * provenance. The data is copied and frozen at every level (R3-2, N6).
 */
export const issueArchiveBatch = (input: ArchiveBatchInput): ArchiveBatch => {
  const context = PREPARATIONS.get(input.preparation);
  if (context === undefined) {
    throw new SessionArchiveLedgerError('archive writes can only be issued by a genuine preparation');
  }
  const issued: IssuedPreparation = { preparation: input.preparation, confinement: context.confinement, ledger: context.ledger };
  const manifest = assertValidLegacyAdoptionManifest(input.manifest);
  const writes = input.writes.map((write) => copyOf(write));
  for (const write of writes) {
    const entry = preparedEntry(manifest, write.upsert.objectKey);
    const prepared = legacyArchiveId({
      namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: entry.remoteReceipt.versionId,
    });
    if (write.upsert.archiveId !== prepared || write.upsert.namespaceId !== manifest.namespace.namespaceId
      || write.upsert.bucket !== manifest.namespace.bucket || write.upsert.prefix !== manifest.namespace.prefix
      || write.upsert.versionId !== entry.remoteReceipt.versionId || write.upsert.kid !== entry.crypto.kid) {
      throw new SessionArchiveLedgerError(`${write.upsert.objectKey} is not the identity preparation validated`);
    }
    assertProvenanceBinding(write, issued);
  }
  const batch: ArchiveBatch = { stateDir: context.ledger.stateDir, manifest: copyOf(manifest), writes };
  freezeAll(batch);
  ISSUED.add(batch);
  BATCH_PREPARATION.set(batch, issued);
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
 * Transactional invariants for one write: identity, evidence, lifecycle,
 * receipt preservation and the phase-A entry its manifest prepares. Called by
 * the ledger inside `BEGIN IMMEDIATE`; it must not depend on anything the
 * caller can choose (R3-2).
 */
export const assertWriteInvariants = (write: ArchiveWrite, current: readonly ArchiveRow[], manifest: LegacyAdoptionManifest, issued: IssuedPreparation): void => {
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
  // The declared observation must be the one this preparation's hashing
  // produced, under this preparation's confinement, for this entry's retained
  // archive: the proven result (missing flag included) drives every derived
  // field below, never a recomputation from the declared observation.
  const proven = assertProvenanceBinding(write, issued);
  const local: LocalObservationResult = { observation: proven.observation, missing: proven.missing };
  // A hashed token is stale when the retained file no longer matches it
  // exactly: replaying genuine evidence after the file changed is refused
  // here, inside the write transaction (R3-2, N6).
  if (proven.observation !== null) {
    const recorded = proven.observation;
    const now = lstatSync(recorded.path, { bigint: true, throwIfNoEntry: false });
    if (now === undefined || String(now.dev) !== recorded.dev || String(now.ino) !== recorded.ino
      || now.size !== BigInt(recorded.sizeBytes) || String(now.mtimeNs) !== recorded.mtimeNs
      || String(now.ctimeNs) !== recorded.ctimeNs || Number(now.mode & 0o7777n) !== recorded.mode) {
      throw new SessionArchiveConflictError(`${objectKey} retained archive changed after preparation`);
    }
  }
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
  const previousId = item.previousArchiveId;
  if (item.versionId !== null && provisional !== undefined && previousId !== provisional.archiveId) {
    throw new SessionArchiveConflictError(`${objectKey} still holds the active provisional identity ${provisional.archiveId}; finalisation must retire it in the same write`);
  }
  const previous = previousId === undefined ? undefined : current.find((row) => row.archiveId === previousId);
  if (previousId !== undefined) {
    if (item.versionId === null) throw new SessionArchiveConflictError(`${objectKey} cannot finalise toward a provisional identity`);
    if (previous === undefined || previous.namespaceId !== item.namespaceId || previous.objectKey !== objectKey) {
      throw new SessionArchiveConflictError(`previous identity ${previousId} is not registered for ${objectKey}`);
    }
    if (previous.versionId !== null) throw new SessionArchiveConflictError(`previous identity ${previousId} is not the provisional identity of ${objectKey}`);
    // Only an adoption-pending provisional may be retired: an archive under
    // cleanup fencing is never pulled back into the adoption flow, whatever
    // its hold currently allows (N2, R4-1).
    if (previous.status !== 'ADOPTION_PENDING') {
      throw new SessionArchiveConflictError(`${objectKey} previous identity ${previousId} is in lifecycle state ${previous.status}; only an adoption-pending provisional can be retired`);
    }
    if (previous.deletionEligible === true) throw new SessionArchiveConflictError(`${objectKey} carries a deletion-eligible ${previousId}`);
  }
  // The write must leave exactly one active identity, judged on the state it
  // produces rather than the state it found: a new finalised identity that
  // competes with an already registered one is as invalid as a duplicate that
  // was already there (R3-1, R4-2).
  const leftover = active.filter((row) => row.archiveId !== item.archiveId && row.archiveId !== previousId);
  if (leftover.length > 0) {
    throw new SessionArchiveConflictError(`${objectKey} would hold ${leftover.length + 1} active identities; exactly one is allowed`);
  }
  // Evidence accumulates across finalisation: the row being updated and the
  // provisional it retires both keep every field already registered (R4-2).
  if (target !== undefined) assertReceiptPreserved(item, target.metadata.entry);
  if (previous !== undefined && previous !== target) assertReceiptPreserved(item, previous.metadata.entry);
  // Provenance was bound above, before any derived field was trusted.
  // Complete phase-A validation, at persistence: the stored entry must still be
  // an entry phase A accepts, and the very entry preparation derives from the
  // manifest and the rows this transaction can see (R3-2, N6).
  const validated = assertValidLegacyAdoptionManifest({
    schema: 'legacy-adoption-v1',
    namespace: { namespaceId: item.namespaceId, bucket: item.bucket, prefix: item.prefix },
    entries: [entry],
  });
  const prior = current.find((row) => row.status !== 'SUPERSEDED');
  const derived = effectiveEntry(preparedEntry(manifest, objectKey), prior?.metadata.entry);
  if (canonicalStringify(validated.entries[0]) !== canonicalStringify(derived)) {
    throw new SessionArchiveConflictError(`${objectKey} is not the phase-A entry its manifest prepares`);
  }
};
