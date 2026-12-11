// Registration reports: missing evidence, local/operator discrepancies, and
// the persisted status/deletion-eligibility the ledger actually holds.
import type { ArchiveRow, StoredDiscrepancy, StoredLocalObservation } from './ledger.js';
import type { EvidenceLevel, LegacyAdoptionEntry } from './manifest.js';

export interface ArchiveReport {
  readonly archiveId: string;
  readonly objectKey: string;
  readonly status: string;
  readonly completeness: string;
  readonly deletionEligible: boolean;
  readonly missingFields: readonly string[];
  readonly discrepancies: readonly StoredDiscrepancy[];
  readonly localObserved: StoredLocalObservation | null;
  readonly evidenceLevels: readonly EvidenceLevel[];
}

export interface RegisterReport {
  readonly dryRun: boolean;
  readonly persisted: boolean;
  readonly networkCalls: 0;
  readonly archives: readonly ArchiveReport[];
}

/** Evidence a local observation adds to the operator report. */
export const evidenceLevelsOf = (localObserved: StoredLocalObservation | null): EvidenceLevel[] =>
  localObserved === null ? ['OPERATOR_REPORTED'] : ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'];

/**
 * Completeness follows observed evidence: only a remote verification can make
 * an archive PROVEN, and phase A has none (DESIGN-r4-clean section 4.3).
 */
export const deriveCompleteness = (levels: readonly EvidenceLevel[]): 'UNKNOWN' | 'PROVEN' =>
  levels.includes('REMOTE_VERIFIED') ? 'PROVEN' : 'UNKNOWN';

export const missingFieldsOf = (entry: LegacyAdoptionEntry, localObserved: StoredLocalObservation | null): string[] => {
  const missing: string[] = [];
  const receipt = entry.remoteReceipt;
  if (receipt.versionId === null) missing.push('remoteReceipt.versionId');
  if (receipt.etag === null) missing.push('remoteReceipt.etag');
  if (receipt.ciphertextSizeBytes === null) missing.push('remoteReceipt.ciphertextSizeBytes');
  if (receipt.ciphertextSha256 === null) missing.push('remoteReceipt.ciphertextSha256');
  if (receipt.retentionMode === null) missing.push('remoteReceipt.retentionMode');
  if (receipt.retentionUntil === null) missing.push('remoteReceipt.retentionUntil');
  if (entry.plaintext.compressedSizeBytes === null) missing.push('plaintext.compressedSizeBytes');
  if (entry.plaintext.compressedSha256 === null) missing.push('plaintext.compressedSha256');
  if (localObserved === null) missing.push('local.path');
  return missing;
};

export const discrepanciesOf = (entry: LegacyAdoptionEntry, localObserved: StoredLocalObservation | null): StoredDiscrepancy[] => {
  if (localObserved === null) return [];
  const discrepancies: StoredDiscrepancy[] = [];
  if (entry.plaintext.compressedSha256 !== null && entry.plaintext.compressedSha256 !== localObserved.sha256) {
    discrepancies.push({ field: 'compressedSha256', operatorReported: entry.plaintext.compressedSha256, localObserved: localObserved.sha256 });
  }
  if (entry.plaintext.compressedSizeBytes !== null && entry.plaintext.compressedSizeBytes !== localObserved.sizeBytes) {
    discrepancies.push({ field: 'compressedSizeBytes', operatorReported: entry.plaintext.compressedSizeBytes, localObserved: localObserved.sizeBytes });
  }
  return discrepancies;
};

export const reportFor = (input: {
  readonly archiveId: string;
  readonly entry: LegacyAdoptionEntry;
  readonly localObserved: StoredLocalObservation | null;
  readonly discrepancies: readonly StoredDiscrepancy[];
  readonly status: string;
  readonly completeness: string;
  readonly deletionEligible: boolean;
}): ArchiveReport => {
  const evidenceLevels = evidenceLevelsOf(input.localObserved);
  return {
    archiveId: input.archiveId,
    objectKey: input.entry.objectKey,
    status: input.status,
    completeness: input.completeness,
    deletionEligible: input.deletionEligible,
    missingFields: missingFieldsOf(input.entry, input.localObserved),
    discrepancies: input.discrepancies,
    localObserved: input.localObserved,
    evidenceLevels,
  };
};

/** A report of persisted state: status and eligibility come from the ledger,
 * and an archive with no hold row is never reported as deletion-eligible. */
export const archiveReportFromRow = (row: ArchiveRow): ArchiveReport => reportFor({
  archiveId: row.archiveId,
  entry: row.metadata.entry,
  localObserved: row.metadata.localObserved,
  discrepancies: row.metadata.discrepancies,
  status: row.status,
  completeness: row.completeness,
  deletionEligible: row.deletionEligible === true,
});
