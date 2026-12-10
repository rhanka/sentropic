// Phase A offline registration (DESIGN-r4-clean section 4.3): validate the
// operator manifest, hash retained local archives with bounded streaming,
// compare complete operator values, persist ADOPTION_PENDING plus the
// deletion-ineligibility hold. This module performs zero remote operations:
// it imports no network or storage client and never calls the probe below.
import { createHash } from 'node:crypto';
import { SessionArchiveConflictError } from './errors.js';
import { hashLocalFile } from './local-hash.js';
import { legacyArchiveId, openSessionArchiveLedger, type ArchiveUpsert, type StoredLocalObservation } from './ledger.js';
import { canonicalLegacyAdoptionManifest, type LegacyAdoptionEntry, type LegacyAdoptionManifest } from './manifest.js';
import { discrepanciesOf, missingFieldsOf, reportFor, type ArchiveReport, type RegisterReport } from './register-report.js';

export { hashLocalFile } from './local-hash.js';
export { archiveReportFromRow, type ArchiveReport, type RegisterReport } from './register-report.js';

interface PreparedEntry {
  readonly entry: LegacyAdoptionEntry;
  readonly localObserved: StoredLocalObservation | null;
}

const manifestDigestOf = (manifest: LegacyAdoptionManifest): string =>
  createHash('sha256').update(canonicalLegacyAdoptionManifest(manifest)).digest('hex');

const prepareEntries = async (manifest: LegacyAdoptionManifest, now: () => string): Promise<PreparedEntry[]> => {
  const prepared: PreparedEntry[] = [];
  for (const entry of manifest.entries) {
    const localObserved = entry.local.path === null ? null : await hashLocalFile(entry.local.path, now());
    prepared.push({ entry, localObserved });
  }
  return prepared;
};

/** Read-only assessment: validates and hashes, writes nothing. */
export const planLegacyRegistration = async (input: { readonly manifest: LegacyAdoptionManifest; readonly now?: () => string }): Promise<RegisterReport> => {
  const now = input.now ?? (() => new Date().toISOString());
  const prepared = await prepareEntries(input.manifest, now);
  return {
    dryRun: true, persisted: false, networkCalls: 0,
    archives: prepared.map(({ entry, localObserved }) => reportFor(
      legacyArchiveId({ namespaceId: input.manifest.namespace.namespaceId, objectKey: entry.objectKey, versionId: entry.remoteReceipt.versionId }),
      entry, localObserved, discrepanciesOf(entry, localObserved))),
  };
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
