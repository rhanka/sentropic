/**
 * M3 — single-pass content serving (design r2 §4.3).
 *
 * With a versioned blob store the handler reads the exact verified version,
 * streams it with backpressure and never asks for a whole object on a range
 * request. A missing pinned version or a reference that pins nothing fails
 * closed; consent and grant checks run before any byte is produced.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createContentHandler, type ContentHandlerDeps } from '../src/content/handler.js';
import { createHmacGrantSigner } from '../src/content/grants.js';
import { grantCookie } from '../src/content/headers.js';
import { PinnedVersionMissingError, type BlobRange, type VerifiedBlobRef, type VersionedBlobReader } from '../src/content/versioned-ref.js';
import type { AclStore } from '../src/server/access.js';
import type { LifecycleService } from '../src/server/lifecycle.js';

const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const RELEASE = '22222222-2222-4222-8222-222222222222';
const BASE = 'content.example.test';
const HOST = `${ARTIFACT}.${BASE}`;
const SECRET = 'c'.repeat(64);
const TEXT = 'pinned release bytes';
const hex = createHash('sha256').update(TEXT).digest('hex');
const KEY = `artifacts/scope-1/blobs/sha256/${hex}`;
const REF: VerifiedBlobRef = { key: KEY, versionId: 'v1', sha256: `sha256:${hex}`, byteLength: TEXT.length };
const bytes = new TextEncoder().encode(TEXT);

const manifestWith = (entry: Record<string, unknown>) => JSON.stringify({ artifactId: ARTIFACT,
  files: [{ path: 'index.html', digest: `sha256:${hex}`, size: bytes.byteLength, mimeType: 'text/html', ...entry }] });

function versionedStore(options: { versionId?: string; chunkBytes?: number; missing?: boolean;
  onRange?: (range?: BlobRange) => void; total?: number } = {}): VersionedBlobReader {
  const total = options.total ?? bytes.byteLength;
  return {
    async *openVersionStream(ref, range) {
      options.onRange?.(range);
      if (options.missing === true) throw new PinnedVersionMissingError('pinned version missing');
      if (ref.versionId !== (options.versionId ?? 'v1')) throw new PinnedVersionMissingError('unknown version');
      const start = range?.start ?? 0;
      const end = range?.endInclusive ?? total - 1;
      const size = options.chunkBytes ?? 4;
      for (let offset = start; offset <= end; offset += size) {
        yield bytes.subarray(offset, Math.min(offset + size, end + 1));
      }
    },
  };
}

function handlerFor(input: { entry?: Record<string, unknown>; versions?: VersionedBlobReader;
  readable?: boolean; references?: NonNullable<ContentHandlerDeps['references']> } = {}) {
  const signer = createHmacGrantSigner({ secret: SECRET });
  const forbiddenRead = () => { throw new Error('whole-blob read on the active reader path'); };
  const handler = createContentHandler({
    acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope-1', grants: [] }) } as unknown as AclStore,
    lifecycle: { stateOf: async () => 'active', canRead: () => input.readable !== false } as unknown as LifecycleService,
    publication: {
      getCurrent: async (id: string) => id === ARTIFACT
        ? { releaseId: RELEASE, manifest: manifestWith(input.entry ?? { versionId: 'v1' }) } : undefined,
      getRelease: async (id: string) => id === RELEASE
        ? { releaseId: RELEASE, artifactId: ARTIFACT, manifest: manifestWith(input.entry ?? { versionId: 'v1' }) } : undefined,
    },
    blobs: { getBlob: forbiddenRead, getBlobRange: forbiddenRead } as unknown as ContentHandlerDeps['blobs'],
    versions: input.versions ?? versionedStore(),
    ...(input.references === undefined ? {} : { references: input.references }),
    grants: signer,
    tickets: { issue: async () => ({ ticketId: 't', expiresAt: 'x' }), redeem: async () => ({}) } as unknown as ContentHandlerDeps['tickets'],
    baseDomain: BASE,
    isApprovedAccount: () => true,
  });
  const token = signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE });
  const cookie = grantCookie(token, 55);
  const get = (path = '/index.html', extra: { range?: string; cookie?: string; ticket?: string;
    method?: string; actorId?: string } = {}) =>
    handler.handle({ method: extra.method ?? 'GET', host: HOST, path, cookie: extra.cookie ?? cookie,
      ...(extra.range === undefined ? {} : { range: extra.range }),
      ...(extra.ticket === undefined ? {} : { ticket: extra.ticket }),
      ...(extra.actorId === undefined ? {} : { actorId: extra.actorId }) });
  return { get };
}

const read = async (stream: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

describe('pinned single-pass serving', () => {
  it('streams the pinned version and never returns a whole-body byte array', async () => {
    const response = await handlerFor().get();
    expect(response.status).toBe(200);
    expect(response.bytes).toBeUndefined();
    expect(response.headers['content-length']).toBe(String(bytes.byteLength));
    expect(response.headers['accept-ranges']).toBe('bytes');
    expect(await read(response.stream!)).toBe(TEXT);
  });

  it('never calls whole-blob read methods on the active reader path', async () => {
    const { get } = handlerFor();
    for (const request of [await get(), await get('/index.html', { range: 'bytes=0-2' })]) {
      expect(request.status === 200 || request.status === 206).toBe(true);
      expect(request.bytes).toBeUndefined();
      await read(request.stream!);
    }
  });

  it('keeps range reads range-bounded and version-pinned', async () => {
    const seen: Array<BlobRange | undefined> = [];
    const { get } = handlerFor({ versions: versionedStore({ onRange: (range) => seen.push(range) }) });
    const response = await get('/index.html', { range: 'bytes=7-13' });
    expect(response.status).toBe(206);
    expect(seen).toEqual([{ start: 7, endInclusive: 13 }]);
    expect(response.headers['content-range']).toBe(`bytes 7-13/${bytes.byteLength}`);
    expect(await read(response.stream!)).toBe(TEXT.slice(7, 14));
  });

  it('answers an unsatisfiable range with 416 and the verified size', async () => {
    const response = await handlerFor().get('/index.html', { range: `bytes=${bytes.byteLength + 5}-` });
    expect(response.status).toBe(416);
    expect(response.headers['content-range']).toBe(`bytes */${bytes.byteLength}`);
    expect(response.stream).toBeUndefined();
  });

  it('fails closed when the pinned version is missing', async () => {
    const response = await handlerFor({ versions: versionedStore({ missing: true }) }).get();
    expect(response.status).toBe(404);
    expect(response.stream).toBeUndefined();
    expect(response.bytes).toBeUndefined();
  });

  it('fails closed on a reference that pins no version', async () => {
    for (const entry of [{}, { versionId: '' }, { versionId: 7 }]) {
      const response = await handlerFor({ entry }).get();
      expect(response.status).toBe(404);
      expect(response.stream).toBeUndefined();
    }
  });

  it('keeps consent and authorization ahead of any byte', async () => {
    expect((await handlerFor().get('/index.html', { cookie: '' })).status).toBe(401);
    expect((await handlerFor({ readable: false }).get()).status).toBe(404);
    const activated = await handlerFor().get('/index.html', { ticket: 'ticket', cookie: '', actorId: 'reader' });
    expect(activated.status).toBe(200);
    expect(activated.body).toEqual({ activated: true, artifactId: ARTIFACT, releaseId: RELEASE });
  });

  it('refuses a manifest length its verified reference contradicts', async () => {
    let opened = 0;
    const versions = versionedStore({ onRange: () => { opened += 1; } });
    // Only a sidecar can disagree with the manifest: without one the reference
    // is built from the manifest entry itself.
    for (const byteLength of [bytes.byteLength + 1, bytes.byteLength - 1]) {
      const references = { read: async () => ({ releaseId: RELEASE,
        refs: { 'index.html': { versionId: 'v1', sha256: `sha256:${hex}`, byteLength } } }) };
      const response = await handlerFor({ entry: { versionId: 'v1' }, versions, references }).get();
      expect(response.status).toBe(404);
      expect(response.stream).toBeUndefined();
    }
    expect(opened).toBe(0);
  });
});
