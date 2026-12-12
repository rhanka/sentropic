/**
 * M3 — versioned S3 blob adapter (design r2 §4.1/§4.3).
 *
 * The adapter is the only place that touches immutable object versions: it
 * captures the VersionId of every upload, verifies the exact destination
 * version's SHA-256 and length by one streaming read-back before the release
 * may reference it, and serves pinned versions through range-bounded reads.
 * A missing version is an integrity failure, never a reason to serve the
 * latest object.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';
import { createS3VersionedBlobStore } from '../src/adapters/s3-versioned.js';
import { PublicationDigestMismatchError, PinnedVersionMissingError } from '../src/content/versioned-ref.js';

const BUCKET = 'bucket';
const keyFor = (text: string) => `artifacts/scope-1/blobs/sha256/${createHash('sha256').update(text).digest('hex')}`;
const readAll = async (source: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

/** Minimal versioned S3 double: real VersionIds, real range/version routing. */
function fakeS3(options: { nullVersion?: boolean; chunkInto?: number } = {}) {
  const objects = new Map<string, Array<{ versionId: string; bytes: Uint8Array }>>();
  const requests: Array<{ op: string; key: string; versionId?: string; range?: string }> = [];
  let served = 0;
  const fail = (name: string): never => { throw Object.assign(new Error(name), { name }); };
  const latest = (key: string) => objects.get(key)?.at(-1);
  const client = {
    async send(command: unknown) {
      const input = (command as { input: Record<string, unknown> }).input;
      const key = String(input.Key);
      if (command instanceof PutObjectCommand) {
        requests.push({ op: 'put', key });
        if (input.IfNoneMatch === '*' && objects.has(key)) fail('PreconditionFailed');
        const versionId = options.nullVersion === true ? 'null' : `v${(objects.get(key)?.length ?? 0) + 1}`;
        objects.set(key, [...(objects.get(key) ?? []), { versionId, bytes: new Uint8Array(input.Body as Uint8Array) }]);
        return { VersionId: versionId };
      }
      if (command instanceof HeadObjectCommand) {
        requests.push({ op: 'head', key, versionId: input.VersionId as string | undefined });
        const found = input.VersionId === undefined ? latest(key) : objects.get(key)?.find((v) => v.versionId === input.VersionId);
        if (!found) fail('NoSuchVersion');
        return { VersionId: options.nullVersion === true ? 'null' : found.versionId, ContentLength: found.bytes.byteLength };
      }
      if (command instanceof GetObjectCommand) {
        requests.push({ op: 'get', key, versionId: input.VersionId as string | undefined, range: input.Range as string | undefined });
        if (input.VersionId === undefined) fail('PinnedRequestMissingVersion');
        const found = objects.get(key)?.find((v) => v.versionId === input.VersionId);
        if (!found) fail('NoSuchVersion');
        let bytes = found.bytes;
        const range = input.Range as string | undefined;
        if (range !== undefined) {
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
          bytes = bytes.subarray(Number(start), Number(end) + 1);
        }
        served += bytes.byteLength;
        const size = options.chunkInto ?? 4;
        return { Body: (async function* () { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); })(), ContentLength: bytes.byteLength };
      }
      return fail('NotImplemented');
    },
  };
  return { client, objects, requests, servedBytes: () => served, overwrite: (key: string, text: string) => {
    const versionId = `v${(objects.get(key)?.length ?? 0) + 1}`;
    objects.set(key, [...(objects.get(key) ?? []), { versionId, bytes: new TextEncoder().encode(text) }]);
  } };
}

describe('createS3VersionedBlobStore', () => {
  it('captures the version and verifies the exact uploaded bytes', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('hello'), new TextEncoder().encode('hello'));
    expect(ref).toEqual({ key: keyFor('hello'), versionId: 'v1',
      sha256: `sha256:${createHash('sha256').update('hello').digest('hex')}`, byteLength: 5 });
    expect(s3.requests.filter((request) => request.op === 'get')).toEqual([
      { op: 'get', key: keyFor('hello'), versionId: 'v1', range: undefined },
    ]);
  });

  it('rejects a publication whose stored version does not carry the key digest', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const key = keyFor('hello');
    s3.objects.set(key, [{ versionId: 'v1', bytes: new TextEncoder().encode('tampered') }]);
    await expect(store.putVerifiedBlob(key, new TextEncoder().encode('hello')))
      .rejects.toBeInstanceOf(PublicationDigestMismatchError);
  });

  it('never lets an overwrite alter a pinned release', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('original'), new TextEncoder().encode('original'));
    s3.overwrite(keyFor('original'), 'replacement');
    expect(await readAll(store.openVersionStream(ref))).toBe('original');
  });

  it('fails closed when the pinned version is gone, never serving the latest object', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('gone'), new TextEncoder().encode('gone'));
    s3.overwrite(keyFor('gone'), 'still-here');
    s3.objects.set(keyFor('gone'), []);
    await expect(readAll(store.openVersionStream(ref))).rejects.toBeInstanceOf(PinnedVersionMissingError);
    await expect(readAll(store.openVersionStream({ ...ref, versionId: '' })))
      .rejects.toBeInstanceOf(PinnedVersionMissingError);
  });

  it('issues range-bounded, version-pinned reads only', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('0123456789'), new TextEncoder().encode('0123456789'));
    s3.requests.length = 0;
    const order = s3.servedBytes();
    expect(await readAll(store.openVersionStream(ref, { start: 2, endInclusive: 5 }))).toBe('2345');
    const reads = s3.requests.filter((request) => request.op === 'get');
    expect(reads).toEqual([{ op: 'get', key: keyFor('0123456789'), versionId: 'v1', range: 'bytes=2-5' }]);
    expect(s3.servedBytes() - order).toBe(4);
  });

  it('splits large version chunks so a reader never holds a whole object', async () => {
    // The source yields one 64-byte chunk: only real splitting satisfies the bound.
    const s3 = fakeS3({ chunkInto: 64 });
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET, chunkBytes: 8 });
    const text = 'x'.repeat(64);
    const ref = await store.putVerifiedBlob(keyFor(text), new TextEncoder().encode(text));
    const sizes: number[] = [];
    for await (const chunk of store.openVersionStream(ref)) sizes.push(chunk.byteLength);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(8);
    expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(64);
  });

  it('refuses non digest-addressed keys before any network call', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    await expect(store.putVerifiedBlob('artifacts/scope-1/other/x', new TextEncoder().encode('x')))
      .rejects.toThrow(/invalid blob key/);
    expect(s3.requests).toEqual([]);
  });
});

