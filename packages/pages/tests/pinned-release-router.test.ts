import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { createRawRouter } from '../server/router.ts';
import type { PageMetadata, ReleaseFileStream } from '../server/ports.ts';

// M3 — the raw route serves releases through the pinned, single-pass reader:
// the whole-object `getFile` capability is never called, an unpinned or
// missing version fails closed, ranges stay bounded and consent/grant checks
// still run first.

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
const SITE = 'https://page.example.test';
const HTML = Buffer.from('<!doctype html><html><head></head><body>pinned</body></html>');

type Calls = { open: Array<{ path: string; versionId: string; range?: { start: number; endInclusive: number } }>;
  whole: number };

function fixture(options: { versionId?: string | null; missing?: boolean; granted?: boolean;
  consent?: boolean } = {}) {
  const calls: Calls = { open: [], whole: 0 };
  const page = { id: PAGE, releaseId: RELEASE, files: [{ path: 'index.html', mime: 'text/html',
    size: HTML.length, ...(options.versionId === null ? {} : { versionId: options.versionId ?? 'v1' }) }] };
  const route = createRawRouter(SITE, {
    commentsEnabled: false, log: () => undefined, readOnly: true,
    currentReleaseId: async () => RELEASE,
    page: async () => page as unknown as PageMetadata,
    verifier: { verifyGrant: (token: string) => token === 'grant' && options.granted !== false
      ? { releaseId: RELEASE, accessGrantId: 'access-1' } : null } as never,
    access: { hasReaderGrant: async () => options.consent !== false } as never,
    reader: {
      getFile: async () => { calls.whole += 1; return { contentType: 'text/html', bytes: HTML }; },
      openFile: async (_id: string, _release: string, path: string, input: { versionId: string;
        range?: { start: number; endInclusive: number } }): Promise<ReleaseFileStream | null> => {
        calls.open.push({ path, versionId: input.versionId, ...(input.range === undefined ? {} : { range: input.range }) });
        if (options.missing === true) throw Object.assign(new Error('pinned version missing'), { code: 'pinned_version_missing' });
        const bytes = input.range === undefined ? HTML : HTML.subarray(input.range.start, input.range.endInclusive + 1);
        return { contentType: 'text/html', size: HTML.length, versionId: input.versionId,
          stream: (async function* () { yield bytes; })() };
      },
    } as never,
  });
  const get = (path = '/index.html', extra: { cookie?: string | null; range?: string; method?: string } = {}) => {
    const req = new IncomingMessage(new Socket());
    req.method = extra.method ?? 'GET';
    const cookie = extra.cookie === undefined ? '__Host-artifacts_grant=grant' : extra.cookie;
    req.headers = { ...(cookie === null ? {} : { cookie }), ...(extra.range === undefined ? {} : { range: extra.range }) };
    req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
    return route({ req, target: path, path, origin: SITE }, PAGE);
  };
  return { get, calls };
}

test('serves the pinned version without ever reading a whole object', async () => {
  const { get, calls } = fixture();
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), HTML.toString());
  assert.deepEqual(calls.open, [{ path: 'index.html', versionId: 'v1' }]);
  assert.equal(calls.whole, 0);
});

test('fails closed when the release pins no version or the version is gone', async () => {
  const unpinned = fixture({ versionId: null });
  assert.equal((await unpinned.get()).status, 404);
  assert.equal(unpinned.calls.whole, 0);
  assert.deepEqual(unpinned.calls.open, []);

  const missing = fixture({ missing: true });
  assert.equal((await missing.get()).status, 404);
  assert.equal(missing.calls.whole, 0);
});

test('keeps range reads bounded and answers 206 with the verified size', async () => {
  const { get, calls } = fixture();
  const response = await get('/index.html', { range: 'bytes=5-9' });
  assert.equal(response.status, 206);
  assert.deepEqual(calls.open, [{ path: 'index.html', versionId: 'v1', range: { start: 5, endInclusive: 9 } }]);
  assert.equal(response.headers.get('content-range'), `bytes 5-9/${HTML.length}`);
  assert.equal(await response.text(), HTML.subarray(5, 10).toString());
});

test('keeps grant and consent checks ahead of any read', async () => {
  for (const options of [{ granted: false }, { consent: false }] as const) {
    const { get, calls } = fixture(options);
    assert.equal((await get()).status, 404);
    assert.deepEqual(calls.open, []);
    assert.equal(calls.whole, 0);
  }
  const unauthenticated = fixture();
  assert.equal((await unauthenticated.get('/index.html', { cookie: null })).status, 404);
  assert.deepEqual(unauthenticated.calls.open, []);
});

test('answers HEAD with the pinned headers and no body', async () => {
  const { get } = fixture();
  const response = await get('/index.html', { method: 'HEAD' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-length'), String(HTML.length));
  assert.equal(response.body, null);
});
