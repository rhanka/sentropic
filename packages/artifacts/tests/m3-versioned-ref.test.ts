/**
 * M3 — verified blob references (design r2 §4.1).
 *
 * A published blob reference identifies its storage key, the immutable S3
 * VersionId, the verified full-content SHA-256 and the byte length. Parsing
 * is fail-closed: a reference without a usable version identity, a digest
 * that does not name its key, or a length that cannot be a real object is
 * refused, never repaired by assuming the currently visible object.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  digestOfStream, isBlobVersionStore, isImmutableVersionId, parsePinCutoverMarker, parseVerifiedBlobRef,
  parseVersionedReferenceDocument, pinnedRefFor, referenceFromDocument,
  type BlobVersionStore, type VerifiedBlobRef,
} from '../src/content/versioned-ref.js';

const HEX = 'a'.repeat(64);
const KEY = `artifacts/scope-1/blobs/sha256/${HEX}`;
const REF: VerifiedBlobRef = { key: KEY, versionId: '3HL4kqtJlcpXroDTDmJ+rmSpXd3dIbrHY+MTRCxf3vjVBH40Nr8X8gdRQBpUMLUo',
  sha256: `sha256:${HEX}`, byteLength: 42 };

describe('parseVerifiedBlobRef', () => {
  it('accepts a fully pinned reference', () => {
    expect(parseVerifiedBlobRef({ ...REF })).toEqual(REF);
  });

  it('refuses a reference without a usable version identity', () => {
    for (const versionId of [undefined, null, '', '   ', 42, 'bad version with spaces']) {
      expect(parseVerifiedBlobRef({ ...REF, versionId })).toBeUndefined();
    }
  });

  it('refuses a digest that does not name its key', () => {
    expect(parseVerifiedBlobRef({ ...REF, sha256: `sha256:${'b'.repeat(64)}` })).toBeUndefined();
    expect(parseVerifiedBlobRef({ ...REF, sha256: HEX })).toBeUndefined();
    expect(parseVerifiedBlobRef({ ...REF, key: `artifacts/scope-1/blobs/sha256/${'b'.repeat(64)}` })).toBeUndefined();
  });

  it('refuses a length that cannot be a real object', () => {
    for (const byteLength of [-1, 1.5, Number.NaN, '42', undefined]) {
      expect(parseVerifiedBlobRef({ ...REF, byteLength })).toBeUndefined();
    }
  });

  it('refuses non-objects and foreign key layouts', () => {
    for (const value of [undefined, null, 'ref', 7, [], {}, { ...REF, key: 'artifacts/scope-1/blobs/sha256/not-hex' }]) {
      expect(parseVerifiedBlobRef(value)).toBeUndefined();
    }
  });
});

describe('null version identity', () => {
  it('never treats the S3 literal null version as immutable', () => {
    expect(isImmutableVersionId('null')).toBe(false);
    expect(isImmutableVersionId('NULL')).toBe(false);
    expect(isImmutableVersionId('v1')).toBe(true);
    expect(parseVerifiedBlobRef({ ...REF, versionId: 'null' })).toBeUndefined();
    expect(pinnedRefFor(KEY, { digest: `sha256:${HEX}`, size: 42, versionId: 'null' })).toBeUndefined();
  });
});

describe('parseVersionedReferenceDocument', () => {
  const document = { releaseId: 'release-1', refs: { 'index.html': {
    versionId: REF.versionId, sha256: REF.sha256, byteLength: REF.byteLength } } };

  it('accepts a complete create-only sidecar', () => {
    expect(parseVersionedReferenceDocument(document)).toEqual(document);
  });

  it('refuses a sidecar that is not fully verified', () => {
    for (const refs of [
      { 'index.html': { versionId: 'null', sha256: REF.sha256, byteLength: 42 } },
      { 'index.html': { versionId: REF.versionId, sha256: HEX, byteLength: 42 } },
      { 'index.html': { versionId: REF.versionId, sha256: REF.sha256, byteLength: -1 } },
      { 'index.html': { versionId: REF.versionId, sha256: REF.sha256 } },
    ]) {
      expect(parseVersionedReferenceDocument({ releaseId: 'release-1', refs })).toBeUndefined();
    }
    expect(parseVersionedReferenceDocument({ releaseId: '', refs: {} })).toBeUndefined();
    expect(parseVersionedReferenceDocument({ releaseId: 'release-1', refs: [] })).toBeUndefined();
    expect(parseVersionedReferenceDocument(undefined)).toBeUndefined();
  });

  it('resolves a reference for its own manifest path only', () => {
    const parsed = parseVersionedReferenceDocument(document)!;
    expect(referenceFromDocument(parsed, 'index.html', KEY)).toEqual(REF);
    expect(referenceFromDocument(parsed, 'app.js', KEY)).toBeUndefined();
  });

  it('keeps a prototype-named path as data, never as the sidecar prototype', () => {
    // A manifest may name any path; `__proto__` must resolve to its own entry
    // and inherited names must never resolve at all.
    const entry = { versionId: REF.versionId, sha256: REF.sha256, byteLength: REF.byteLength };
    const refs = JSON.parse(`{"__proto__":${JSON.stringify(entry)}}`);
    const parsed = parseVersionedReferenceDocument({ releaseId: 'release-1', refs })!;
    expect(Object.getPrototypeOf(parsed.refs)).toBeNull();
    expect(Object.hasOwn(parsed.refs, '__proto__')).toBe(true);
    expect(referenceFromDocument(parsed, '__proto__', KEY)).toEqual(REF);
    expect(referenceFromDocument(parsed, 'constructor', KEY)).toBeUndefined();
    expect(referenceFromDocument(parsed, 'toString', KEY)).toBeUndefined();
  });
});

describe('pinnedRefFor', () => {
  it('builds the reference from a manifest entry that pins a version', () => {
    expect(pinnedRefFor(KEY, { digest: `sha256:${HEX}`, size: 42, versionId: REF.versionId })).toEqual(REF);
  });

  it('stays undefined when the entry carries no version identity', () => {
    expect(pinnedRefFor(KEY, { digest: `sha256:${HEX}`, size: 42 })).toBeUndefined();
    expect(pinnedRefFor(KEY, { digest: `sha256:${HEX}`, size: 42, versionId: '' })).toBeUndefined();
  });

  it('stays undefined when the entry disagrees with its key or carries no size', () => {
    expect(pinnedRefFor(KEY, { digest: `sha256:${'b'.repeat(64)}`, size: 42, versionId: REF.versionId })).toBeUndefined();
    expect(pinnedRefFor(KEY, { digest: `sha256:${HEX}`, versionId: REF.versionId })).toBeUndefined();
    expect(pinnedRefFor(KEY, { size: 42, versionId: REF.versionId })).toBeUndefined();
  });
});

describe('isBlobVersionStore', () => {
  it('accepts a store that declares versioning and both operations', () => {
    const store = { versioning: true, openVersionStream() {}, putVerifiedBlob() {} } as unknown as BlobVersionStore;
    expect(isBlobVersionStore(store)).toBe(true);
  });

  it('refuses a byte-array store without versioned operations', () => {
    expect(isBlobVersionStore({ getBlob() {}, putBlob() {} })).toBe(false);
    expect(isBlobVersionStore({ versioning: true, openVersionStream() {} })).toBe(false);
    expect(isBlobVersionStore(undefined)).toBe(false);
  });
});

describe('parsePinCutoverMarker', () => {
  it('accepts only the canonical UTC timestamp publication emits', () => {
    expect(parsePinCutoverMarker({ cutoverAt: '2026-06-01T00:00:00.000Z' }))
      .toEqual({ cutoverAt: '2026-06-01T00:00:00.000Z' });
  });

  it('refuses parseable but noncanonical timestamps', () => {
    for (const cutoverAt of ['2026-06-01', '2026-06-01T00:00:00Z', '2026-06-01 00:00:00.000Z',
      '2026-06-01T02:00:00.000+02:00', 'Mon, 01 Jun 2026 00:00:00 GMT', 'not-a-time']) {
      expect(parsePinCutoverMarker({ cutoverAt })).toBeUndefined();
    }
    for (const value of [undefined, null, '2026-06-01T00:00:00.000Z', {}, { cutoverAt: 42 }]) {
      expect(parsePinCutoverMarker(value)).toBeUndefined();
    }
  });
});

describe('digestOfStream', () => {
  it('hashes and measures a chunked source without joining it', async () => {
    const chunks = [new TextEncoder().encode('abc'), new Uint8Array(0), new TextEncoder().encode('defgh')];
    const expected = `sha256:${createHash('sha256').update('abcdefgh').digest('hex')}`;
    expect(await digestOfStream((async function* () { yield* chunks; })())).toEqual({ sha256: expected, byteLength: 8 });
  });

  it('pulls one chunk at a time and never holds the source open', async () => {
    let pulled = 0;
    let outstanding = 0;
    let peak = 0;
    const source = (async function* () {
      for (const chunk of [new Uint8Array(3), new Uint8Array(4)]) {
        pulled += 1;
        outstanding += 1;
        peak = Math.max(peak, outstanding);
        yield chunk;
        outstanding -= 1;
      }
    })();
    await digestOfStream(source);
    expect(pulled).toBe(2);
    expect(peak).toBe(1);
  });

  it('rejects a source whose chunks are not bytes', async () => {
    await expect(digestOfStream((async function* () { yield 'text' as unknown as Uint8Array; })()))
      .rejects.toThrow(/chunk/);
  });
});
