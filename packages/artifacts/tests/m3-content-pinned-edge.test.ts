/**
 * M3 fix1 — pinned serving edge cases raised by review r1: an empty file is
 * served, an abandoned response cancels the storage iterator, HEAD proves the
 * pinned version exists without a body read, the literal null version is
 * refused, and verified references come from the create-only sidecar only.
 * M3 fix5 (review r5 N4) — compatibility is limited to releases published
 * before the recorded cutover marker, and a historical release is streamed
 * and range-capped instead of being materialized.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createContentHandler, type ContentHandlerDeps } from '../src/content/handler.js';
import { createHmacGrantSigner } from '../src/content/grants.js';
import { grantCookie } from '../src/content/headers.js';
import {
  PinnedVersionMissingError, type VerifiedBlobRef, type VersionedBlobReader,
} from '../src/content/versioned-ref.js';
import type { AclStore } from '../src/server/access.js';
import type { LifecycleService } from '../src/server/lifecycle.js';

const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const RELEASE = '22222222-2222-4222-8222-222222222222';
const BASE = 'content.example.test';
const SECRET = 'c'.repeat(64);
const TEXT = 'pinned release bytes';
const HEX = createHash('sha256').update(TEXT).digest('hex');
const KEY = `artifacts/scope-1/blobs/sha256/${HEX}`;

// N4: the recorded boundary between pre-pinned and pinned publication. A
// release is legacy only when it was published before this marker; sidecar
// absence alone never licenses the compatibility path.
const CUTOVER = '2026-06-01T00:00:00.000Z';
const HISTORICAL = '2026-01-01T00:00:00.000Z';
const AFTER_CUTOVER = '2026-12-01T00:00:00.000Z';

type Options = { body?: string; entry?: Record<string, unknown>; versions?: VersionedBlobReader;
  references?: { read(releaseId: string): Promise<unknown>; readCutover?(): Promise<unknown> };
  allowLegacyPins?: boolean; allowLegacyReads?: boolean; publishedAt?: string; publicationMode?: string;
  blobs?: ContentHandlerDeps['blobs'] };

function handlerFor(options: Options = {}) {
  const text = options.body ?? TEXT;
  const sha = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const size = Buffer.byteLength(text);
  const manifest = JSON.stringify({ artifactId: ARTIFACT,
    ...(options.publicationMode === undefined ? {} : { publicationMode: options.publicationMode }),
    files: [{ path: 'index.html', digest: sha,
    size, mimeType: 'text/html', versionId: 'v1', ...options.entry }] });
  const signer = createHmacGrantSigner({ secret: SECRET });
  const forbidden = () => { throw new Error('whole-blob read on the active reader path'); };
  const handler = createContentHandler({
    acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope-1', grants: [] }) } as unknown as AclStore,
    lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
    publication: {
      getCurrent: async (id: string) => id === ARTIFACT
        ? { releaseId: RELEASE, manifest, createdAt: options.publishedAt ?? HISTORICAL } : undefined,
      getRelease: async () => undefined,
    },
    blobs: options.blobs ?? ({ getBlob: forbidden, getBlobRange: forbidden } as unknown as ContentHandlerDeps['blobs']),
    versions: options.versions ?? { async *openVersionStream() { yield new TextEncoder().encode(text); } },
    ...(options.references === undefined ? {} : { references: options.references }),
    ...(options.allowLegacyPins === undefined ? {} : { allowLegacyPins: options.allowLegacyPins }),
    ...(options.allowLegacyReads === undefined ? {} : { allowLegacyReads: options.allowLegacyReads }),
    grants: signer,
    tickets: { issue: async () => ({}), redeem: async () => ({}) } as unknown as ContentHandlerDeps['tickets'],
    baseDomain: BASE, isApprovedAccount: () => true,
  });
  const cookie = grantCookie(signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE }), 55);
  return (method = 'GET', range?: string) => handler.handle({ method, host: `${ARTIFACT}.${BASE}`, path: '/index.html',
    cookie, ...(range === undefined ? {} : { range }) });
}

const drain = async (stream: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

describe('pinned serving edge cases', () => {
  it('serves a valid empty file instead of treating exhaustion as missing', async () => {
    const response = await handlerFor({ body: '', versions: { async *openVersionStream() { /* no bytes */ } } })();
    expect(response.status).toBe(200);
    expect(response.headers['content-length']).toBe('0');
    expect(await drain(response.stream!)).toBe('');
  });

  it('cancels the storage iterator when the body is abandoned before the first read', async () => {
    let closed = false;
    const versions: VersionedBlobReader = {
      openVersionStream() {
        return { [Symbol.asyncIterator]: () => ({
          async next() { return { done: false as const, value: new TextEncoder().encode(TEXT) }; },
          async return() { closed = true; return { done: true as const, value: undefined }; },
        }) };
      },
    };
    const response = await handlerFor({ versions })();
    expect(response.status).toBe(200);
    await response.stream![Symbol.asyncIterator]().return?.(undefined);
    expect(closed).toBe(true);
  });

  it('answers HEAD 404 when the pinned version no longer exists', async () => {
    const versions: VersionedBlobReader = {
      async *openVersionStream() { throw new PinnedVersionMissingError(); },
      async statVersion() { throw new PinnedVersionMissingError(); },
    };
    expect((await handlerFor({ versions })('HEAD')).status).toBe(404);
  });

  it('answers HEAD from a pinned stat without opening a body stream', async () => {
    let opened = 0;
    const versions: VersionedBlobReader = {
      async *openVersionStream() { opened += 1; yield new Uint8Array(4); },
      async statVersion() { return { byteLength: Buffer.byteLength(TEXT) }; },
    };
    const response = await handlerFor({ versions })('HEAD');
    expect(response.status).toBe(200);
    expect(opened).toBe(0);
  });

  it('answers HEAD 404 when the pinned length disagrees with the verified length', async () => {
    const versions: VersionedBlobReader = {
      async *openVersionStream() { yield new Uint8Array(4); },
      async statVersion() { return { byteLength: 4 }; },
    };
    expect((await handlerFor({ versions })('HEAD')).status).toBe(404);
  });
});

