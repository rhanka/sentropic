// Phase A offline registration (DESIGN-r4-clean section 4.3): validate the
// operator manifest, hash retained local archives with bounded streaming,
// compare every operator value that is already registered, persist
// ADOPTION_PENDING plus the deletion-ineligibility hold. This module performs
// zero remote operations: it imports no network or storage client and never
// calls the remote-client boundary.
import { createHash } from 'node:crypto';
import { SessionArchiveConflictError, SessionArchiveManifestError } from './errors.js';
import { assertConfinedLocalPath, hashLocalFile } from './local-hash.js';
import { legacyArchiveId, openSessionArchiveLedger, type ArchiveUpsert, type ArchiveRow, type SessionArchiveLedger, type StoredLocalObservation } from './ledger.js';
import { canonicalLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from './manifest.js';
import { archiveReportFromRow, deriveCompleteness, discrepanciesOf, evidenceLevelsOf, missingFieldsOf, reportFor, type ArchiveReport, type RegisterReport } from './register-report.js';


export interface SessionArchiveRegistrationInput {
  readonly manifest: LegacyAdoptionManifest;
  /** Operator-configured root holding the retained archives (MAJOR 12). */
  readonly retainedRoot?: string;
  readonly now?: () => string;
}

const manifestDigestOf = (manifest: LegacyAdoptionManifest): string =>
  createHash('sha256').update(canonicalLegacyAdoptionManifest(manifest)).digest('hex');

/**
 * Local evidence is re-observed on every pass: a stored observation is never
 * reused, so a changed or removed archive cannot keep stale evidence (MAJOR 11).
 */
const observeLocal = async (path: string | null, input: SessionArchiveRegistrationInput, stateDir: string, now: string): Promise<StoredLocalObservation | null> => {
  if (path === null) return null;
  if (input.retainedRoot === undefined) {
    throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
  }
  return hashLocalFile(path, now, { root: input.retainedRoot, forbid: [stateDir] });
};

/**
 * Refuse an unusable local path before the ledger exists: a manifest naming a
 * file outside the retained root, a dotfile or a symlink must not create state.
 */
const assertLocalEvidence = async (manifest: LegacyAdoptionManifest, input: SessionArchiveRegistrationInput, stateDir: string): Promise<void> => {
  for (const entry of manifest.entries) {
    const path = entry.local.path;
    if (path === null) continue;
    if (input.retainedRoot === undefined) {
      throw new SessionArchiveManifestError(`entries[].local.path requires a retained archive root to confine the read: ${path}`);
    }
    await assertConfinedLocalPath(path, { root: input.retainedRoot, forbid: [stateDir] });
  }
};

const conflictIfBoth = (objectKey: string, field: string, incoming: string | number | null, stored: string | number | null): void => {
  if (incoming !== null && stored !== null && incoming !== stored) {
    throw new SessionArchiveConflictError(`${objectKey} field ${field} differs from the registered receipt`);
  }
};

/** Phase A registration. The remoteProbe option exists only so tests can
 * prove this lot never touches a remote client; it is never invoked. */
export const registerLegacyArchives = async (input: {
  readonly manifest: LegacyAdoptionManifest;
  readonly stateDir: string;
  readonly remoteProbe?: object;
  readonly now?: () => string;
}): Promise<RegisterReport> => {
  void input.remoteProbe;
  const now = input.now ?? (() => new Date().toISOString());
  const { manifest } = input;
  const prepared = await prepareEntries(manifest, now);
  const digest = manifestDigestOf(manifest);
  const ledger = openSessionArchiveLedger(input.stateDir);
  try {
    const upserts: ArchiveUpsert[] = [];
    const reports: ArchiveReport[] = [];
    for (const { entry, localObserved: fresh } of prepared) {
      const existing = ledger.findArchives(manifest.namespace.namespaceId, entry.objectKey);
      for (const row of existing) {
        const stored = row.metadata.entry;
        conflictIfBoth(entry.objectKey, 'versionId', entry.remoteReceipt.versionId, stored.remoteReceipt.versionId);
        conflictIfBoth(entry.objectKey, 'ciphertextSha256', entry.remoteReceipt.ciphertextSha256, stored.remoteReceipt.ciphertextSha256);
        conflictIfBoth(entry.objectKey, 'ciphertextSizeBytes', entry.remoteReceipt.ciphertextSizeBytes, stored.remoteReceipt.ciphertextSizeBytes);
        conflictIfBoth(entry.objectKey, 'compressedSha256', entry.plaintext.compressedSha256, stored.plaintext.compressedSha256);
        conflictIfBoth(entry.objectKey, 'compressedSizeBytes', entry.plaintext.compressedSizeBytes, stored.plaintext.compressedSizeBytes);
      }
      const prior = existing[0]?.metadata.entry;
      const effective: LegacyAdoptionEntry = {
        ...entry,
        remoteReceipt: {
          ...entry.remoteReceipt,
          versionId: entry.remoteReceipt.versionId ?? prior?.remoteReceipt.versionId ?? null,
          etag: entry.remoteReceipt.etag ?? prior?.remoteReceipt.etag ?? null,
          ciphertextSizeBytes: entry.remoteReceipt.ciphertextSizeBytes ?? prior?.remoteReceipt.ciphertextSizeBytes ?? null,
          ciphertextSha256: entry.remoteReceipt.ciphertextSha256 ?? prior?.remoteReceipt.ciphertextSha256 ?? null,
          retentionMode: entry.remoteReceipt.retentionMode ?? prior?.remoteReceipt.retentionMode ?? null,
          retentionUntil: entry.remoteReceipt.retentionUntil ?? prior?.remoteReceipt.retentionUntil ?? null,
        },
        plaintext: {
          ...entry.plaintext,
          compressedSizeBytes: entry.plaintext.compressedSizeBytes ?? prior?.plaintext.compressedSizeBytes ?? null,
          compressedSha256: entry.plaintext.compressedSha256 ?? prior?.plaintext.compressedSha256 ?? null,
        },
        local: { path: entry.local.path ?? prior?.local.path ?? null },
        completeness: prior && entry.completeness === 'UNKNOWN' ? prior.completeness : entry.completeness,
      };
      const localObserved = fresh ?? existing[0]?.metadata.localObserved ?? null;
      const discrepancies = discrepanciesOf(effective, localObserved);
      const archiveId = legacyArchiveId({ namespaceId: manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId });
      const previousArchiveId = existing.find((row) => row.archiveId !== archiveId)?.archiveId;
      upserts.push({
        archiveId, previousArchiveId, namespaceId: manifest.namespace.namespaceId,
        bucket: manifest.namespace.bucket, prefix: manifest.namespace.prefix,
        objectKey: entry.objectKey, versionId: effective.remoteReceipt.versionId, status: 'ADOPTION_PENDING',
        completeness: effective.completeness, kid: effective.crypto.kid,
        ciphertextSizeBytes: effective.remoteReceipt.ciphertextSizeBytes,
        metadata: {
          entry: effective, manifestDigest: digest, localObserved, discrepancies,
          missingFields: missingFieldsOf(effective, localObserved),
          registeredAt: existing[0]?.metadata.registeredAt ?? now(),
        },
      });
      reports.push(reportFor(archiveId, effective, localObserved, discrepancies));
    }
    ledger.applyArchives(upserts, now());
    return { dryRun: false, persisted: true, networkCalls: 0, archives: reports };
  } finally {
    ledger.close();
  }
};
