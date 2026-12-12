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
  allowLegacyPins?: boolean; allowLegacyReads?: boolean; publishedAt?: string;
  blobs?: ContentHandlerDeps['blobs'] };

function handlerFor(options: Options = {}) {
  const text = options.body ?? TEXT;
  const sha = `sha256:${createHash('sha256').update(text).digest('hex')}`;
  const size = Buffer.byteLength(text);
  const manifest = JSON.stringify({ artifactId: ARTIFACT, files: [{ path: 'index.html', digest: sha,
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
});
