import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { createReleaseReader, type FetchFn, type S3StoreConfig } from '../server/adapters/s3.ts';
import type { PageMetadata } from '../server/ports.ts';
import { createRawRouter } from '../server/router.ts';

// M1 — a ranged pinned read is only trusted when storage answers a partial
// response whose Content-Range matches the bytes that were asked for. Any
// other answer (a 200 that silently ignored Range, a different span, a total
// that cannot contain the span) is refused instead of being served as if it
// were the requested range.

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
const RAW_SITE = 'https://page.example.test';
const BODY = Buffer.from('0123456789');
const STORE = {
  endpoint: 'https://s3.test', region: 'bhs', bucket: 'bucket', prefix: 'preprod',
  accessKey: 'reader', secretKey: 'reader-secret',
} as const;

type Seen = { versionId: string | null; range: string | null };

function readerFor(answer: (seen: Seen) => Response) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
    const headers = new Headers(init?.headers);
    const call: Seen = { versionId: url.searchParams.get('versionId'), range: headers.get('range') };
    seen.push(call);
    return answer(call);
  }) as FetchFn;
  const reader = createReleaseReader({ ...STORE, fetchFn } satisfies S3StoreConfig);
  return { reader, seen };
}

test('refuses a ranged read that storage answered as a whole object', async () => {
  const { reader, seen } = readerFor(() => new Response(BODY, {
    status: 200, headers: { 'content-type': 'text/html', 'content-length': String(BODY.length) },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 0, endInclusive: 4 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
  // The range was really requested: the refusal is about the answer, not the request.
  assert.deepEqual(seen, [{ versionId: 'v1', range: 'bytes=0-4' }]);
});

test('refuses a Content-Range that does not match the requested span', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': `bytes 0-4/${BODY.length}` },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 2, endInclusive: 6 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a Content-Range whose total cannot contain the span', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': 'bytes 0-4/4' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 0, endInclusive: 4 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a Content-Range that is missing or unparseable', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': 'bytes 0-4/*' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 0, endInclusive: 4 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a whole-version read that storage answered as a partial response', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': `bytes 0-4/${BODY.length}` },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1' }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('serves a verified range with the total length from Content-Range', async () => {
  const { reader, seen } = readerFor(() => new Response(BODY.subarray(2, 7), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': `bytes 2-6/${BODY.length}` },
  }));
  const file = await reader.openFile(PAGE, RELEASE, 'index.html',
    { versionId: 'v1', range: { start: 2, endInclusive: 6 } });
  assert.ok(file);
  assert.deepEqual([file.size, file.versionId, file.contentType], [BODY.length, 'v1', 'text/html']);
  assert.deepEqual(seen, [{ versionId: 'v1', range: 'bytes=2-6' }]);
  const chunks: Uint8Array[] = [];
  for await (const chunk of file.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), BODY.subarray(2, 7));
});

test('serves a whole pinned version from its content length', async () => {
  const { reader, seen } = readerFor(() => new Response(BODY, {
    status: 200, headers: { 'content-type': 'text/html', 'content-length': String(BODY.length) },
  }));
  const file = await reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v7' });
  assert.ok(file);
  assert.deepEqual([file.size, file.versionId], [BODY.length, 'v7']);
  assert.deepEqual(seen, [{ versionId: 'v7', range: null }]);
});

test('refuses a whole-version read whose response carries no content length', async () => {
  const { reader } = readerFor(() => new Response(BODY, {
    status: 200, headers: { 'content-type': 'text/html' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1' }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a whole-version read whose content length is blank', async () => {
  const { reader } = readerFor(() => new Response(BODY, {
    status: 200, headers: { 'content-type': 'text/html', 'content-length': '' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1' }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a Content-Range whose lengths are not safe integers', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': 'bytes 0-4/99999999999999999999' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 0, endInclusive: 4 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('refuses a partial response whose content length disagrees with the requested span', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(2, 7), {
    status: 206,
    headers: { 'content-type': 'text/html', 'content-range': `bytes 2-6/${BODY.length}`, 'content-length': '2' },
  }));
  await assert.rejects(
    reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1', range: { start: 2, endInclusive: 6 } }),
    (error: Error & { code?: string }) => error.code === 'pinned_range_unverified',
  );
});

test('never streams past the requested span', async () => {
  // A broken upstream answers the requested span but streams extra bytes after it.
  const { reader } = readerFor(() => new Response(Buffer.concat([BODY.subarray(2, 7), Buffer.from('EXTRA')]), {
    status: 206, headers: { 'content-type': 'text/html', 'content-range': `bytes 2-6/${BODY.length}` },
  }));
  const file = await reader.openFile(PAGE, RELEASE, 'index.html',
    { versionId: 'v1', range: { start: 2, endInclusive: 6 } });
  assert.ok(file);
  const chunks: Uint8Array[] = [];
  for await (const chunk of file.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from('23456'));
});

for (const length of ['', '5e0', '9007199254740992']) {
  test(`refuses malformed partial Content-Length ${JSON.stringify(length)}`, async () => {
    const { reader } = readerFor(() => new Response(BODY.subarray(0, 5), {
      status: 206, headers: { 'content-range': 'bytes 0-4/10', 'content-length': length },
    }));
    await assert.rejects(reader.openFile(PAGE, RELEASE, 'index.html', {
      versionId: 'v1', range: { start: 0, endInclusive: 4 },
    }), { code: 'pinned_range_unverified' });
  });
}

test('errors if a verified five-byte range ends after three bytes', async () => {
  const { reader } = readerFor(() => new Response(BODY.subarray(0, 3), {
    status: 206, headers: { 'content-range': 'bytes 0-4/10', 'content-length': '5' },
  }));
  const file = await reader.openFile(PAGE, RELEASE, 'index.html', {
    versionId: 'v1', range: { start: 0, endInclusive: 4 },
  });
  assert.ok(file);
  const iterator = file.stream[Symbol.asyncIterator]();
  assert.deepEqual(Buffer.from((await iterator.next()).value), BODY.subarray(0, 3));
  await assert.rejects(iterator.next(), { code: 'pinned_range_incomplete' });
});

test('returning an unopened release body cancels the upstream response', async () => {
  const seen = { pulls: 0, cancels: 0 };
  const source = new ReadableStream<Uint8Array>({
    pull() { seen.pulls++; },
    cancel() { seen.cancels++; },
  }, { highWaterMark: 0 });
  const { reader } = readerFor(() => new Response(source, { headers: { 'content-length': '5' } }));
  const file = await reader.openFile(PAGE, RELEASE, 'index.html', { versionId: 'v1' });
  assert.ok(file);
  await file.stream[Symbol.asyncIterator]().return?.();
  assert.deepEqual(seen, { pulls: 0, cancels: 1 });
});

test('the raw host answers an unsatisfiable range with 416 and reads nothing', async () => {
  const asked: Array<{ versionId: string; range?: { start: number; endInclusive: number } }> = [];
  const route = createRawRouter(RAW_SITE, {
    commentsEnabled: false, log: () => undefined, readOnly: true,
    currentReleaseId: async () => RELEASE,
    page: async () => ({ id: PAGE, releaseId: RELEASE, files: [
      { path: 'index.html', mime: 'text/html', size: BODY.length, versionId: 'v1' },
    ] }) as unknown as PageMetadata,
    verifier: { verifyGrant: () => ({ releaseId: RELEASE, accessGrantId: 'access-1' }) } as never,
    access: { hasReaderGrant: async () => true } as never,
    reader: {
      async openFile(_id: string, _release: string, _path: string, input: { versionId: string;
        range?: { start: number; endInclusive: number } }) {
        asked.push({ versionId: input.versionId, ...(input.range === undefined ? {} : { range: input.range }) });
        return null;
      },
    } as never,
  });
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: '__Host-artifacts_grant=grant', range: `bytes=${BODY.length}-` };
  req.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const response = await route({ req, target: '/index.html', path: '/index.html', origin: RAW_SITE }, PAGE);
  assert.equal(response.status, 416);
  assert.equal(response.headers.get('content-range'), `bytes */${BODY.length}`);
  assert.deepEqual(asked, [], 'an unsatisfiable range never reaches storage');
});
