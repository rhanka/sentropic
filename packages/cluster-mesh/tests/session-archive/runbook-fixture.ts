// Operational acceptance fixture (Lot 1): the four uploads reported in
// poc-k8s/docs/runbooks/session-archive-s3.md, transcribed as operator
// evidence. Sizes and truncated digest excerpts are operator-reported;
// version IDs, ETags and full digests are absent from the runbook, so every
// archive must stay ADOPTION_PENDING with those fields unknown.
import { parseLegacyAdoptionManifest, type LegacyAdoptionManifest } from '../../src/session-archive/manifest.js';

export const RUNBOOK_PREFIX = 'sessions/antoinefa-ROG-Flow-Z13-GZ302EA-GZ302EA/';

export interface RunbookUpload {
  readonly tool: 'vibe' | 'muse' | 'claude';
  readonly key: string;
  readonly size: number;
  readonly cipherExcerpt: string;
  readonly plainExcerpt: string;
  readonly root: string;
}

export const RUNBOOK_UPLOADS: readonly RunbookUpload[] = [
  { tool: 'vibe', key: 'vibe/2026-12/archive-sessions-before-20261202.tar.zst.enc', size: 529247822, cipherExcerpt: '8e07733f…aa35f', plainExcerpt: 'b9edb622…f22f7', root: '~/.vibe' },
  { tool: 'muse', key: 'muse/2026-12/archive-sessions-before-20261202.tar.zst.enc', size: 1156741830, cipherExcerpt: '190d5384…2d7d', plainExcerpt: 'c796d263…281f', root: '~/.muse' },
  { tool: 'claude', key: 'claude/2026-12/archive-transcripts-20261110-20261126.tar.zst.enc', size: 672501056, cipherExcerpt: '6f387c62…7f7a', plainExcerpt: '1f13a70b…d679', root: '~/.claude' },
  { tool: 'claude', key: 'claude/2026-12/archive-transcripts-before-20261108.tar.zst.enc', size: 998349465, cipherExcerpt: '0812df22…7048', plainExcerpt: '24e2cb73…89c9', root: '~/.claude' },
];

/**
 * Operational acceptance status (Lot 1). The automated suite registers these
 * four uploads into a disposable test ledger from transcribed text; the
 * operational ledger has never been written and no retained archive has been
 * hashed here, so operational acceptance stays explicitly unmet.
 */
export const RUNBOOK_ACCEPTANCE = {
  operationalLedger: false,
  retainedArchivesHashed: false,
  status: 'UNMET',
} as const;

/** The operator manifest exactly as the runbook evidence allows it. */
export const runbookManifestText = (): string => JSON.stringify({
  schema: 'legacy-adoption-v1',
  namespace: { namespaceId: 'sentropic-session-archive', bucket: 'sentropic-session-archive', prefix: RUNBOOK_PREFIX },
  entries: RUNBOOK_UPLOADS.map((upload) => ({
    objectKey: RUNBOOK_PREFIX + upload.key,
    tool: upload.tool,
    crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
    remoteReceipt: {
      versionId: null, etag: null, ciphertextSizeBytes: upload.size,
      ciphertextSha256: null, ciphertextSha256Excerpt: upload.cipherExcerpt,
      retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
    },
    plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: upload.plainExcerpt },
    local: { path: null },
    placement: { sourceRoot: upload.root, sessionIds: [] },
    completeness: 'UNKNOWN',
    provenance: { receiptRefs: ['runbook:docs/runbooks/session-archive-s3.md'], evidenceLevels: ['OPERATOR_REPORTED'] },
  })),
});

export const runbookManifest = (): LegacyAdoptionManifest => parseLegacyAdoptionManifest(runbookManifestText());
