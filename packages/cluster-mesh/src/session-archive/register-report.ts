// Registration reports: missing evidence and local/operator discrepancies.
import type { ArchiveRow, StoredDiscrepancy, StoredLocalObservation } from './ledger.js';
import type { EvidenceLevel, LegacyAdoptionEntry } from './manifest.js';

export interface ArchiveReport {
  readonly archiveId: string;
  readonly objectKey: string;
  readonly status: string;
  readonly completeness: string;
  readonly deletionEligible: false;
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

export const reportFor = (archiveId: string, entry: LegacyAdoptionEntry, localObserved: StoredLocalObservation | null, discrepancies: readonly StoredDiscrepancy[]): ArchiveReport => ({
  archiveId, objectKey: entry.objectKey, status: 'ADOPTION_PENDING', completeness: entry.completeness,
  deletionEligible: false, missingFields: missingFieldsOf(entry, localObserved), discrepancies, localObserved,
  evidenceLevels: localObserved === null ? ['OPERATOR_REPORTED'] : ['OPERATOR_REPORTED', 'LOCAL_OBSERVED'],
});

export const archiveReportFromRow = (row: ArchiveRow): ArchiveReport =>
  reportFor(row.archiveId, row.metadata.entry, row.metadata.localObserved, row.metadata.discrepancies);
