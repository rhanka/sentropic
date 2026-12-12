import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  createPageStore, createS3StagingPort, createSiteStore, type FetchFn, type S3StoreConfig,
} from '../server/adapters/s3.ts';
import type { SiteObjectStorePort } from '../server/ports.ts';

// M4 — finalising a staged publication (design r2 §4.4/§4.5). A server-side
// copy and a multipart completion both answer `200 OK` and an `<Error>`
// document when they failed, so the status alone never seals a version; a
// failed attempt withdraws the exact destination versions it made rather than
// marking their keys; and a finalised file carries the type it was validated
// as, not the private staging object's.

const encoder = new TextEncoder();
const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const CONFIG = (fetchFn: FetchFn, overrides: Partial<S3StoreConfig> = {}): S3StoreConfig => ({
  endpoint: 'https://s3.test',
  region: 'fr-test-1',
  bucket: 'bucket',
  prefix: 'preprod',
  accessKey: 'ACCESSKEY',
  secretKey: 'secret-key',
  fetchFn,
  ...overrides,
  retry: { sleep: async () => {}, attempts: 1, ...overrides.retry },
});

const xml = (body: string, status = 200) => new Response(body, {
  status, headers: { 'content-type': 'application/xml' },
});

const EMBEDDED = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code>' +
  '<Message>we encountered an internal error</Message></Error>';

test('refuses a copy that answers 200 with an embedded error', async () => {
  const calls: Array<{ method: string; headers: Record<string, string> }> = [];
  const fetchFn: FetchFn = async (_input, init) => {
    calls.push({ method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } });
    return xml(EMBEDDED);
  };
  const store = createSiteStore(CONFIG(fetchFn));
  await assert.rejects(
    () => store.copyPinned!({ sourceKey: 'staging/a', sourceVersionId: 'v1', destKey: 'release/a' }),
    /COPY release\/a: InternalError: we encountered an internal error/,
  );
  assert.equal(calls.length, 1, 'an embedded error must not be followed by a HEAD fallback');
});

test('replaces the destination metadata with the validated content type', async () => {
  const calls: Array<{ method: string; headers: Record<string, string> }> = [];
  const fetchFn: FetchFn = async (_input, init) => {
    calls.push({ method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) } });
    return new Response('<CopyObjectResult/>', {
      status: 200, headers: { 'x-amz-version-id': 'v-dest', 'content-type': 'application/xml' },
    });
  };
  const store = createSiteStore(CONFIG(fetchFn));
  const copied = await store.copyPinned!({
    sourceKey: 'staging/a', sourceVersionId: 'v1', destKey: 'release/a', contentType: 'text/html; charset=utf-8',
  });
  assert.deepEqual(copied, { versionId: 'v-dest' });
  const headers = calls[0]?.headers ?? {};
  assert.equal(headers['x-amz-metadata-directive'], 'REPLACE');
  assert.equal(headers['content-type'], 'text/html; charset=utf-8');
});

test('refuses a multipart completion that answers 200 with an embedded error', async () => {
  const methods: Array<{ method: string; url: string }> = [];
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    methods.push({ method, url });
    if (method === 'POST' && url.includes('uploads')) {
      return xml('<InitiateMultipartUploadResult><UploadId>u-1</UploadId></InitiateMultipartUploadResult>');
    }
    if (method === 'PUT') return new Response('', { status: 200, headers: { etag: '"e1"' } });
    if (method === 'POST' && url.includes('uploadId=u-1')) return xml(EMBEDDED);
    return new Response('', { status: 200 });
  };
  const staging = createS3StagingPort(CONFIG(fetchFn));
  const session = await staging.open({ key: 'staging/a', contentType: 'text/html' });
  await session.append(encoder.encode('hi'));
  await assert.rejects(() => session.commit(), /InternalError/);
  // The upload is not sealed, so aborting still withdraws the multipart session.
  await session.abort();
  assert.ok(methods.some((call) => call.method === 'DELETE' && call.url.includes('uploadId=u-1')),
    'an unsealed completion must still be abortable');
});

