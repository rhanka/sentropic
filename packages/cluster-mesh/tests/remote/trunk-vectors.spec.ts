// RM-C §7.7 vector freeze (Suites 1-7): the exact-byte wire manifest is a
// pinned artifact. Every entry carries literal canonical JCS bytes; the
// suite hashes them, frames them and decodes them through the real codec,
// so a byte drift in any encoder fails here instead of in DB-01. The
// manifest SHA-256 itself is pinned below, and wet2TextHash stamps the
// §6 text the vectors were built against (draft until the RM-0 (g)
// countersignature lands; see the manifest).
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decodeTrunkFrame, encodeTrunkFrame, trunkRecordJcsBytes } from '../../src/trunk/wire.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';

const MANIFEST_SHA256 = 'd749c9b4243528cae3b054e44ca92e387b10f24c8b5f9a81e309bb5451eb9e6d';

interface VectorEntry {
  readonly suite: string;
  readonly name: string;
  readonly jcs: string;
  readonly sha256: string;
  readonly bytes: number;
}

interface VectorManifest {
  readonly manifestVersion: string;
  readonly wet2TextHash: string;
  readonly suites: string[];
  readonly entries: VectorEntry[];
}

const manifestBytes = readFileSync('tests/remote/vector-manifest.json');
const manifest = JSON.parse(manifestBytes.toString('utf8')) as VectorManifest;

describe('RM-C trunk vector manifest (Suites 1-7, exact bytes)', () => {
  it('pins the manifest SHA-256 and the wet2TextHash stamp', () => {
    expect(createHash('sha256').update(manifestBytes).digest('hex')).toBe(MANIFEST_SHA256);
    expect(manifest.manifestVersion).toBe('trunk-vectors/1-draft');
    expect(manifest.wet2TextHash).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.suites).toEqual(['1', '2', '3', '4', '5', '6', '7']);
  });

  it('frames, hashes and schema-validates every pinned literal through the real codec', () => {
    expect(manifest.entries.length).toBeGreaterThanOrEqual(6);
    for (const entry of manifest.entries) {
      const bytes = Buffer.from(entry.jcs, 'utf8');
      expect(bytes.length, entry.name).toBe(entry.bytes);
      expect(createHash('sha256').update(bytes).digest('hex'), entry.name).toBe(entry.sha256);
      const record = JSON.parse(entry.jcs) as Record<string, unknown>;
      expect(trunkRecordJcsBytes(record).length, entry.name).toBe(entry.bytes);
      const frame = encodeTrunkFrame(record);
      expect(frame.length, entry.name).toBe(4 + entry.bytes);
      expect(decodeTrunkFrame(frame), entry.name).toEqual(record);
      expect(validateTrunkRecord(record), entry.name).toEqual({ ok: true });
    }
  });
});
