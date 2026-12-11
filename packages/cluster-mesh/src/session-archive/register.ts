// Phase A offline registration (DESIGN-r4-clean section 4.3): validate the
// operator manifest, hash retained local archives with bounded streaming,
// compare every operator value that is already registered, persist
// ADOPTION_PENDING plus the deletion-ineligibility hold. This module performs
// zero remote operations: it imports no network or storage client and never
// calls the remote-client boundary.
import { createHash } from 'node:crypto';
import { SessionArchiveConflictError, SessionArchiveLedgerError, SessionArchiveManifestError } from './errors.js';
import { assertConfinedLocalPath, observeLocalFile, type LocalObservationResult } from './local-hash.js';
import { legacyArchiveId, openSessionArchiveLedger, type ArchiveRow, type ArchiveWrite, type SessionArchiveLedger } from './ledger.js';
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
  readonly writes: readonly ArchiveWrite[];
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
const observeLocal = async (path: string | null, input: SessionArchiveRegistrationInput, now: string): Promise<LocalObservationResult> => {
  if (path === null) return { observation: null, missing: false };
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

/** Merge the incoming entry with what is already registered, field by field. */
const effectiveEntry = (entry: LegacyAdoptionEntry, prior: LegacyAdoptionEntry | undefined): LegacyAdoptionEntry => ({
  ...entry,
  remoteReceipt: {
    versionId: entry.remoteReceipt.versionId ?? prior?.remoteReceipt.versionId ?? null,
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

/** Read-only assessment: validates and hashes, writes nothing. */
export const planLegacyRegistration = async (input: SessionArchiveRegistrationInput): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  await assertLocalEvidence(input.manifest, input, '');
  const archives: ArchiveReport[] = [];
  for (const entry of input.manifest.entries) {
    const localObserved = await observeLocal(entry.local.path, input, '', now());
    const effective = effectiveEntry(entry, undefined);
    archives.push(reportFor({
      archiveId: legacyArchiveId({ namespaceId: input.manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId }),
      entry: effective,
      localObserved,
      discrepancies: discrepanciesOf(effective, localObserved),
      status: 'ADOPTION_PENDING',
      completeness: deriveCompleteness(evidenceLevelsOf(localObserved)),
      deletionEligible: false,
    }));
  }
  return { dryRun: true, persisted: false, networkCalls: 0, archives };
};

/** Phase A registration. Nothing here can reach a remote client: the module
 * imports no network client and never calls the remote-client boundary. */
export const registerLegacyArchives = async (input: SessionArchiveRegistrationInput & { readonly stateDir: string }): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  const { manifest, stateDir } = input;
  const digest = manifestDigestOf(manifest);
  await assertLocalEvidence(manifest, input, stateDir);
  const ledger: SessionArchiveLedger = openSessionArchiveLedger(stateDir);
  try {
    const upserts: ArchiveUpsert[] = [];
    for (const entry of manifest.entries) {
      const existing: ArchiveRow[] = ledger.findArchives(manifest.namespace.namespaceId, entry.objectKey);
      for (const row of existing) assertSameReceipt(entry, row.metadata.entry);
      const prior = existing[0]?.metadata.entry;
      const effective = effectiveEntry(entry, prior);
      const localObserved = await observeLocal(effective.local.path, input, stateDir, now());
      const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId });
      upserts.push({
        archiveId,
        previousArchiveId: existing.find((row) => row.archiveId !== archiveId)?.archiveId,
        namespaceId: manifest.namespace.namespaceId,
        bucket: manifest.namespace.bucket,
        prefix: manifest.namespace.prefix,
        objectKey: entry.objectKey,
        versionId: effective.remoteReceipt.versionId,
        status: 'ADOPTION_PENDING',
        completeness: deriveCompleteness(evidenceLevelsOf(localObserved)),
        kid: effective.crypto.kid,
        ciphertextSizeBytes: effective.remoteReceipt.ciphertextSizeBytes,
        metadata: {
          entry: effective, manifestDigest: digest, localObserved,
          discrepancies: discrepanciesOf(effective, localObserved),
          missingFields: missingFieldsOf(effective, localObserved),
          registeredAt: existing[0]?.metadata.registeredAt ?? now(),
        },
      });
    }
    ledger.applyArchives(upserts, now());
    // Reports are read back from the ledger: status and deletion eligibility
    // are persisted state, never a constant (BLOCKER 2).
    const archives = upserts.map((upsert) => {
      const row = ledger.findArchives(upsert.namespaceId, upsert.objectKey).find((item) => item.archiveId === upsert.archiveId);
      if (row === undefined) throw new Error(`registered archive ${upsert.archiveId} is missing from the ledger`);
      return archiveReportFromRow(row);
    });
    return { dryRun: false, persisted: true, networkCalls: 0, archives };
  } finally {
    ledger.close();
  }
};
