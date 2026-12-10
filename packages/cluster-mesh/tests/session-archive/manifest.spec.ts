// Lot 1 RED 1.3 + 1.5 (manifest half): missing version IDs and truncated
// hashes stay unknown; malformed manifests are refused.
import { describe, expect, it } from 'vitest';
import { parseLegacyAdoptionManifest } from '../../src/session-archive/manifest.js';

const FULL_A = 'a'.repeat(64);
const entry = (overrides: Record<string, unknown> = {}) => ({
  objectKey: 'sessions/host/vibe/2026-12/archive-a.tar.zst.enc',
  tool: 'vibe',
  crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
  remoteReceipt: {
    versionId: null, etag: null, ciphertextSizeBytes: 529247822,
    ciphertextSha256: null, ciphertextSha256Excerpt: '8e07733f…aa35f',
    retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
  },
  plaintext: { compressedSizeBytes: null, compressedSha256: null, compressedSha256Excerpt: 'b9edb622…f22f7' },
  local: { path: null },
  placement: { sourceRoot: '~/.vibe', sessionIds: [] },
  completeness: 'UNKNOWN',
  provenance: { receiptRefs: ['runbook:session-archive-s3.md'], evidenceLevels: ['OPERATOR_REPORTED'] },
  ...overrides,
});
const manifestText = (entries: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({
  schema: 'legacy-adoption-v1',
  namespace: { namespaceId: 'ns-test-1', bucket: 'sentropic-session-archive', prefix: 'sessions/host/' },
  entries, ...extra,
});

describe('legacy-adoption-v1 manifest (RED 1.3)', () => {
  it('keeps missing version IDs and truncated hashes unknown', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry()]));
    const [receipt] = parsed.entries.map((item) => item.remoteReceipt);
    expect(receipt?.versionId).toBeNull();
    expect(receipt?.ciphertextSha256).toBeNull();
    expect(receipt?.ciphertextSha256Excerpt).toBe('8e07733f…aa35f');
    expect(parsed.entries[0]?.plaintext.compressedSha256).toBeNull();
    expect(parsed.entries[0]?.completeness).toBe('UNKNOWN');
  });

  it('normalizes a truncated value placed in a full-digest field to unknown', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: { versionId: null, etag: null, ciphertextSizeBytes: 10, ciphertextSha256: '8e07733f…aa35f', ciphertextSha256Excerpt: null, retentionMode: null, retentionUntil: null },
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBeNull();
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256Excerpt).toBe('8e07733f…aa35f');
  });

  it('accepts full digests and keeps an excerpt only when it matches', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: { versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 10, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: 'aaaa…aaaa', retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10' },
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBe(FULL_A);
  });
});

describe('legacy-adoption-v1 manifest (RED 1.5)', () => {
  const bad: Array<[string, string]> = [
    ['unknown top-level field', manifestText([entry()], { surprise: true })],
    ['unknown entry field', manifestText([entry({ surprise: 1 })])],
    ['negative size', manifestText([entry({ remoteReceipt: { versionId: null, etag: null, ciphertextSizeBytes: -1, ciphertextSha256: null, ciphertextSha256Excerpt: null, retentionMode: null, retentionUntil: null } })])],
    ['fractional size', manifestText([entry({ plaintext: { compressedSizeBytes: 1.5, compressedSha256: null, compressedSha256Excerpt: null } })])],
    ['wrong schema', manifestText([entry()], { schema: 'legacy-adoption-v2' })],
    ['empty entries', manifestText([])],
    ['duplicate object keys', manifestText([entry(), entry()])],
    ['proven without evidence', manifestText([entry({ completeness: 'PROVEN' })])],
    ['remote-verified claim in phase A', manifestText([entry({ provenance: { receiptRefs: ['x'], evidenceLevels: ['REMOTE_VERIFIED'] } })])],
    ['excerpt contradicting full digest', manifestText([entry({ remoteReceipt: { versionId: 'v', etag: null, ciphertextSizeBytes: 1, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: 'bbbb…bbbb', retentionMode: null, retentionUntil: null } })])],
    ['object key outside prefix', manifestText([entry({ objectKey: 'other/x.enc' })])],
    ['non-SAE1 format', manifestText([entry({ crypto: { format: 'SAE9', kid: 'k1' } })])],
    ['invalid json', '{not json'],
  ];
  for (const [name, text] of bad) {
    it(`refuses ${name}`, () => {
      expect(() => parseLegacyAdoptionManifest(text)).toThrow(/manifest/i);
    });
  }

  it('refuses duplicate JSON keys', () => {
    const text = '{"schema":"legacy-adoption-v1","schema":"legacy-adoption-v1"}';
    expect(() => parseLegacyAdoptionManifest(text)).toThrow(/duplicate.*key|manifest/i);
  });
});
