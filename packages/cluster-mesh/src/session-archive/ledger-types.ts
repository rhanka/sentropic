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

export const legacyArchiveId = (input: { readonly namespaceId: string; readonly objectKey: string; readonly versionId: string | null }): string => {
  const body = input.versionId === null
    ? { domain: 'adopted-v1-provisional', namespace_id: input.namespaceId, object_key: input.objectKey }
    : { domain: 'adopted-v1', namespace_id: input.namespaceId, object_key: input.objectKey, version_id: input.versionId };
  return createHash('sha256').update(canonicalStringify(body)).digest('hex');
};