/** An iterator that is already exhausted, recording whether it was closed. */
function exhaustedStream(onClose: () => void): AsyncIterable<Uint8Array> {
  return { [Symbol.asyncIterator]: () => ({
    next: async (): Promise<IteratorResult<Uint8Array>> => ({ done: true, value: undefined }),
    return: async (): Promise<IteratorResult<Uint8Array>> => { onClose(); return { done: true, value: undefined }; },
  }) };
}

describe('priming before the status line (review findings 2 and 3)', () => {
  it('answers 404 when an opened pinned body fails on its first chunk', async () => {
    let cancelled = false;
    const versions: VersionedBlobReader = {
      async *openVersionStream() { yield new Uint8Array(1); },
      async openVersionBody() {
        return { cancel: async () => { cancelled = true; },
          stream: (async function* () { throw new Error('transport reset before first byte'); })() };
      },
    };
    for (const range of [undefined, 'bytes=0-3']) {
      const response = await handlerFor({ versions })('GET', range);
      expect(response.status, `range ${range}`).toBe(404);
      expect(response.stream).toBeUndefined();
    }
    expect(cancelled).toBe(true);
  });

  it('answers 404 when an opened pinned body is immediately exhausted at a nonzero length', async () => {
    let cancelled = false;
    const versions: VersionedBlobReader = {
      async *openVersionStream() { yield new Uint8Array(1); },
      async openVersionBody() {
        return { cancel: async () => { cancelled = true; }, stream: exhaustedStream(() => undefined) };
      },
    };
    const response = await handlerFor({ versions })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(cancelled).toBe(true);
  });

  it('answers 404 when the pinned stream is immediately exhausted at a nonzero length', async () => {
    let closed = false;
    const versions: VersionedBlobReader = { openVersionStream: () => exhaustedStream(() => { closed = true; }) };
    const response = await handlerFor({ versions })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(closed).toBe(true);
  });

  it('answers HEAD 404 when the probe stream is immediately exhausted at a nonzero length', async () => {
    let closed = false;
    const versions: VersionedBlobReader = { openVersionStream: () => exhaustedStream(() => { closed = true; }) };
    expect((await handlerFor({ versions })('HEAD')).status).toBe(404);
    expect(closed).toBe(true);
  });

  it('answers 404 for a missing empty pinned version instead of serving it blind', async () => {
    const missing: VersionedBlobReader = {
      async *openVersionStream() { throw new PinnedVersionMissingError(); },
    };
    const get = await handlerFor({ body: '', versions: missing })();
    expect(get.status).toBe(404);
    expect(get.stream).toBeUndefined();
    expect((await handlerFor({ body: '', versions: missing })('HEAD')).status).toBe(404);
    const missingBody: VersionedBlobReader = {
      async *openVersionStream() { throw new PinnedVersionMissingError(); },
      async openVersionBody() {
        return { cancel: async () => undefined,
          stream: (async function* () { throw new PinnedVersionMissingError(); })() };
      },
    };
    expect((await handlerFor({ body: '', versions: missingBody })()).status).toBe(404);
  });

  it('answers HEAD 200 for an existing empty pinned version', async () => {
    const empty: VersionedBlobReader = { async *openVersionStream() { /* no bytes */ } };
    const head = await handlerFor({ body: '', versions: empty })('HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe('0');
  });
});

describe('verified references come from the sidecar', () => {
  const ref: VerifiedBlobRef = { key: KEY, versionId: 'v1', sha256: `sha256:${HEX}`, byteLength: Buffer.byteLength(TEXT) };
  const sidecar = { releaseId: RELEASE, verifiedAt: '2026-12-11T00:00:00.000Z',
    refs: { 'index.html': { versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength } } };

  it('serves the version the sidecar binds, not the manifest pin', async () => {
    const opened: string[] = [];
    const versions: VersionedBlobReader = {
      async *openVersionStream(pinned) { opened.push(pinned.versionId); yield new TextEncoder().encode(TEXT); },
    };
    const response = await handlerFor({ versions, entry: { versionId: 'stale-manifest-pin' },
      references: { read: async () => sidecar } })();
    expect(response.status).toBe(200);
    expect(opened).toEqual(['v1']);
    expect(await drain(response.stream!)).toBe(TEXT);
  });

  it('fails closed for a sidecar that does not bind the path', async () => {
    const response = await handlerFor({ entry: { versionId: 'v1' },
      references: { read: async () => ({ ...sidecar, refs: {} }) } })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
  });

  it('fails closed for an unusable sidecar instead of falling back to manifest pins', async () => {
    for (const read of [async () => null, async () => { throw new Error('unreadable'); },
      async () => ({ releaseId: RELEASE, refs: { 'index.html': { versionId: 'null', sha256: `sha256:${HEX}`, byteLength: 1 } } }),
      async () => ({ ...sidecar, releaseId: 'another-release' })]) {
      const response = await handlerFor({ entry: { versionId: 'v1' }, references: { read } })();
      expect(response.status).toBe(404);
      expect(response.stream).toBeUndefined();
    }
  });

  it('keeps manifest pins only for a historical release with no sidecar under the explicit flag', async () => {
    const references = { read: async () => undefined, readCutover: async () => ({ cutoverAt: CUTOVER }) };
    const legacy = await handlerFor({ entry: { versionId: 'v1' }, allowLegacyPins: true, references })();
    expect(legacy.status).toBe(200);
    const strict = await handlerFor({ entry: { versionId: 'v1' }, references })();
    expect(strict.status).toBe(404);
    expect(strict.stream).toBeUndefined();
  });
});

describe('the recorded cutover limits compatibility', () => {
  const historical = { read: async () => undefined, readCutover: async () => ({ cutoverAt: CUTOVER }) };

  it('refuses a release published after the recorded cutover once its sidecar is gone', async () => {
    const reads: string[] = [];
    const blobs = {
      getBlob: async (key: string) => { reads.push(key); return new TextEncoder().encode(TEXT); },
      getBlobRange: async (key: string) => { reads.push(key); return undefined; },
      openBlobBody: async (key: string) => { reads.push(key); throw new Error('no readable body'); },
    } as unknown as ContentHandlerDeps['blobs'];
    const response = await handlerFor({ entry: {}, references: historical, allowLegacyReads: true,
      publishedAt: AFTER_CUTOVER, blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(response.bytes).toBeUndefined();
    // A manifest pin never downgrades a release published after the cutover.
    const pinned = await handlerFor({ entry: { versionId: 'v1' }, references: historical, allowLegacyPins: true,
      allowLegacyReads: true, publishedAt: AFTER_CUTOVER, blobs })();
    expect(pinned.status).toBe(404);
    expect(reads).toEqual([]);
  });

  it('refuses a release whose publication instant is not canonical UTC', async () => {
    // N11 — the boundary is only as strict as the release instant it compares
    // against. Publication always emits `toISOString()`, so a merely parseable
    // form can only come from external or migrated state and must not license
    // the compatibility path: `Date.parse` alone would accept every one of
    // these as historical.
    for (const publishedAt of ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000+00:00',
      '2026-01-01', '2026-01-01T00:00:00.000z', ' 2026-01-01T00:00:00.000Z']) {
      const { blobs } = streamingBlobs(TEXT);
      const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
        allowLegacyReads: true, publishedAt, blobs })();
      expect(response.status, `publishedAt ${JSON.stringify(publishedAt)}`).toBe(404);
      expect(response.stream).toBeUndefined();
    }
    // The canonical form publication emits keeps licensing the same release.
    const canonical = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs: streamingBlobs(TEXT).blobs })();
    expect(canonical.status).toBe(200);
  });
});
/** A compatibility store that only streams: it records ranges and releases. */
function streamingBlobs(text: string, options: { byteLength?: number } = {}) {
  const bytes = new TextEncoder().encode(text);
  const opened: Array<{ start: number; endInclusive: number } | undefined> = [];
  const cancelled: number[] = [];
  const blobs = {
    getBlob: () => { throw new Error('whole-blob read on the compatibility path'); },
    getBlobRange: () => { throw new Error('whole-blob read on the compatibility path'); },
    async openBlobBody(_key: string, range?: { start: number; endInclusive: number }) {
      opened.push(range);
      const start = range?.start ?? 0;
      const end = range?.endInclusive ?? bytes.byteLength - 1;
      return {
        byteLength: options.byteLength ?? bytes.byteLength,
        cancel: async () => { cancelled.push(1); },
        stream: (async function* () { yield bytes.subarray(start, end + 1); })(),
      };
    },
  } as unknown as ContentHandlerDeps['blobs'];
  return { blobs, opened, cancelled };
}

