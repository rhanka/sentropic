import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createS3VersionedBlobStore } from '@sentropic/artifacts/adapters/s3-versioned';
import { createHmacGrantSigner } from '@sentropic/artifacts/content/grants';
import { createContentHandler, type ContentHandlerDeps, type ContentResponse } from '@sentropic/artifacts/content/handler';
import { GRANT_COOKIE_NAME } from '@sentropic/artifacts/content/headers';
import { pinnedIconBytes } from '../server/v1/reader.ts';

// M3 — the v1 reader answers its favicon from one bounded, version-pinned
// prefix read. Every rejected answer closes the pinned stream: a reader that
// only consumes the answers it serves would leave the S3 response (and its
// socket) open on every unpinned, oversized or malformed read.

const ICON_CAP = 256 * 1024;
const SVG = Buffer.from('<svg>icon</svg>');

type Probe = { next: number; returned: number; closed: boolean; served: number };

/** A pinned body that records what the reader did with it. */
function body(chunks: Uint8Array[]): { stream: AsyncIterable<Uint8Array>; probe: Probe } {
  const probe: Probe = { next: 0, returned: 0, closed: false, served: 0 };
  const stream: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          probe.next += 1;
          if (index >= chunks.length) {
            probe.closed = true;
            return { done: true, value: undefined };
          }
          const value = chunks[index];
          index += 1;
          probe.served += value.byteLength;
          return { done: false, value };
        },
        async return() {
          probe.returned += 1;
          probe.closed = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { stream, probe };
}

const prefixAnswer = (contentRange: string, chunks: Uint8Array[]): { answer: ContentResponse; probe: Probe } => {
  const { stream, probe } = body(chunks);
  return { answer: { status: 206, headers: { 'content-range': contentRange }, stream }, probe };
};

test('serves the pinned icon from one bounded prefix read and closes it', async () => {
  const { stream, probe } = body([SVG]);
  const open = pinnedIconBytes(async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${SVG.length - 1}/${SVG.length}` }, stream,
  }));
  const bytes = await open('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.deepEqual(Buffer.from(bytes ?? new Uint8Array()), SVG);
  assert.equal(probe.closed, true, 'the consumed stream is closed');
  assert.equal(probe.next, 1, 'the verified prefix is read once, never a byte past it');
});

test('closes the read when a release file has no bytes', async () => {
  const { answer, probe } = prefixAnswer('bytes 0-0/0', []);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null);
  assert.equal(probe.returned, 1, 'an empty pinned file still closes its body');
  assert.equal(probe.served, 0);
});

test('closes an oversized icon read instead of leaving the pinned stream open', async () => {
  const big = Buffer.alloc(ICON_CAP + 1, 0x61);
  const { answer, probe } = prefixAnswer(`bytes 0-${ICON_CAP - 1}/${big.length}`, [big.subarray(0, ICON_CAP)]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'an icon larger than the cap is never served');
  assert.equal(probe.returned, 1, 'the opened range is closed, not abandoned');
});

test('closes the read when storage answers the whole object', async () => {
  const { stream, probe } = body([SVG]);
  const bytes = await pinnedIconBytes(async () => ({
    status: 200, headers: { 'content-length': String(SVG.length) }, bytes: SVG, stream,
  }))('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'a whole-object answer is never a pinned prefix');
  assert.equal(probe.returned, 1, 'the whole-object body is closed');
  assert.equal(probe.served, 0);
});

test('closes the read when Content-Range does not name the requested prefix', async () => {
  const { answer, probe } = prefixAnswer(`bytes 1-${SVG.length}/${SVG.length}`, [SVG.subarray(1)]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null);
  assert.equal(probe.returned, 1);
});

test('never serves a body shorter than the verified prefix', async () => {
  const short = SVG.subarray(0, 4);
  const { answer, probe } = prefixAnswer(`bytes 0-${SVG.length - 1}/${SVG.length}`, [short]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'a short read never becomes an icon');
  assert.equal(probe.closed, true);
});

function storageBackedIcon(referenceDigest?: string) {
  const artifactId = '11111111-1111-4111-8111-111111111111';
  const releaseId = '22222222-2222-4222-8222-222222222222';
  const baseDomain = 'content.example.test';
  const scope = 'pages-preprod';
  const size = ICON_CAP + 1;
  const digest = createHash('sha256').update(Buffer.alloc(size, 0x61)).digest('hex');
  const seen = { requests: 0, pulls: 0, cancels: 0 };
  const versions = createS3VersionedBlobStore({ bucket: 'pages', client: {
    async send(command: { input: unknown }) {
      seen.requests++;
      assert.deepEqual(command.input, {
        Bucket: 'pages', Key: `artifacts/${scope}/blobs/sha256/${digest}`, VersionId: 'v1', Range: `bytes=0-${ICON_CAP - 1}`,
      });
      return {
        $metadata: { httpStatusCode: 206 }, ContentLength: ICON_CAP, ContentRange: `bytes 0-${ICON_CAP - 1}/${size}`,
        Body: new ReadableStream<Uint8Array>({
          pull(controller) { seen.pulls++; controller.enqueue(new Uint8Array(ICON_CAP)); },
          cancel() { seen.cancels++; },
        }, { highWaterMark: 0 }),
      };
    },
  } as never });
  const manifest = JSON.stringify({ files: [{ path: 'favicon.svg', digest, size, mimeType: 'image/svg+xml' }] });
  const grants = createHmacGrantSigner({ secret: Buffer.alloc(32, 1) });
  const token = grants.issue({ subjectId: 'reader', artifactId, releaseId });
  const handler = createContentHandler({
    versions, grants, baseDomain,
    references: { read: async () => ({ releaseId, refs: { 'favicon.svg': {
      versionId: 'v1', sha256: `sha256:${referenceDigest ?? digest}`, byteLength: size,
    } } }) },
    acls: { getArtifactAcl: async () => ({ storageScopeId: scope }) } as unknown as ContentHandlerDeps['acls'],
    lifecycle: { stateOf: async () => 'active', canRead: () => true } as unknown as ContentHandlerDeps['lifecycle'],
    publication: { getCurrent: async () => ({ releaseId, manifest }),
      getRelease: async () => undefined } as unknown as ContentHandlerDeps['publication'],
    blobs: { getBlob: async () => assert.fail('unexpected whole-blob read') } as unknown as ContentHandlerDeps['blobs'],
    tickets: {} as ContentHandlerDeps['tickets'],
  });
  return { seen, read: (_path: string, range: string) => handler.handle({
    method: 'GET', host: `${artifactId}.${baseDomain}`, path: '/favicon.svg', cookie: `${GRANT_COOKIE_NAME}=${token}`, range,
  }) };
}

test('rejecting an oversized icon cancels the real adapter body before any pull', async () => {
  const { read, seen } = storageBackedIcon();
  assert.equal(await pinnedIconBytes(read)('favicon.svg', { cap: ICON_CAP, truncate: false }), null);
  assert.deepEqual(seen, { requests: 1, pulls: 0, cancels: 1 });
});

test('refuses a same-size sidecar with a different digest before opening storage', async () => {
  const { read, seen } = storageBackedIcon('0'.repeat(64));
  assert.equal((await read('favicon.svg', `bytes=0-${ICON_CAP - 1}`)).status, 404);
  assert.deepEqual(seen, { requests: 0, pulls: 0, cancels: 0 });
});
