// Ledger record types and adopted archive identity (DESIGN-r4-clean sections 6.1, 8.1).
import { createHash } from 'node:crypto';
import { canonicalStringify } from './json.js';
import type { LegacyAdoptionEntry } from './manifest-types.js';

export interface StoredLocalObservation {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly dev: string;
  readonly ino: string;
  readonly mode: number;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
  readonly observedAt: string;
}

export interface StoredDiscrepancy {
  readonly field: string;
  readonly operatorReported: string | number;
  readonly localObserved: string | number;
}

export interface ArchiveMetadata {
  readonly entry: LegacyAdoptionEntry;
  readonly manifestDigest: string;
  readonly localObserved: StoredLocalObservation | null;
  readonly discrepancies: readonly StoredDiscrepancy[];
  readonly missingFields: readonly string[];
  readonly registeredAt: string;
}

export interface ArchiveRow {
  readonly archiveId: string;
  readonly namespaceId: string;
  readonly objectKey: string;
  readonly versionId: string | null;
  readonly status: string;
  readonly completeness: string;
  readonly kid: string;
  readonly ciphertextSizeBytes: number | null;
  /** `null` means no hold row exists; reports must fail closed on it. */
  readonly deletionEligible: boolean | null;
  readonly metadata: ArchiveMetadata;
}

export interface ArchiveUpsert {
  readonly archiveId: string;
  readonly previousArchiveId?: string;
  readonly namespaceId: string;
  readonly bucket: string;
  readonly prefix: string;
  readonly objectKey: string;
  readonly versionId: string | null;
  readonly status: string;
  readonly completeness: string;
  readonly kid: string;
  readonly ciphertextSizeBytes: number | null;
  readonly metadata: ArchiveMetadata;
}

/**
 * One prepared archive write (N1). Preparation reads the ledger and hashes the
 * retained files, which takes long enough for another registration to commit
 * in between, so the transaction re-reads the rows and re-runs `validate`
 * before any mutation: a write prepared against an older snapshot is refused
 * instead of overwriting the newer receipt.
 */
export interface ArchiveWrite {
  readonly upsert: ArchiveUpsert;
  /** Archive ids observed during preparation; any divergence is a stale snapshot. */
  readonly observedArchiveIds: readonly string[];
  /** Re-validates the rows read inside the transaction, before any mutation. */
  readonly validate: (current: readonly ArchiveRow[]) => void;
}

export const legacyArchiveId = (input: { readonly namespaceId: string; readonly objectKey: string; readonly versionId: string | null }): string => {
  const body = input.versionId === null
    ? { domain: 'adopted-v1-provisional', namespace_id: input.namespaceId, object_key: input.objectKey }
    : { domain: 'adopted-v1', namespace_id: input.namespaceId, object_key: input.objectKey, version_id: input.versionId };
  return createHash('sha256').update(canonicalStringify(body)).digest('hex');
};

