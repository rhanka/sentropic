import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createReleaseReader, createSiteStore, type FetchFn } from '../server/adapters/s3.ts';

// M3 — the Pages S3 adapter becomes version-aware: a publication captures the
// immutable version identity and verifies the exact stored bytes, and raw
// reads pin that version (with a bounded Range) instead of the latest object.

const ENDPOINT = 'https://s3.test';
const BUCKET = 'bucket';
const PREFIX = 'preprod';
const encoder = new TextEncoder();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

type Seen = { op: string; key: string; versionId: string | null; range: string | null };

/** Versioned S3 double: keeps history per key and routes VersionId + Range. */
function versionedS3(options: { served?: Map<string, string>; versions?: boolean } = {}) {
  const history = new Map<string, Array<{ versionId: string; text: string }>>();
  const seen: Seen[] = [];
  const fail = (name: string, status: number): Response => new Response(name, { status });
  const fetchFn = (async (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const key = url.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
    const method = (init?.method ?? 'GET').toUpperCase();
    const versionId = url.searchParams.get('versionId');
    const range = new Headers(init?.headers).get('range');
    seen.push({ op: method, key, versionId, range });
    if (method === 'PUT') {
      const body = new TextDecoder().decode(init?.body as Uint8Array);
      const versions = history.get(key) ?? [];
      const next = `v${versions.length + 1}`;
      history.set(key, [...versions, { versionId: next, text: body }]);
      return new Response(null, { status: 200, headers: options.versions === false ? {} : { 'x-amz-version-id': next } });
    }
    if (method === 'GET' || method === 'HEAD') {
      const versions = history.get(key) ?? [];
      const found = versionId === null ? versions.at(-1) : versions.find((entry) => entry.versionId === versionId);
      if (!found) return fail('NoSuchVersion', 404);
      const text = options.served?.get(found.versionId) ?? found.text;
      const full = encoder.encode(text);
      const match = range === null ? null : /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1] ?? 0);
      const end = match === null ? full.byteLength - 1 : Number(match[2]);
      const bytes = full.subarray(start, end + 1);
      // A real store answers a satisfiable Range with 206, never a whole 200.
      return new Response(method === 'HEAD' ? null : bytes, { status: match === null ? 200 : 206,
        headers: { 'content-type': 'text/html', 'content-length': String(bytes.byteLength),
          ...(match === null ? {} : { 'content-range': `bytes ${start}-${end}/${full.byteLength}` }),
          ...(versionId === null ? {} : { 'x-amz-version-id': found.versionId }) } });
    }
    return fail('NotImplemented', 501);
  }) as FetchFn;
  return { fetchFn, history, seen };
}

const siteStore = (fetchFn: FetchFn) => createSiteStore({ endpoint: ENDPOINT, region: 'r', bucket: BUCKET,
  prefix: PREFIX, accessKey: 'W', secretKey: 's', fetchFn, retry: { sleep: async () => {} } });

const readAll = async (source: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks);
};

test('putPinned captures the version and verifies the exact stored bytes', async () => {
  const s3 = versionedS3();
  const key = `${PREFIX}/pages/p1/releases/r1/files/index.html`;
  const ref = await siteStore(s3.fetchFn).putPinned(key, { contentType: 'text/html', bytes: encoder.encode('<p>ok</p>') });
  assert.deepEqual(ref, { versionId: 'v1', sha256: `sha256:${sha('<p>ok</p>')}`, byteLength: 9 });
  assert.deepEqual(s3.seen.filter((entry) => entry.op === 'GET'),
    [{ op: 'GET', key, versionId: 'v1', range: null }]);
});

test('putPinned refuses a publication whose stored bytes changed', async () => {
  const s3 = versionedS3({ served: new Map([['v1', '<p>tampered</p>']]) });
  await assert.rejects(
    () => siteStore(s3.fetchFn).putPinned(`${PREFIX}/pages/p1/releases/r1/files/index.html`,
      { contentType: 'text/html', bytes: encoder.encode('<p>ok</p>') }),
    /digest/,
  );
});

test('putPinned refuses to publish without a version identity', async () => {
  const s3 = versionedS3({ versions: false });
  await assert.rejects(
    () => siteStore(s3.fetchFn).putPinned(`${PREFIX}/pages/p1/releases/r1/files/index.html`,
      { contentType: 'text/html', bytes: encoder.encode('<p>ok</p>') }),
    /version/i,
  );
});

test('openFile pins the version and bounds a range read to the requested bytes', async () => {
  const s3 = versionedS3();
  const reader = createReleaseReader({ endpoint: ENDPOINT, region: 'r', bucket: BUCKET, prefix: PREFIX,
    accessKey: 'R', secretKey: 's', fetchFn: s3.fetchFn, retry: { sleep: async () => {} } });
  const key = `${PREFIX}/pages/p2/releases/r2/files/app.js`;
  await siteStore(s3.fetchFn).putPinned(key, { contentType: 'text/javascript',
    bytes: encoder.encode('0123456789') });
  s3.seen.length = 0;
  const file = await reader.openFile('p2', 'r2', 'app.js', { versionId: 'v1', range: { start: 3, endInclusive: 6 } });
  assert.equal(file?.versionId, 'v1');
  assert.equal(file?.size, 10);
  assert.equal((await readAll(file!.stream)).toString(), '3456');
  assert.deepEqual(s3.seen, [{ op: 'GET', key, versionId: 'v1', range: 'bytes=3-6' }]);
});

test('openFile fails closed when the pinned version is gone', async () => {
  const s3 = versionedS3();
  const reader = createReleaseReader({ endpoint: ENDPOINT, region: 'r', bucket: BUCKET, prefix: PREFIX,
    accessKey: 'R', secretKey: 's', fetchFn: s3.fetchFn, retry: { sleep: async () => {} } });
  await assert.rejects(() => reader.openFile('p3', 'r3', 'page.html', { versionId: 'v9' }), /pinned version/i);
  await assert.rejects(() => reader.openFile('p3', 'r3', 'page.html', { versionId: '' }), /version/i);
});

test('openFile splits large version chunks within the streaming budget', async () => {
  const s3 = versionedS3();
  const reader = createReleaseReader({ endpoint: ENDPOINT, region: 'r', bucket: BUCKET, prefix: PREFIX,
    accessKey: 'R', secretKey: 's', fetchFn: s3.fetchFn, retry: { sleep: async () => {} } });
  const text = 'x'.repeat(200 * 1024);
  await siteStore(s3.fetchFn).putPinned(`${PREFIX}/pages/p4/releases/r4/files/big.html`,
    { contentType: 'text/html', bytes: encoder.encode(text) });
  const file = await reader.openFile('p4', 'r4', 'big.html', { versionId: 'v1' });
  const sizes: number[] = [];
  for await (const chunk of file!.stream) sizes.push(chunk.byteLength);
  assert.ok(Math.max(...sizes) <= 64 * 1024, `max chunk ${Math.max(...sizes)}`);
  assert.equal(sizes.reduce((sum, size) => sum + size, 0), Buffer.byteLength(text));
});
