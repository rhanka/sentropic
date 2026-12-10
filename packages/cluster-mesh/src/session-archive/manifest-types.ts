// legacy-adoption-v1 types (DESIGN-r4-clean section 4.2). Evidence levels
// stay distinct; truncated digests live in excerpt fields, never as full.
export type EvidenceLevel = 'OPERATOR_REPORTED' | 'LOCAL_OBSERVED' | 'REMOTE_VERIFIED';

export interface LegacyRemoteReceipt {
  readonly versionId: string | null;
  readonly etag: string | null;
  readonly ciphertextSizeBytes: number | null;
  readonly ciphertextSha256: string | null;
  readonly ciphertextSha256Excerpt: string | null;
  readonly retentionMode: 'GOVERNANCE' | 'COMPLIANCE' | null;
  readonly retentionUntil: string | null;
}

export interface LegacyPlaintextEvidence {
  readonly compressedSizeBytes: number | null;
  readonly compressedSha256: string | null;
  readonly compressedSha256Excerpt: string | null;
}

export interface LegacyAdoptionEntry {
  readonly objectKey: string;
  readonly tool: 'claude' | 'vibe' | 'muse';
  readonly crypto: { readonly format: 'SAE1'; readonly kid: string };
  readonly remoteReceipt: LegacyRemoteReceipt;
  readonly plaintext: LegacyPlaintextEvidence;
  readonly local: { readonly path: string | null };
  readonly placement: { readonly sourceRoot: string | null; readonly sessionIds: readonly string[] };
  readonly completeness: 'UNKNOWN' | 'PROVEN';
  readonly provenance: { readonly receiptRefs: readonly string[]; readonly evidenceLevels: readonly EvidenceLevel[] };
}

export interface LegacyAdoptionManifest {
  readonly schema: 'legacy-adoption-v1';
  readonly namespace: { readonly namespaceId: string; readonly bucket: string; readonly prefix: string };
  readonly entries: readonly LegacyAdoptionEntry[];
}