describe('null version identity', () => {
  it('refuses a publication whose bucket answers the null version', async () => {
    const s3 = fakeS3({ nullVersion: true });
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    await expect(store.putVerifiedBlob(keyFor('a'), new TextEncoder().encode('a')))
      .rejects.toThrow(/versioning/);
  });

  it('refuses to read or stat a reference that pins the null version', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('b'), new TextEncoder().encode('b'));
    s3.requests.length = 0;
    const nulled = { ...ref, versionId: 'null' };
    await expect(readAll(store.openVersionStream(nulled))).rejects.toBeInstanceOf(PinnedVersionMissingError);
    await expect(store.statVersion!(nulled)).rejects.toBeInstanceOf(PinnedVersionMissingError);
    expect(s3.requests).toEqual([]);
  });
});

describe('statVersion', () => {
  it('answers a pinned HEAD without opening any body stream', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('hello'), new TextEncoder().encode('hello'));
    s3.requests.length = 0;
    expect(await store.statVersion!(ref)).toEqual({ byteLength: 5 });
    expect(s3.requests).toEqual([{ op: 'head', key: keyFor('hello'), versionId: 'v1' }]);
  });

  it('stays on the pinned version after the key moved on', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('original'), new TextEncoder().encode('original'));
    s3.overwrite(keyFor('original'), 'replacement-that-is-longer');
    expect(await store.statVersion!(ref)).toEqual({ byteLength: 8 });
  });

  it('fails closed when the pinned version is gone', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('gone'), new TextEncoder().encode('gone'));
    s3.objects.set(keyFor('gone'), []);
    await expect(store.statVersion!(ref)).rejects.toBeInstanceOf(PinnedVersionMissingError);
  });
});

// N6 — the AWS SDK answers production GETs with Node readable streams, not
// Web Streams. Cancellation must destroy the response before iteration and
// while a read is pending, and repeating it must be a no-op.
describe('node readable cancellation', () => {
  const ref = { key: keyFor('hello'), versionId: 'v1',
    sha256: `sha256:${createHash('sha256').update('hello').digest('hex')}`, byteLength: 5 };
  const storeFor = (body: Readable) => createS3VersionedBlobStore({ bucket: BUCKET, client: {
    async send() {
      return { $metadata: { httpStatusCode: 200 }, ContentLength: 5, Body: body };
    },
  } as never });

  it('destroys an unopened node body and stays idempotent', async () => {
    let pulls = 0;
    const body = new Readable({ read() { pulls += 1; this.push(Buffer.from('hello')); this.push(null); } });
    const opened = await storeFor(body).openVersionBody!(ref);
    expect(pulls).toBe(0);
    await opened.cancel();
    expect(body.destroyed).toBe(true);
    await opened.cancel();
    expect(body.destroyed).toBe(true);
    expect(pulls).toBe(0);
  });

  it('destroys a node body while a read is pending and settles the pull', async () => {
    let pulls = 0;
    const body = new Readable({ read() { pulls += 1; } });
    const opened = await storeFor(body).openVersionBody!(ref);
    const iterator = opened.stream[Symbol.asyncIterator]();
    const pending = iterator.next();
    await new Promise((resolve) => setImmediate(resolve));
    expect(pulls).toBe(1);
    await opened.cancel();
    await expect(pending).resolves.toEqual({ done: true, value: undefined });
    expect(body.destroyed).toBe(true);
    expect(pulls).toBe(1);
  });
});

// M4 fix1 — a copy answer that names no destination version is not proof that
// the version the key holds now came from this copy, so a staged publication
// fails closed instead of pinning through a HEAD.
describe('staged publication without an attributed version', () => {
  const key = keyFor('hello');
  const source = { key, versionId: 'v-src',
    sha256: `sha256:${createHash('sha256').update('hello').digest('hex')}`, byteLength: 5 };

  it('refuses to pin the current version in place of the copy answer', async () => {
    const sent: string[] = [];
    const store = createS3VersionedBlobStore({ bucket: BUCKET, client: {
      async send(command: { constructor: { name: string } }) {
        sent.push(command.constructor.name);
        return { $metadata: { httpStatusCode: 200 } };
      },
    } as never });
    await expect(store.putVerifiedStagedBlob(key, source)).rejects.toThrow(/no destination version/);
    expect(sent).toEqual(['CopyObjectCommand']);
  });
});
