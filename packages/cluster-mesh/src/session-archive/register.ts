// Phase A offline registration (DESIGN-r4-clean section 4.3): validate the
// operator manifest, hash retained local archives with bounded streaming,
// compare every operator value that is already registered, persist
// ADOPTION_PENDING plus the deletion-ineligibility hold. This module performs
// zero remote operations: it imports no network or storage client and never
// calls the remote-client boundary.
import { createHash } from 'node:crypto';
import { SessionArchiveConflictError, SessionArchiveLedgerError, SessionArchiveManifestError } from './errors.js';
import { archiveRowSnapshot, assertIssuedBatch, issueArchiveBatch, type ArchiveBatch, type ArchiveWrite } from './archive-writes.js';
import { assertConfinedLocalPath, absentLocalEvidence, observeLocalFile, type HashedObservation } from './local-hash.js';
import { legacyArchiveId, openSessionArchiveLedger, openSessionArchiveLedgerForRead, type ArchiveRow, type SessionArchiveLedger } from './ledger.js';
import { assertConsistentDigestPair, assertValidLegacyAdoptionManifest, canonicalLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from './manifest.js';
import { archiveReportFromRow, deriveCompleteness, discrepanciesOf, evidenceLevelsOf, missingFieldsOf, reportFor, type ArchiveReport, type RegisterReport } from './register-report.js';


export interface SessionArchiveRegistrationInput {
  readonly manifest: LegacyAdoptionManifest;
  /** Operator-configured root holding the retained archives (MAJOR 12). */
  readonly retainedRoot?: string;
  /** Ledger state directory: never evidence, and never written by a plan. */
  readonly stateDir?: string;
  readonly now?: () => string;
}

/** A registration that has read the ledger and hashed its files, not yet written. */
export interface PreparedLegacyRegistration {
  /** Issued, frozen and bound to `stateDir`; never assembled by a caller. */
  readonly batch: ArchiveBatch;
}

const manifestDigestOf = (manifest: LegacyAdoptionManifest): string =>
  createHash('sha256').update(canonicalLegacyAdoptionManifest(manifest)).digest('hex');

const forbiddenDirs = (input: SessionArchiveRegistrationInput): string[] =>
  (input.stateDir === undefined || input.stateDir === '' ? [] : [input.stateDir]);

/**
 * Local evidence is re-observed on every pass: a stored observation is never
 * reused, so a changed or removed archive cannot keep stale evidence (MAJOR
 * 11).
 */
const observeLocal = async (path: string | null, input: SessionArchiveRegistrationInput, now: string): Promise<HashedObservation> => {
  if (path === null) return { observation: null, missing: false, provenance: absentLocalEvidence() };
  if (input.retainedRoot === undefined) {
    throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
  }
  return observeLocalFile(path, now, { root: input.retainedRoot, forbid: forbiddenDirs(input) });
};

/**
 * Refuse an unusable local path before the ledger exists: a manifest naming a
 * file outside the retained root, a dotfile or a symlink must not create state.
 */
const assertLocalEvidence = async (manifest: LegacyAdoptionManifest, input: SessionArchiveRegistrationInput): Promise<void> => {
  for (const entry of manifest.entries) {
    const path = entry.local.path;
    if (path === null) continue;
    if (input.retainedRoot === undefined) {
      throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
    }
    await assertConfinedLocalPath(path, { root: input.retainedRoot, forbid: forbiddenDirs(input) });
  }
};

const conflictIfBoth = (objectKey: string, field: string, incoming: string | number | null, stored: string | number | null): void => {
  if (incoming !== null && stored !== null && incoming !== stored) {
    throw new SessionArchiveConflictError(`${objectKey} field ${field} differs from the registered receipt`);
  }
};

/**
 * Every receipt field is compared: `etag`, `retentionMode` and
 * `retentionUntil` included, so a COMPLIANCE to GOVERNANCE downgrade or a
 * shortened retention is refused instead of overwritten (MAJOR 6).
 */
const assertSameReceipt = (incoming: LegacyAdoptionEntry, stored: LegacyAdoptionEntry): void => {
  const key = incoming.objectKey;
  conflictIfBoth(key, 'versionId', incoming.remoteReceipt.versionId, stored.remoteReceipt.versionId);
  conflictIfBoth(key, 'etag', incoming.remoteReceipt.etag, stored.remoteReceipt.etag);
  conflictIfBoth(key, 'ciphertextSizeBytes', incoming.remoteReceipt.ciphertextSizeBytes, stored.remoteReceipt.ciphertextSizeBytes);
  conflictIfBoth(key, 'ciphertextSha256', incoming.remoteReceipt.ciphertextSha256, stored.remoteReceipt.ciphertextSha256);
  conflictIfBoth(key, 'ciphertextSha256Excerpt', incoming.remoteReceipt.ciphertextSha256Excerpt, stored.remoteReceipt.ciphertextSha256Excerpt);
  conflictIfBoth(key, 'retentionMode', incoming.remoteReceipt.retentionMode, stored.remoteReceipt.retentionMode);
  conflictIfBoth(key, 'retentionUntil', incoming.remoteReceipt.retentionUntil, stored.remoteReceipt.retentionUntil);
  conflictIfBoth(key, 'compressedSizeBytes', incoming.plaintext.compressedSizeBytes, stored.plaintext.compressedSizeBytes);
  conflictIfBoth(key, 'compressedSha256', incoming.plaintext.compressedSha256, stored.plaintext.compressedSha256);
  conflictIfBoth(key, 'compressedSha256Excerpt', incoming.plaintext.compressedSha256Excerpt, stored.plaintext.compressedSha256Excerpt);
  conflictIfBoth(key, 'kid', incoming.crypto.kid, stored.crypto.kid);
};

/** Merge the incoming entry with what is already registered, field by field.
 * The identity is the incoming entry's: a manifest that names no version never
 * inherits the final identity it was never registered under (R3-1). */
const effectiveEntry = (entry: LegacyAdoptionEntry, prior: LegacyAdoptionEntry | undefined): LegacyAdoptionEntry => ({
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

/**
 * Merging two evidence sources can create a digest pair neither source had, so
 * the merged pair is validated again before it is persisted (N3).
 */
const assertMergedDigests = (effective: LegacyAdoptionEntry): void => {
  try {
    assertConsistentDigestPair(effective.remoteReceipt.ciphertextSha256, effective.remoteReceipt.ciphertextSha256Excerpt,
      `${effective.objectKey} remoteReceipt.ciphertextSha256`);
    assertConsistentDigestPair(effective.plaintext.compressedSha256, effective.plaintext.compressedSha256Excerpt,
      `${effective.objectKey} plaintext.compressedSha256`);
  } catch (error) {
    // The incoming manifest is valid on its own; the contradiction only exists
    // against what is already registered.
    throw error instanceof SessionArchiveManifestError
      ? new SessionArchiveConflictError(`${effective.objectKey} merged digest pair contradicts the registered receipt: ${error.message}`)
      : error;
  }
};

/** Read-only assessment: validates and hashes, writes nothing. */
export const planLegacyRegistration = async (input: SessionArchiveRegistrationInput): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  const manifest = assertValidLegacyAdoptionManifest(input.manifest);
  await assertLocalEvidence(manifest, input);
  const archives: ArchiveReport[] = [];
  for (const entry of manifest.entries) {
    const effective = effectiveEntry(entry, undefined);
    const local = await observeLocal(effective.local.path, input, now());
    archives.push(reportFor({
      archiveId: legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId }),
      entry: effective,
      localObserved: local.observation,
      discrepancies: discrepanciesOf(effective, local),
      status: 'ADOPTION_PENDING',
      completeness: deriveCompleteness(evidenceLevelsOf(local.observation)),
      deletionEligible: false,
    }));
  }
  return { dryRun: true, persisted: false, networkCalls: 0, archives };
};

