/**
 * C14b — `describe(request)`: the checks and headers of `handle` for one file,
 * with its key, size and range, and no read of the store.
 */
import { describe, expect, it, vi } from 'vitest';
import { createContentHandler, type ContentHandlerDeps } from '../src/content/handler.js';
import { createHmacGrantSigner } from '../src/content/grants.js';
import { grantCookie } from '../src/content/headers.js';
import { proxyAnswerHeaders } from '../src/content/proxy-answer.js';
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

/** What the proxy sends for a page: whole, so no range offer, and no stored length once the scripts are in it. */
function asPage(headers: Record<string, string>) {
  const { 'content-length': _length, 'accept-ranges': _ranges, ...rest } = headers;
  return rest;
}

function setup(served = manifest) {
  const signer = createHmacGrantSigner({ secret: SECRET });
  const reads = { getBlob: 0, getBlobRange: 0, openBlobBody: 0 };
  const redeem = vi.fn(async () => { throw Error('unused'); });
  const handler = createContentHandler({
    acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope', grants: [] }) } as unknown as AclStore,
    lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
    publication: {
      getCurrent: async (id: string) => id === ARTIFACT ? { releaseId: RELEASE, manifest: served } : undefined,
      getRelease: async (id: string) => id === RELEASE ? { releaseId: RELEASE, artifactId: ARTIFACT, manifest: served } : undefined,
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
      expect(described.headers).toEqual(mimeType === 'text/html' ? asPage(handled.headers) : handled.headers);
      expect(handled.bytes).toEqual(bytes);
    });

  it('describes a page whole whatever the range, for GET and HEAD, as the proxy sends it', async () => {
    const { handler, req } = setup();
    for (const method of ['GET', 'HEAD']) for (const range of ['bytes=0-3', 'bytes=999999-999999', 'bytes=-5']) {
      const described = await handler.describe({ ...req('/index.html', { range }), method });
      expect(described.status).toBe(200);
      expect(described.range).toBeUndefined();
      expect(described.size).toBe(files[0][2].length);
      for (const name of ['accept-ranges', 'content-range', 'content-length']) expect(described.headers[name]).toBeUndefined();
      const yes = proxyAnswerHeaders({ headers: described.headers, range: described.range, account: 'a'.repeat(64),
        object: '/bucket/page?X-Amz-Signature=00', csp: 'sandbox', find: '<head>', replace: '<head><script></script>' });
      expect(yes['X-Object-Range']).toBeUndefined();
    }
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
      const before = { ...reads };
      const described = await handler.describe({ ...req('/app.js', extra), method: 'HEAD' });
      expect(reads).toEqual(before);
      expect(described.bytes).toBeUndefined();
      expect(described.body).toBeUndefined();
      expect(described.headers).toEqual((await handler.handle({ ...req('/app.js', extra), method: 'HEAD' })).headers);
    }
  });

  it('refuses as handle for a missing file and without a grant, opening nothing', async () => {
    const { handler, req, reads } = setup();
    const missing = await handler.describe(req('/missing.js'));
    expect(missing.status).toBe(404);
    expect(missing.key).toBeUndefined();
    expect(missing.useHandle).toBeUndefined();
    expect(missing.headers).toEqual((await handler.handle(req('/missing.js'))).headers);
    const anonymous = await handler.describe({ ...req('/app.js'), cookie: undefined });
    expect([anonymous.status, anonymous.useHandle]).toEqual([401, undefined]);
    expect(reads).toEqual({ getBlob: 0, getBlobRange: 0, openBlobBody: 0 });
  });

  it('never redeems a ticket', async () => {
    const { handler, req, reads, redeem } = setup();
    const described = await handler.describe({ ...req('/app.js'), cookie: undefined, ticket: 'one-use', actorId: 'reader' });
    expect([described.status, described.useHandle]).toEqual([401, true]);
    expect(redeem).not.toHaveBeenCalled();
    expect(reads.getBlob).toBe(0);
  });

  it('sends the caller to handle for a manifest entry it cannot describe, which handle still answers', async () => {
    const [path, hex, bytes, mimeType] = files[1];
    for (const patch of [{ size: undefined }, { size: -1 }, { size: 1.5 }, { digest: 'sha256:' + hex.repeat(63) }]) {
      const { handler, req, reads } = setup(JSON.stringify({ files: [{ path, digest: `sha256:${hex.repeat(64)}`, size: bytes.length, mimeType, ...patch }] }));
      for (const method of ['GET', 'HEAD']) {
        const described = await handler.describe({ ...req('/app.js'), method });
        expect([described.status, described.useHandle, described.key]).toEqual([404, true, undefined]);
      }
      expect(reads.getBlob).toBe(0);
      if ('size' in patch && patch.size === undefined) expect((await handler.handle(req('/app.js'))).bytes).toEqual(bytes);
    }
  });

  it('describes a pinned file without opening its version stream or stat', async () => {
    const bytes = files[0][2];
    const pinnedManifest = JSON.stringify({ files: [
      { path: 'index.html', digest: `sha256:${'a'.repeat(64)}`, size: bytes.length, mimeType: 'text/html', versionId: 'v1' }] });
    const openVersionStream = vi.fn(() => (async function* () { yield bytes; })());
    const statVersion = vi.fn(async () => ({ byteLength: bytes.length }));
    const signer = createHmacGrantSigner({ secret: SECRET });
    const handler = createContentHandler({
      acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope', grants: [] }) } as unknown as AclStore,
      lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
      publication: {
        getCurrent: async () => ({ releaseId: RELEASE, manifest: pinnedManifest }),
        getRelease: async () => undefined,
      },
      blobs: { getBlob: vi.fn(async () => { throw Error('must not open'); }) } as unknown as ContentHandlerDeps['blobs'],
      versions: { openVersionStream, statVersion } as unknown as ContentHandlerDeps['versions'],
      grants: signer,
      tickets: { issue: vi.fn(async () => { throw Error('unused'); }), redeem: vi.fn(async () => { throw Error('unused'); }) } as unknown as ContentHandlerDeps['tickets'],
      baseDomain: BASE,
      isApprovedAccount: () => true,
    });
    const request = { method: 'GET', host: HOST, path: '/index.html',
      cookie: grantCookie(signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE }), 55) };
    const described = await handler.describe(request);
    expect(openVersionStream).not.toHaveBeenCalled();
    expect(statVersion).not.toHaveBeenCalled();
    expect(described.versionId).toBe('v1');
    expect(described.status).toBe(200);
    expect(described.key).toBe(`artifacts/scope/blobs/sha256/${'a'.repeat(64)}`);
    expect(described.size).toBe(bytes.length);
    expect(described.headers).toEqual(asPage((await handler.handle(request)).headers));
  });

  it('a HEAD refusal carries no body', async () => {
    const { handler, req } = setup();
    const missing = await handler.describe({ ...req('/missing.js'), method: 'HEAD' });
    expect(missing.status).toBe(404);
    expect(missing.body).toBeUndefined();
    expect(missing.bytes).toBeUndefined();
    expect(missing.headers).toEqual((await handler.handle({ ...req('/missing.js'), method: 'HEAD' })).headers);
    const anonymous = await handler.describe({ ...req('/app.js'), method: 'HEAD', cookie: undefined });
    expect(anonymous.status).toBe(401);
    expect(anonymous.body).toBeUndefined();
    expect(anonymous.bytes).toBeUndefined();
  });

  it('describes the legacy reader path (no sidecar) without opening anything', async () => {
    const bytes = files[0][2];
    const legacyManifest = JSON.stringify({ files: [
      { path: 'index.html', digest: `sha256:${'a'.repeat(64)}`, size: bytes.length, mimeType: 'text/html' }] });
    const openBlobBody = vi.fn(async () => ({ byteLength: bytes.length,
      stream: (async function* () { yield bytes; })(), cancel: async () => undefined }));
    const openVersionStream = vi.fn(() => { throw Error('Pages has no pinned release'); });
    const signer = createHmacGrantSigner({ secret: SECRET });
    const handler = createContentHandler({
      acls: { getArtifactAcl: async () => ({ ownerId: 'reader', storageScopeId: 'scope', grants: [] }) } as unknown as AclStore,
      lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as LifecycleService,
      publication: {
        getCurrent: async () => ({ releaseId: RELEASE, manifest: legacyManifest, createdAt: '2020-01-01T00:00:00.000Z' }),
        getRelease: async () => undefined,
      },
      blobs: { getBlob: vi.fn(async () => { throw Error('must not open'); }), openBlobBody } as unknown as ContentHandlerDeps['blobs'],
      versions: { openVersionStream } as unknown as ContentHandlerDeps['versions'],
      references: { read: async () => undefined, readCutover: async () => ({ cutoverAt: '9999-12-31T23:59:59.999Z' }) },
      allowLegacyReads: true,
      grants: signer,
      tickets: { issue: vi.fn(async () => { throw Error('unused'); }), redeem: vi.fn(async () => { throw Error('unused'); }) } as unknown as ContentHandlerDeps['tickets'],
      baseDomain: BASE,
      isApprovedAccount: () => true,
    });
    const request = { method: 'GET', host: HOST, path: '/index.html',
      cookie: grantCookie(signer.issue({ subjectId: 'reader', artifactId: ARTIFACT, releaseId: RELEASE }), 55) };
    const described = await handler.describe(request);
    expect(openBlobBody).not.toHaveBeenCalled();
    expect(openVersionStream).not.toHaveBeenCalled();
    expect(described.status).toBe(200);
    expect(described.versionId).toBeUndefined();
    expect(described.key).toBe(`artifacts/scope/blobs/sha256/${'a'.repeat(64)}`);
    expect(described.digest).toBe('a'.repeat(64));
    expect(described.size).toBe(bytes.length);
    expect(described.headers).toEqual(asPage((await handler.handle(request)).headers));
    expect(openBlobBody).toHaveBeenCalledTimes(1);
  });
});