test('withdraws the exact copied versions when a later file fails verification', async () => {
  const first = encoder.encode('first');
  const second = encoder.encode('second');
  const removed: Array<{ key: string; versionId: string }> = [];
  const deleted: string[] = [];
  let copies = 0;
  const store: SiteObjectStorePort = {
    get: async () => null,
    head: async () => null,
    put: async () => {},
    list: async () => [],
    delete: async (key) => { deleted.push(key); },
    copyPinned: async () => {
      copies += 1;
      return { versionId: `v-dest-${copies}` };
    },
    deleteVersion: async (key, versionId) => { removed.push({ key, versionId }); },
    openPinned: async (key) => ({
      contentType: 'text/html',
      size: 5,
      // The second destination does not match the staging digest.
      stream: (async function* () {
        yield key.endsWith('index.html') ? encoder.encode('first') : encoder.encode('other');
      })(),
    }),
  };
  const pages = createPageStore(store, { prefix: 'preprod' });
  const page = {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Page',
    createdAt: '2026-12-05T10:00:00.000Z',
    ownerIss: 'https://auth.test',
    ownerSub: 'user-1',
    ownerEmail: 'user@example.com',
    ownerName: 'User One',
    releaseId: '22222222-2222-4222-8222-222222222222',
    files: [{ path: 'index.html', mime: 'text/html', size: 5 },
      { path: 'second.html', mime: 'text/html', size: 5 }],
  };
  const files = [
    { path: 'index.html', mime: 'text/html', size: 5, staged: {
      key: 'staging/index.html', versionId: 'v-stage-1', sha256: sha(first), byteLength: 5 } },
    { path: 'second.html', mime: 'text/html', size: 5, staged: {
      key: 'staging/second.html', versionId: 'v-stage-2', sha256: sha(second), byteLength: 5 } },
  ];
  await assert.rejects(() => pages.publishPage(page, files), /does not match its staged digest/);
  assert.deepEqual(removed, [
    { key: 'preprod/pages/11111111-1111-4111-8111-111111111111/releases/22222222-2222-4222-8222-222222222222/files/index.html',
      versionId: 'v-dest-1' },
    { key: 'preprod/pages/11111111-1111-4111-8111-111111111111/releases/22222222-2222-4222-8222-222222222222/files/second.html',
      versionId: 'v-dest-2' },
  ]);
  assert.deepEqual(deleted, [], 'a key delete would only mark the key and hide earlier versions');
});

test('deletes exactly one version and refuses a blank one', async () => {
  const requested: string[] = [];
  const fetchFn: FetchFn = async (input) => {
    requested.push(String(input));
    return new Response(null, { status: 204 });
  };
  const store = createSiteStore(CONFIG(fetchFn));
  await store.deleteVersion!('preprod/release/a', 'v-7');
  assert.match(requested[0] ?? '', /versionId=v-7/);
  await assert.rejects(() => store.deleteVersion!('preprod/release/a', ''), /version identity is required/);
});

test('requires the copy answer itself to name the destination version', async () => {
  // M14: a HEAD fallback names whatever version the key carries when it runs.
  // The copy answer is the only identity bound to this operation.
  const calls: string[] = [];
  const fetchFn: FetchFn = async (_input) => {
    calls.push('request');
    return new Response('<CopyObjectResult/>', { status: 200,
      headers: { 'content-type': 'application/xml' } });
  };
  const store = createSiteStore(CONFIG(fetchFn));
  await assert.rejects(
    () => store.copyPinned!({ sourceKey: 'staging/a', sourceVersionId: 'v1', destKey: 'release/a' }),
    /names no version/,
  );
  // One request: the source copy. No HEAD, no second read of the key.
  assert.equal(calls.length, 1, 'a HEAD read the key to attribute a version');
});

test('refuses a copy whose answer stops before its result document ends', async () => {
  // N3: a 200 whose body is cut proves nothing about the operation. The
  // bounded head must carry the complete result document.
  const fetchFn: FetchFn = async () => new Response('<CopyObjectResult><ETag>"e1"</ETag>', {
    status: 200, headers: { 'x-amz-version-id': 'v-dest', 'content-type': 'application/xml' },
  });
  const store = createSiteStore(CONFIG(fetchFn));
  await assert.rejects(
    () => store.copyPinned!({ sourceKey: 'staging/a', sourceVersionId: 'v1', destKey: 'release/a' }),
    /no complete <CopyObjectResult>/,
  );
});