/**
 * Read the ledger and hash the retained files, without writing. Hashing is
 * slow enough for another registration to commit in between, so preparation
 * also records the archive ids it observed: the write transaction re-reads the
 * rows, re-runs the receipt checks and refuses a stale snapshot (N1).
 */
export const prepareLegacyRegistration = async (input: SessionArchiveRegistrationInput & { readonly stateDir: string }): Promise<PreparedLegacyRegistration> => {
  const now = input.now ?? (() => new Date().toISOString());
  const manifest = assertValidLegacyAdoptionManifest(input.manifest);
  const digest = manifestDigestOf(manifest);
  await assertLocalEvidence(manifest, input);
  // Preparation is genuinely read-only: it hashes the retained files and reads
  // the ledger, so a refused or abandoned preparation leaves no state directory,
  // key or database behind (R3-3).
  const ledger: SessionArchiveLedger = openSessionArchiveLedgerForRead(input.stateDir);
  try {
    const writes: ArchiveWrite[] = [];
    for (const entry of manifest.entries) {
      const current: ArchiveRow[] = ledger.findArchives(manifest.namespace.namespaceId, entry.objectKey);
      // Exactly one identity is active. A retired provisional row is never
      // merged into, so its successor's accumulated evidence survives, and an
      // ambiguous ledger is refused rather than resolved by sort order (R3-1).
      const active = current.filter((row) => row.status !== 'SUPERSEDED');
      if (active.length > 1) {
        throw new SessionArchiveConflictError(`${entry.objectKey} holds ${active.length} active identities; exactly one is allowed`);
      }
      for (const row of current) assertSameReceipt(entry, row.metadata.entry);
      const effective = effectiveEntry(entry, active[0]?.metadata.entry);
      assertMergedDigests(effective);
      const local = await observeLocal(effective.local.path, input, now());
      const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId });
      // A finalised object key never returns to its provisional identity: the
      // final identity is assigned once (design section 4.3).
      if (effective.remoteReceipt.versionId === null && current.some((row) => row.versionId !== null)) {
        throw new SessionArchiveConflictError(`${entry.objectKey} is already finalised; a registration without a version id cannot return to a provisional identity`);
      }
      // Only an *active* provisional identity is retired by a finalising
      // write; a retired one stays superseded, and repeating the transition is
      // an idempotent upsert of the final identity (MAJOR 7, R3-1).
      const provisional = active.find((row) => row.versionId === null && row.archiveId !== archiveId);
      writes.push({
        upsert: {
          archiveId,
          previousArchiveId: effective.remoteReceipt.versionId !== null ? provisional?.archiveId : undefined,
          namespaceId: manifest.namespace.namespaceId,
          bucket: manifest.namespace.bucket,
          prefix: manifest.namespace.prefix,
          objectKey: entry.objectKey,
          versionId: effective.remoteReceipt.versionId,
          status: 'ADOPTION_PENDING',
          completeness: deriveCompleteness(evidenceLevelsOf(local.observation)),
          kid: effective.crypto.kid,
          ciphertextSizeBytes: effective.remoteReceipt.ciphertextSizeBytes,
          metadata: {
            entry: effective, manifestDigest: digest, localObserved: local.observation,
            discrepancies: discrepanciesOf(effective, local),
            missingFields: missingFieldsOf(effective, local.observation),
            registeredAt: active[0]?.metadata.registeredAt ?? now(),
          },
        },
        // The whole observed snapshot, not just the archive ids: an enrichment
        // of the same identity also invalidates this preparation (N1).
        observed: archiveRowSnapshot(current),
        // Only a write carrying the provenance of this hashing may be
        // persisted: preparation is the sole issuer of that proof (R3-2, N6).
        observation: local.provenance,
      });
    }
    return { batch: issueArchiveBatch(input.stateDir, writes) };
  } finally {
    ledger.close();
  }
};

