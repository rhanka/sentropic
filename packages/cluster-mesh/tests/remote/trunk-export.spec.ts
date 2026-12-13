// RM-C exposes the trunk protocol v1 surface through the dedicated
// ./trunk subpath export of @sentropic/cluster-mesh (§7.7: the record
// schemas, JCS framing, credit arithmetic and handshake verifier live
// in @sentropic/cluster-mesh). The subpath lands with the record-schema
// increment; the joint tarball/vector-hash publication gate with RM-E
// is the separate RM-C publication increment (tests/remote/package.spec.ts).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface Pkg {
  version: string;
  exports?: Record<string, { types?: string; import?: string } | unknown>;
}

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as Pkg;

describe('cluster-mesh ./trunk subpath export', () => {
  it('declares the ./trunk subpath with dist types and import entries', () => {
    expect(manifest.exports?.['./trunk']).toEqual({
      types: './dist/trunk/index.d.ts',
      import: './dist/trunk/index.js',
    });
  });

  it('ships a trunk entry module that re-exports the wire surface', async () => {
    const source = readFileSync(new URL('../../src/trunk/index.ts', import.meta.url), 'utf8');
    expect(source).toContain("from './wire.js'");
    expect(source).toContain("from './labels.js'");
    expect(source).toContain("from './records.js'");
    const entry = (await import('../../src/trunk/index.js')) as Record<string, unknown>;
    expect(typeof entry.validateTrunkRecord).toBe('function');
    expect(typeof entry.encodeTrunkFrame).toBe('function');
    expect(typeof entry.decodeTrunkFrame).toBe('function');
    expect(typeof entry.sanitizeTrunkLabel).toBe('function');
  });
});
