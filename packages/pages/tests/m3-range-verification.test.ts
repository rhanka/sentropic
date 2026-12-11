import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createReleaseReader, type FetchFn, type S3StoreConfig } from '../server/adapters/s3.ts';

// M1 — a ranged pinned read is only trusted when storage answers a partial
// response whose Content-Range matches the bytes that were asked for. Any
// other answer (a 200 that silently ignored Range, a different span, a total
// that cannot contain the span) is refused instead of being served as if it
// were the requested range.

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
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
