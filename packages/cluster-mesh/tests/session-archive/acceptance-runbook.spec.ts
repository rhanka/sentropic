// Operational acceptance fixture (Lot 1): the four uploads reported in
// poc-k8s/docs/runbooks/session-archive-s3.md, transcribed as operator
// evidence. Sizes and truncated digest excerpts are operator-reported;
// version IDs, ETags and full digests are absent from the runbook, so every
// archive must stay ADOPTION_PENDING with those fields unknown. This is a
// dry run (plan): no ledger is written and no remote call is made.
import { describe, expect, it } from 'vitest';
import { parseLegacyAdoptionManifest } from '../../src/session-archive/manifest.js';
import { planLegacyRegistration } from '../../src/session-archive/register.js';

const PREFIX = 'sessions/antoinefa-ROG-Flow-Z13-GZ302EA-GZ302EA/';
const UPLOADS = [
  { tool: 'vibe', key: 'vibe/2026-12/archive-sessions-before-20261202.tar.zst.enc', size: 529247822, cipher: '8e07733f…aa35f', plain: 'b9edb622…f22f7', root: '~/.vibe' },
  { tool: 'muse', key: 'muse/2026-12/archive-sessions-before-20261202.tar.zst.enc', size: 1156741830, cipher: '190d5384…2d7d', plain: 'c796d263…281f', root: '~/.muse' },
  { tool: 'claude', key: 'claude/2026-12/archive-transcripts-20261110-20261126.tar.zst.enc', size: 672501056, cipher: '6f387c62…7f7a', plain: '1f13a70b…d679', root: '~/.claude' },
  { tool: 'claude', key: 'claude/2026-12/archive-transcripts-before-20261108.tar.zst.enc', size: 998349465, cipher: '0812df22…7048', plain: '24e2cb73…89c9', root: '~/.claude' },
] as const;

describe('runbook acceptance dry run', () => {
  it('plans the four reported uploads with missing evidence kept unknown', async () => {
    const manifest = parseLegacyAdoptionManifest(JSON.stringify({
      schema: 'legacy-adoption-v1',
      namespace: { namespaceId: 'sentropic-session-archive', bucket: 'sentropic-session-archive', prefix: PREFIX },
      entries: UPLOADS.map((upload) => ({
        objectKey: PREFIX + upload.key, tool: upload.tool,
        crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
        remoteReceipt: {
          versionId: null, etag: null, ciphertextSizeBytes: upload.size,
          ciphertextSha256: null, ciphertextSha256Excerpt: upload.cipher,
          retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
        },
        plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: upload.plain },
        local: { path: null },
        placement: { sourceRoot: upload.root, sessionIds: [] },
        completeness: 'UNKNOWN',
        provenance: { receiptRefs: ['runbook:docs/runbooks/session-archive-s3.md'], evidenceLevels: ['OPERATOR_REPORTED'] },
      })),
    }));
    const report = await planLegacyRegistration({ manifest });
    expect(report.dryRun).toBe(true);
    expect(report.persisted).toBe(false);
    expect(report.networkCalls).toBe(0);
    expect(report.archives).toHaveLength(4);
    for (const archive of report.archives) {
      expect(archive.status).toBe('ADOPTION_PENDING');
      expect(archive.deletionEligible).toBe(false);
      expect(archive.localObserved).toBeNull();
      expect(archive.missingFields).toEqual(expect.arrayContaining([
        'remoteReceipt.versionId', 'remoteReceipt.etag',
        'remoteReceipt.ciphertextSha256', 'plaintext.compressedSha256', 'local.path',
      ]));
      expect(archive.missingFields).not.toContain('remoteReceipt.ciphertextSizeBytes');
      expect(archive.evidenceLevels).toEqual(['OPERATOR_REPORTED']);
    }
    expect(new Set(report.archives.map((archive) => archive.archiveId)).size).toBe(4);
  });
});
