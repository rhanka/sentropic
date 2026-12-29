/**
 * C14b — `describe(request)`: the checks and headers of `handle` for one file,
 * with its key, size and range, and no read of the store.
 */
import { describe, expect, it, vi } from 'vitest';
import { createContentHandler, type ContentHandlerDeps } from '../src/content/handler.js';
import { createHmacGrantSigner } from '../src/content/grants.js';
import { grantCookie } from '../src/content/headers.js';
import type { AclStore } from '../src/server/access.js';
import type { LifecycleService } from '../src/server/lifecycle.js';

const ARTIFACT = '11111111-1111-4111-8111-111111111111';
const RELEASE = '22222222-2222-4222-8222-222222222222';
const BASE = 'content.example.test';
const HOST = `${ARTIFACT}.${BASE}`;
const SECRET = 'a'.repeat(64);

const files = [
  ['index.html', 'a', Buffer.from('<!doctype html><head></head><body>x</body>'), 'text/html'],
  ['app.js', 'b', Buffer.from('console.log("app")'), 'text/javascript'],
  ['icon.svg', 'c', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'],
  ['doc.pdf', 'd', Buffer.from('%PDF-1.7 fake'), 'application/pdf'],
  ['data.bin', 'e', Buffer.from([0, 1, 2, 3]), 'application/octet-stream'],
] as const;
const manifest = JSON.stringify({ files: files.map(([path, hex, bytes, mimeType]) => ({
  path, digest: `sha256:${hex.repeat(64)}`, size: bytes.length, mimeType })) });
const bytesFor = (key: string) => files.find(([, hex]) => key.endsWith(hex.repeat(64)))?.[2];

function setup() {
  const signer = createHmacGrantSigner({ secret: SECRET });
  const reads = { getBlob: 0, getBlobRange: 0, openBlobBody: 0 };
  const redeem = vi.fn(async () => { throw Error('unused'); });
  const handler = createContentHandler({
    acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope', grants: [] }) } as unknown as AclStore,
    lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
    publication: {
      getCurrent: async (id: string) => id === ARTIFACT ? { releaseId: RELEASE, manifest } : undefined,
      getRelease: async (id: string) => id === RELEASE ? { releaseId: RELEASE, artifactId: ARTIFACT, manifest } : undefined,
    },
    blobs: {
      getBlob: vi.fn(async (key: string) => { reads.getBlob += 1; return bytesFor(key); }),
      getBlobRange: vi.fn(async () => { reads.getBlobRange += 1; return undefined; }),
      openBlobBody: vi.fn(async () => { reads.openBlobBody += 1; throw Error('must not open'); }),
    } as unknown as ContentHandlerDeps['blobs'],
    grants: signer,
    tickets: { issue: vi.fn(async () => { throw Error('unused'); }), redeem } as unknown as ContentHandlerDeps['tickets'],
    baseDomain: BASE,
    isApprovedAccount: () => true,
  });
  const cookie = grantCookie(signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE }), 55);
  const req = (path: string, extra: Record<string, string> = {}) => ({ method: 'GET', host: HOST, path, cookie, ...extra });
  return { handler, req, reads, redeem };
}

describe('content describe', () => {
  it.each(files)('same headers as handle for %s, with key and size, opening nothing',
    async (path, hex, bytes, mimeType) => {
      const { handler, req, reads } = setup();
      const described = await handler.describe(req('/' + path));
      expect(reads).toEqual({ getBlob: 0, getBlobRange: 0, openBlobBody: 0 });
      expect(described.status).toBe(200);
      expect(described.key).toBe(`artifacts/scope/blobs/sha256/${hex.repeat(64)}`);
      expect(described.digest).toBe(hex.repeat(64));
      expect(described.size).toBe(bytes.length);
      expect(described.mimeType).toBe(mimeType);
      expect(described.range).toBeUndefined();
      const handled = await handler.handle(req('/' + path));
      expect(described.headers).toEqual(handled.headers);
      expect(handled.bytes).toEqual(bytes);
    });

  it('gives the signed range form on a range, and the 416 headers of handle', async () => {
    const { handler, req, reads } = setup();
    const js = files[1][2];
    const ranged = await handler.describe(req('/app.js', { range: 'bytes=0-3' }));
    expect(ranged.status).toBe(206);
    expect(ranged.range).toBe('bytes=0-3');
    expect(ranged.headers['content-range']).toBe(`bytes 0-3/${js.length}`);
    expect(ranged.headers['content-length']).toBe('4');
    expect(reads).toEqual({ getBlob: 0, getBlobRange: 0, openBlobBody: 0 });
    expect(ranged.headers).toEqual((await handler.handle(req('/app.js', { range: 'bytes=0-3' }))).headers);

    const refused = await handler.describe(req('/app.js', { range: 'bytes=999-1000' }));
    expect(refused.status).toBe(416);
    expect(refused.headers['content-range']).toBe(`bytes */${js.length}`);
    expect(refused.key).toBe(`artifacts/scope/blobs/sha256/${'b'.repeat(64)}`);
    expect(refused.headers).toEqual((await handler.handle(req('/app.js', { range: 'bytes=999-1000' }))).headers);
  });

  it('describes HEAD with the headers of handle and no body', async () => {
    const { handler, req, reads } = setup();
    for (const extra of [{}, { range: 'bytes=0-3' }]) {
      const described = await handler.describe({ ...req('/app.js', extra), method: 'HEAD' });
      expect(reads).toEqual({ getBlob: 0, getBlobRange: 0, openBlobBody: 0 });
      expect(described.bytes).toBeUndefined();
      expect(described.body).toBeUndefined();
      expect(described.headers).toEqual((await handler.handle({ ...req('/app.js', extra), method: 'HEAD' })).headers);
    }
  });
});