/** Persist a prepared registration in one write transaction. */
export const commitPreparedRegistration = (input: { readonly stateDir: string; readonly prepared: PreparedLegacyRegistration; readonly now?: () => string }): RegisterReport => {
  const now = input.now ?? (() => new Date().toISOString());
  // Only a batch that preparation issued can be committed, and only against
  // the ledger it was prepared for: a structurally built write is refused
  // before the ledger opens (R3-2).
  const batch = assertIssuedBatch(input.prepared.batch);
  if (batch.stateDir !== input.stateDir) {
    throw new SessionArchiveLedgerError(`this preparation was issued for ${batch.stateDir}, not ${input.stateDir}`);
  }
  const ledger: SessionArchiveLedger = openSessionArchiveLedger(input.stateDir);
  try {
    ledger.applyArchives(batch, now());
    // Reports are read back from the ledger: status and deletion eligibility
    // are persisted state, never a constant (BLOCKER 2).
    const archives = batch.writes.map((write) => {
      const row = ledger.findArchives(write.upsert.namespaceId, write.upsert.objectKey)
        .find((item) => item.archiveId === write.upsert.archiveId);
      if (row === undefined) throw new SessionArchiveLedgerError(`registered archive ${write.upsert.archiveId} is missing from the ledger`);
      return archiveReportFromRow(row);
    });
    return { dryRun: false, persisted: true, networkCalls: 0, archives };
  } finally {
    ledger.close();
  }
};

/** Phase A registration. Nothing here can reach a remote client: the module
 * imports no network client and never calls the remote-client boundary. */
export const registerLegacyArchives = async (input: SessionArchiveRegistrationInput & { readonly stateDir: string }): Promise<RegisterReport> =>
  commitPreparedRegistration({ stateDir: input.stateDir, prepared: await prepareLegacyRegistration(input), now: input.now });