describe('recorded cutover and streamed compatibility reads', () => {
  const historical = { read: async () => undefined, readCutover: async () => ({ cutoverAt: CUTOVER }) };

  it('streams a historical release instead of materializing its bytes', async () => {
    const { blobs, opened, cancelled } = streamingBlobs(TEXT);
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs })();
    expect(response.status).toBe(200);
    expect(response.bytes).toBeUndefined();
    expect(response.headers['content-length']).toBe(String(Buffer.byteLength(TEXT)));
    expect(await drain(response.stream!)).toBe(TEXT);
    expect(opened).toEqual([undefined]);
    expect(cancelled).toHaveLength(1);
  });

  it('range-caps a historical read instead of fetching the whole object', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs })('GET', 'bytes=2-5');
    expect(response.status).toBe(206);
    expect(response.headers['content-range']).toBe(`bytes 2-5/${Buffer.byteLength(TEXT)}`);
    expect(response.bytes).toBeUndefined();
    expect(await drain(response.stream!)).toBe(TEXT.slice(2, 6));
    expect(opened).toEqual([{ start: 2, endInclusive: 5 }]);
  });

  it('refuses compatibility when no cutover marker is recorded (marker loss never downgrades)', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    for (const publishedAt of [HISTORICAL, AFTER_CUTOVER]) {
      const response = await handlerFor({ entry: { versionId: undefined },
        references: { read: async () => undefined, readCutover: async () => undefined }, allowLegacyReads: true,
        publishedAt, blobs })();
      expect(response.status).toBe(404);
      expect(response.stream).toBeUndefined();
      expect(response.bytes).toBeUndefined();
    }
    expect(opened).toEqual([]);
  });

  it('refuses compatibility for a release published exactly at the cutover', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: CUTOVER, blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it('refuses compatibility for a release whose manifest seals pinned publication', async () => {
    // Even a predating (skewed) timestamp cannot downgrade a release whose
    // digest-sealed manifest records pinned publication.
    const { blobs, opened } = streamingBlobs(TEXT);
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, allowLegacyPins: true, publishedAt: HISTORICAL, publicationMode: 'pinned',
      blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it('refuses historical unversioned delivery with compatibility disabled', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      publishedAt: HISTORICAL, blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it('refuses a corrupt sidecar even with compatibility enabled', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    const references = { read: async () => ({ releaseId: RELEASE, refs: { 'index.html':
        { versionId: 'null', sha256: `sha256:${HEX}`, byteLength: 1 } } }),
      readCutover: async () => ({ cutoverAt: CUTOVER }) };
    const response = await handlerFor({ entry: { versionId: undefined }, references,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(opened).toEqual([]);
  });

  it('refuses compatibility when the marker cannot be answered, read or parsed', async () => {
    const { blobs, opened } = streamingBlobs(TEXT);
    const base = { entry: { versionId: undefined }, allowLegacyReads: true, publishedAt: HISTORICAL, blobs };
    for (const references of [
      { read: async () => undefined },
      { read: async () => undefined, readCutover: async () => { throw new Error('marker unavailable'); } },
      { read: async () => undefined, readCutover: async () => ({ cutoverAt: 'not-a-time' }) },
      { read: async () => undefined, readCutover: async () => null },
    ]) {
      const response = await handlerFor({ ...base, references })();
      expect(response.status).toBe(404);
      expect(response.stream).toBeUndefined();
      expect(response.bytes).toBeUndefined();
    }
    expect(opened).toEqual([]);
  });

  it('never falls back to a whole-body read when the store cannot stream', async () => {
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL })();
    expect(response.status).toBe(404);
    expect(response.bytes).toBeUndefined();
    expect(response.stream).toBeUndefined();
  });

  it('refuses a stored object whose length contradicts the release manifest', async () => {
    const { blobs } = streamingBlobs(TEXT, { byteLength: Buffer.byteLength(TEXT) + 1 });
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs })();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
  });

  it('aborts a historical body that ends before its declared length', async () => {
    const blobs = {
      async openBlobBody() {
        return { byteLength: Buffer.byteLength(TEXT), cancel: async () => undefined,
          stream: (async function* () { yield new TextEncoder().encode(TEXT.slice(0, 4)); })() };
      },
    } as unknown as ContentHandlerDeps['blobs'];
    const response = await handlerFor({ entry: { versionId: undefined }, references: historical,
      allowLegacyReads: true, publishedAt: HISTORICAL, blobs })();
    expect(response.status).toBe(200);
    await expect(drain(response.stream!)).rejects.toThrow(/shorter than/);
  });
});