test('keeps the inspection bound hard whatever the answer size', async () => {
  // N3: the reader may not exceed its bound by a chunk, so a result document
  // that only closes past the bound is refused instead of being "found".
  const padding = 'x'.repeat(64 * 1024);
  const fetchFn: FetchFn = async () => new Response(`<CopyObjectResult>${padding}</CopyObjectResult>`, {
    status: 200, headers: { 'x-amz-version-id': 'v-dest', 'content-type': 'application/xml' },
  });
  const store = createSiteStore(CONFIG(fetchFn));
  await assert.rejects(
    () => store.copyPinned!({ sourceKey: 'staging/a', sourceVersionId: 'v1', destKey: 'release/a' }),
    /no complete <CopyObjectResult> document within its bound/,
  );
});

test('refuses a completion whose answer stops before its result document ends', async () => {
  // N3: the same rule for a multipart completion.
  const fetchFn: FetchFn = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'POST' && url.includes('uploads')) {
      return xml('<InitiateMultipartUploadResult><UploadId>u-1</UploadId></InitiateMultipartUploadResult>');
    }
    if (method === 'PUT') return new Response('', { status: 200, headers: { etag: '"e1"' } });
    if (method === 'POST' && url.includes('uploadId=u-1')) {
      return xml('<CompleteMultipartUploadResult><Location>x</Location>');
    }
    return new Response('', { status: 200 });
  };
  const staging = createS3StagingPort(CONFIG(fetchFn));
  const session = await staging.open({ key: 'staging/a', contentType: 'text/html' });
  await session.append(encoder.encode('hi'));
  await assert.rejects(() => session.commit(), /no complete <CompleteMultipartUploadResult>/);
});

/** A store double whose `put` succeeds only for the keys the test allows. */
function committingStore(allowed: (key: string) => boolean) {
  const removed: Array<{ key: string; versionId: string }> = [];
  const putKeys: string[] = [];
  let copies = 0;
  const store: SiteObjectStorePort = {
    get: async () => null,
    head: async () => null,
    put: async (key) => {
      putKeys.push(key);
      if (!allowed(key)) throw new Error(`put refused for ${key}`);
    },
    list: async () => [],
    delete: async () => {},
    copyPinned: async () => { copies += 1; return { versionId: `v-dest-${copies}` }; },
    deleteVersion: async (key, versionId) => { removed.push({ key, versionId }); },
    openPinned: async () => ({ contentType: 'text/html', size: 5,
      stream: (async function* () { yield encoder.encode('first'); })() }),
  };
  return { store, removed, putKeys };
}

const PUBLISH_PAGE = {
  id: '11111111-1111-4111-8111-111111111111',
  title: 'Page',
  createdAt: '2026-12-05T10:00:00.000Z',
  ownerIss: 'https://auth.test',
  ownerSub: 'user-1',
  ownerEmail: 'user@example.com',
  ownerName: 'User One',
  releaseId: '22222222-2222-4222-8222-222222222222',
  files: [{ path: 'index.html', mime: 'text/html', size: 5 }],
};

const PUBLISH_FILES = [{
  path: 'index.html', mime: 'text/html', size: 5,
  staged: { key: 'staging/index.html', versionId: 'v-stage-1',
    sha256: sha(encoder.encode('first')), byteLength: 5 },
}];

test('withdraws the copied versions when the metadata commit fails', async () => {
  // M12: nothing references the copies until meta.json is committed, so a
  // failed commit leaves them unreachable — and must withdraw them.
  const { store, removed } = committingStore((key) => !key.endsWith('/meta.json'));
  const pages = createPageStore(store, { prefix: 'preprod' });
  await assert.rejects(() => pages.publishPage(PUBLISH_PAGE, PUBLISH_FILES), /put refused/);
  assert.deepEqual(removed, [{ key: 'preprod/pages/11111111-1111-4111-8111-111111111111/releases/' +
    '22222222-2222-4222-8222-222222222222/files/index.html', versionId: 'v-dest-1' }]);
});

test('keeps the copied versions once the release metadata references them', async () => {
  // M12: after meta.json the release does reference the copies. A failure of
  // the owner index must not withdraw bytes the page now points at.
  const { store, removed, putKeys } = committingStore((key) => !key.endsWith('.json') ||
    key.endsWith('/meta.json'));
  const pages = createPageStore(store, { prefix: 'preprod' });
  await assert.rejects(() => pages.publishPage(PUBLISH_PAGE, PUBLISH_FILES), /put refused/);
  assert.deepEqual(removed, [], 'a committed release lost the versions it references');
  assert.ok(putKeys.some((key) => key.endsWith('/meta.json')));
});
