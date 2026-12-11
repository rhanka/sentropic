// Lot 1 RED 1.3 + 1.5 (manifest half): missing version IDs and truncated
// hashes stay unknown; malformed or contradictory manifests are refused.
import { describe, expect, it } from 'vitest';
import { parseLegacyAdoptionManifest } from '../../src/session-archive/manifest.js';

const FULL_A = 'a'.repeat(64);
const FULL_B = 'b'.repeat(64);
const receipt = (overrides: Record<string, unknown> = {}) => ({
  versionId: null, etag: null, ciphertextSizeBytes: 529247822,
  ciphertextSha256: null, ciphertextSha256Excerpt: '8e07733f…aa35f',
  retentionMode: 'GOVERNANCE', retentionUntil: '2027-12-10',
  ...overrides,
});
const entry = (overrides: Record<string, unknown> = {}) => ({
  objectKey: 'sessions/host/vibe/2026-12/archive-a.tar.zst.enc',
  tool: 'vibe',
  crypto: { format: 'SAE1', kid: 'k1-2026-12-10' },
  remoteReceipt: receipt(),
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
    const [stored] = parsed.entries.map((item) => item.remoteReceipt);
    expect(stored?.versionId).toBeNull();
    expect(stored?.ciphertextSha256).toBeNull();
    expect(stored?.ciphertextSha256Excerpt).toBe('8e07733f…aa35f');
    expect(parsed.entries[0]?.plaintext.compressedSha256).toBeNull();
    expect(parsed.entries[0]?.completeness).toBe('UNKNOWN');
  });

  it('normalizes a truncated value placed in a full-digest field to unknown', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: receipt({ ciphertextSizeBytes: 10, ciphertextSha256: '8e07733f…aa35f', ciphertextSha256Excerpt: null, retentionMode: null, retentionUntil: null }),
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBeNull();
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256Excerpt).toBe('8e07733f…aa35f');
  });

  it('accepts full digests and keeps an excerpt only when it matches', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: receipt({ versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 10, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: 'aaaa…aaaa' }),
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBe(FULL_A);
  });

  it('promotes a full digest carried by the excerpt field when nothing contradicts it', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: receipt({ ciphertextSizeBytes: 10, ciphertextSha256: null, ciphertextSha256Excerpt: FULL_A }),
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBe(FULL_A);
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256Excerpt).toBeNull();
  });

  it('accepts two identical full digests in both digest fields', () => {
    const parsed = parseLegacyAdoptionManifest(manifestText([entry({
      remoteReceipt: receipt({ ciphertextSizeBytes: 10, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: FULL_A }),
    })]));
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256).toBe(FULL_A);
    expect(parsed.entries[0]?.remoteReceipt.ciphertextSha256Excerpt).toBeNull();
  });
});

describe('legacy-adoption-v1 manifest (RED 1.5)', () => {
  const bad: Array<[string, string]> = [
    ['unknown top-level field', manifestText([entry()], { surprise: true })],
    ['unknown entry field', manifestText([entry({ surprise: 1 })])],
    ['negative size', manifestText([entry({ remoteReceipt: receipt({ ciphertextSizeBytes: -1, ciphertextSha256Excerpt: null }) })])],
    ['fractional size', manifestText([entry({ plaintext: { compressedSizeBytes: 1.5, compressedSha256: null, compressedSha256Excerpt: null } })])],
    ['wrong schema', manifestText([entry()], { schema: 'legacy-adoption-v2' })],
    ['empty entries', manifestText([])],
    ['duplicate object keys', manifestText([entry(), entry()])],
    ['proven without evidence', manifestText([entry({ completeness: 'PROVEN' })])],
    ['proven with complete evidence (phase A cannot prove)', manifestText([entry({
      completeness: 'PROVEN',
      remoteReceipt: receipt({ versionId: 'v-1', etag: '"abc"', ciphertextSizeBytes: 10, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: null }),
      plaintext: { compressedSizeBytes: 10, compressedSha256: FULL_A, compressedSha256Excerpt: null },
    })])],
    ['remote-verified claim in phase A', manifestText([entry({ provenance: { receiptRefs: ['x'], evidenceLevels: ['REMOTE_VERIFIED'] } })])],
    ['local-observed claim without a local path', manifestText([entry({ provenance: { receiptRefs: ['x'], evidenceLevels: ['LOCAL_OBSERVED'] } })])],
    ['excerpt contradicting full digest', manifestText([entry({ remoteReceipt: receipt({ versionId: 'v', ciphertextSizeBytes: 1, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: 'bbbb…bbbb' }) })])],
    ['two contradicting full digests', manifestText([entry({ remoteReceipt: receipt({ versionId: 'v', ciphertextSizeBytes: 1, ciphertextSha256: FULL_A, ciphertextSha256Excerpt: FULL_B }) })])],
    ['two different excerpts across the digest fields', manifestText([entry({ remoteReceipt: receipt({ ciphertextSha256: '8e07733f…aa35f', ciphertextSha256Excerpt: '190d5384…2d7d' }) })])],
    ['object key outside prefix', manifestText([entry({ objectKey: 'other/x.enc' })])],
    ['non-SAE1 format', manifestText([entry({ crypto: { format: 'SAE9', kid: 'k1' } })])],
    ['one retained file claimed twice', manifestText([
      entry(),
      entry({ objectKey: 'sessions/host/vibe/2026-12/archive-b.tar.zst.enc', local: { path: '/var/archives/one.tar.zst' } }),
      entry({ objectKey: 'sessions/host/vibe/2026-12/archive-c.tar.zst.enc', local: { path: '/var/archives/one.tar.zst' } }),
    ])],
    ['one session id claimed twice', manifestText([
      entry({ placement: { sourceRoot: '~/.vibe', sessionIds: ['s-1'] } }),
      entry({ objectKey: 'sessions/host/vibe/2026-12/archive-b.tar.zst.enc', placement: { sourceRoot: '~/.vibe', sessionIds: ['s-1'] } }),
    ])],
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

describe('closed-schema integrity (N5)', () => {
  it('refuses a prototype-sensitive key instead of accepting inherited fields', () => {
    // Pre-fix `__proto__` replaced the parsed object's prototype, so the
    // required-field check was satisfied by an inherited `etag` and the closed
    // schema accepted a key it never declared.
    const injected = manifestText([entry()])
      .replace('"remoteReceipt":{', '"remoteReceipt":{"__proto__":{"etag":"\\"abc\\""},');
    expect(injected).toContain('__proto__');
    expect(() => parseLegacyAdoptionManifest(injected)).toThrow(/unknown field|missing field/iu);
  });

  it('refuses a prototype-sensitive key at the top level', () => {
    const injected = manifestText([entry()])
      .replace('{"schema":', '{"__proto__":{"schema":"legacy-adoption-v1"},"schema":');
    expect(injected).toContain('__proto__');
    expect(() => parseLegacyAdoptionManifest(injected)).toThrow(/unknown field/iu);
  });
});
