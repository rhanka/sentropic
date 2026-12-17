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
import { createS3VersionedBlobStore, createS3VersionedReferences } from '../src/adapters/s3-versioned.js';
import { PublicationDigestMismatchError, PinnedVersionMissingError } from '../src/content/versioned-ref.js';

const BUCKET = 'bucket';
const keyFor = (text: string) => `artifacts/scope-1/blobs/sha256/${createHash('sha256').update(text).digest('hex')}`;
const readAll = async (source: AsyncIterable<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  for await (const chunk of source) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

/** A response double the adapter is allowed to receive from a real backend. */
interface FakeResponse {
  Body?: unknown;
  VersionId?: string;
  ContentLength?: number;
  ContentRange?: string;
  $metadata?: { httpStatusCode?: number };
}

/**
 * Versioned S3 double: real VersionIds, real range/version routing, and the
 * version identity, status, range answer and length a real GET/HEAD returns.
 * `options.onGet`/`options.onHead` mutate one response, so a test can state
 * exactly which metadata field a backend got wrong.
 */
function fakeS3(options: {
  nullVersion?: boolean;
  chunkInto?: number;
  onGet?: (response: FakeResponse, request: { versionId?: string; range?: string }) => void;
  onHead?: (response: FakeResponse) => void;
} = {}) {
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
        const response: FakeResponse = { $metadata: { httpStatusCode: 200 },
          VersionId: options.nullVersion === true ? 'null' : found.versionId, ContentLength: found.bytes.byteLength };
        options.onHead?.(response);
        return response;
      }
      if (command instanceof GetObjectCommand) {
        const range = input.Range as string | undefined;
        requests.push({ op: 'get', key, versionId: input.VersionId as string | undefined, range });
        if (input.VersionId === undefined) fail('PinnedRequestMissingVersion');
        const found = objects.get(key)?.find((v) => v.versionId === input.VersionId);
        if (!found) fail('NoSuchVersion');
        let bytes = found.bytes;
        const response: FakeResponse = { $metadata: { httpStatusCode: 200 }, VersionId: found.versionId,
          ContentLength: bytes.byteLength };
        if (range !== undefined) {
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
          bytes = bytes.subarray(Number(start), Number(end) + 1);
          response.$metadata = { httpStatusCode: 206 };
          response.ContentRange = `bytes ${start}-${end}/${found.bytes.byteLength}`;
          response.ContentLength = bytes.byteLength;
        }
        served += bytes.byteLength;
        const size = options.chunkInto ?? 4;
        response.Body = (async function* () {
          for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
        })();
        options.onGet?.(response, { versionId: input.VersionId as string | undefined, range });
        return response;
      }
      return fail('NotImplemented');
    },
  };
  return { options, client, objects, requests, servedBytes: () => served, overwrite: (key: string, text: string) => {
    const versionId = `v${(objects.get(key)?.length ?? 0) + 1}`;
    objects.set(key, [...(objects.get(key) ?? []), { versionId, bytes: new TextEncoder().encode(text) }]);
  }, removeVersion: (key: string, versionId: string) => {
    objects.set(key, (objects.get(key) ?? []).filter((version) => version.versionId !== versionId));
  } };
}

/** A body double that records whether the adapter released it before pulling. */
function trackedBody(bytes: Uint8Array, chunk = 2) {
  const state = { released: false, pulled: 0 };
  const body = {
    [Symbol.asyncIterator]() {
      let offset = 0;
      return {
        async next(): Promise<{ done: boolean; value?: Uint8Array }> {
          if (offset >= bytes.byteLength) return { done: true };
          state.pulled += 1;
          const value = bytes.subarray(offset, Math.min(offset + chunk, bytes.byteLength));
          offset += value.byteLength;
          return { done: false, value };
        },
        async return(): Promise<{ done: boolean }> {
          state.released = true;
          return { done: true };
        },
      };
    },
  };
  return { body, state };
}

/** A body double that records the delivered byte count and whether it was released. */
function countedBody(total: number, chunk: number) {
  const state = { released: false, delivered: 0 };
  const body = {
    [Symbol.asyncIterator]() {
      let offset = 0;
      return {
        async next(): Promise<{ done: boolean; value?: Uint8Array }> {
          if (offset >= total) return { done: true };
          const value = new Uint8Array(Math.min(chunk, total - offset));
          offset += value.byteLength;
          state.delivered += value.byteLength;
          return { done: false, value };
        },
        async return(): Promise<{ done: boolean }> {
          state.released = true;
          return { done: true };
        },
      };
    },
    /** The SDK stream also answers this helper, which materializes everything. */
    async transformToString(): Promise<string> {
      const source = body[Symbol.asyncIterator]();
      let text = '';
      for (;;) {
        const step = await source.next();
        if (step.done === true) return text;
        text += 'x'.repeat(step.value?.byteLength ?? 0);
      }
    },
  };
  return { body, state };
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
    // Same length, different bytes: only the digest can tell the two apart.
    s3.objects.set(key, [{ versionId: 'v1', bytes: new TextEncoder().encode('HELLO') }]);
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
    // The key stays alive at v2: only version pinning can refuse the v1 read,
    // so a fallback to the latest version is observable instead of impossible.
    s3.removeVersion(keyFor('gone'), 'v1');
    await expect(readAll(store.openVersionStream(ref))).rejects.toBeInstanceOf(PinnedVersionMissingError);
    await expect(readAll(store.openVersionStream({ ...ref, versionId: '' })))
      .rejects.toBeInstanceOf(PinnedVersionMissingError);
    expect(await readAll(store.openVersionStream({ ...ref, versionId: 'v2', byteLength: 10 }))).toBe('still-here');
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

// Astra BLOCKER — a pinned read is satisfied only by the pinned version: the
// returned version identity, the status, the range answer and the declared
// length are verified before a single byte is served, for both readers alike.
describe('pinned response verification', () => {
  const HELLO = new TextEncoder().encode('hello');
  const withStore = async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('hello'), HELLO);
    return { s3, store, ref };
  };

  it('refuses a stream read that answers another version identity', async () => {
    const { s3, store, ref } = await withStore();
    const tracked = trackedBody(HELLO);
    s3.options.onGet = (response) => { response.VersionId = 'v9'; response.Body = tracked.body; };
    await expect(readAll(store.openVersionStream(ref)))
      .rejects.toThrow(/unverified response.*not the pinned version/);
    expect(tracked.state.released).toBe(true);
    expect(tracked.state.pulled).toBe(0);
  });

  it('refuses a stream read that answers no version identity', async () => {
    const { s3, store, ref } = await withStore();
    const tracked = trackedBody(HELLO);
    s3.options.onGet = (response) => { response.VersionId = undefined; response.Body = tracked.body; };
    await expect(readAll(store.openVersionStream(ref)))
      .rejects.toThrow(/unverified response.*absent version identity/);
    expect(tracked.state.released).toBe(true);
    expect(tracked.state.pulled).toBe(0);
  });

  it('refuses a ranged stream read that is answered as a whole object', async () => {
    const { s3, store, ref } = await withStore();
    // Same length, same bytes, wrong status: only the body reader used to check.
    s3.options.onGet = (response) => {
      response.$metadata = { httpStatusCode: 200 };
      response.ContentRange = undefined;
      response.ContentLength = 2;
    };
    await expect(readAll(store.openVersionStream(ref, { start: 1, endInclusive: 2 })))
      .rejects.toThrow(/unverified response/);
  });

  it('refuses a ranged stream read whose declared length disagrees with the range', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onGet = (response) => { response.ContentLength = 5; };
    await expect(readAll(store.openVersionStream(ref, { start: 1, endInclusive: 2 })))
      .rejects.toThrow(/unverified response.*length 5 is not 2/);
  });

  it('refuses a ranged stream read with 206, correct identity and length, but wrong offset', async () => {
    const { s3, store, ref } = await withStore();
    const tracked = trackedBody(HELLO.subarray(2, 4));
    s3.options.onGet = (response) => {
      response.$metadata = { httpStatusCode: 206 };
      response.VersionId = ref.versionId;
      response.ContentLength = 2;
      response.ContentRange = 'bytes 2-3/5';
      response.Body = tracked.body;
    };
    await expect(readAll(store.openVersionStream(ref, { start: 1, endInclusive: 2 })))
      .rejects.toThrow(/unverified response.*content range bytes 2-3\/5 is not bytes 1-2\/5/);
    expect(tracked.state.released).toBe(true);
    expect(tracked.state.pulled).toBe(0);
  });

  it('destroys the body of a pinned response it refuses to open', async () => {
    const { s3, store, ref } = await withStore();
    const tracked = trackedBody(HELLO);
    s3.options.onGet = (response) => {
      response.$metadata = { httpStatusCode: 206 };
      response.Body = tracked.body;
    };
    await expect(store.openVersionBody!(ref)).rejects.toThrow(/unverified response.*status 206 is not 200/);
    expect(tracked.state.released).toBe(true);
    expect(tracked.state.pulled).toBe(0);
  });

  it('refuses a pinned HEAD that answers another version identity', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onHead = (response) => { response.VersionId = 'v9'; };
    await expect(store.statVersion!(ref)).rejects.toThrow(/answered another version identity/);
  });

  it('refuses a pinned HEAD that answers no version identity', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onHead = (response) => { delete response.VersionId; };
    await expect(store.statVersion!(ref)).rejects.toThrow(/answered another version identity/);
  });

  it('refuses a publication whose read-back answers another version identity', async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const tracked = trackedBody(HELLO);
    s3.options.onGet = (response) => { response.VersionId = 'v9'; response.Body = tracked.body; };
    await expect(store.putVerifiedBlob(keyFor('hello'), HELLO))
      .rejects.toThrow(/unverified response.*not the pinned version/);
    expect(tracked.state.released).toBe(true);
    expect(tracked.state.pulled).toBe(0);
  });
});

// Astra MAJOR — correct metadata does not prove the delivered length. A whole
// object is measured as it is iterated and must complete exactly, and a range
// that cannot describe a real slice of the pin is refused before any I/O.
describe('pinned byte enforcement', () => {
  const HELLO = new TextEncoder().encode('hello');
  const withStore = async () => {
    const s3 = fakeS3();
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET });
    const ref = await store.putVerifiedBlob(keyFor('hello'), HELLO);
    s3.requests.length = 0;
    return { s3, store, ref };
  };

  it('refuses a whole-object read that delivers fewer bytes than the pinned length', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onGet = (response) => { response.Body = trackedBody(new TextEncoder().encode('hell')).body; };
    await expect(readAll(store.openVersionStream(ref))).rejects.toThrow(/fewer bytes than the pinned response/);
  });

  it('refuses a whole-object read that delivers more bytes than the pinned length', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onGet = (response) => { response.Body = trackedBody(new TextEncoder().encode('hellooo')).body; };
    await expect(readAll(store.openVersionStream(ref))).rejects.toThrow(/more bytes than the pinned response/);
  });

  it('refuses a pinned read with no declared length', async () => {
    const { s3, store, ref } = await withStore();
    s3.options.onGet = (response) => { response.ContentLength = undefined; };
    await expect(readAll(store.openVersionStream(ref))).rejects.toThrow(/unverified response.*length undefined is not 5/);
  });

  it('refuses a range that cannot describe a slice of the pinned object, before any I/O', async () => {
    const { s3, store, ref } = await withStore();
    for (const range of [
      { start: -1, endInclusive: 2 }, { start: 1.5, endInclusive: 2 }, { start: 3, endInclusive: 2 },
      { start: 0, endInclusive: 5 }, { start: 0, endInclusive: Number.NaN },
    ]) {
      await expect(store.openVersionBody!(ref, range)).rejects.toThrow(/invalid byte range/);
      await expect(readAll(store.openVersionStream(ref, range))).rejects.toThrow(/invalid byte range/);
    }
    expect(s3.requests).toEqual([]);
  });
});

// Astra MAJOR — a cancel that lands between two slices of one already buffered
// source chunk must end the iteration instead of delivering the rest of it.
describe('cancellation during chunk splitting', () => {
  it('stops slicing a buffered chunk once the read is cancelled', async () => {
    const text = 'x'.repeat(64);
    const s3 = fakeS3({ chunkInto: 64 });
    const store = createS3VersionedBlobStore({ client: s3.client as never, bucket: BUCKET, chunkBytes: 8 });
    const ref = await store.putVerifiedBlob(keyFor(text), new TextEncoder().encode(text));
    const opened = await store.openVersionBody!(ref);
    const iterator = opened.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.value?.byteLength).toBe(8);
    await opened.cancel();
    await expect(iterator.next()).resolves.toEqual({ done: true, value: undefined });
  });
});

// Astra MAJOR — the cutover marker cap must be enforced on the bytes actually
// delivered: a Range header the backend may ignore and a declared length the
// backend may understate can never bound the transfer, and every refusal
// releases the body.
describe('cutover marker cap', () => {
  const CAP = 4096;
  const markerStore = (body: unknown, response: Record<string, unknown>) =>
    createS3VersionedReferences({ bucket: BUCKET, scopeId: 'scope-1', client: {
      async send() { return { $metadata: { httpStatusCode: 206 }, Body: body, ...response }; },
    } as never });

  it('stops counting the marker at the cap and releases the body', async () => {
    for (const contentLength of [undefined, 1024]) {
      const { body, state } = countedBody(CAP * 3, 1024);
      const references = markerStore(body, { ContentLength: contentLength });
      await expect(references.readCutover!()).rejects.toThrow(/exceeds its size cap/);
      expect(state.delivered).toBeLessThanOrEqual(CAP + 1024);
      expect(state.released).toBe(true);
    }
  });

  it('releases a marker body it refuses on its declared length', async () => {
    const { body, state } = countedBody(64, 8);
    const references = markerStore(body, { ContentLength: CAP + 2 });
    await expect(references.readCutover!()).rejects.toThrow(/exceeds its size cap/);
    expect(state.released).toBe(true);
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
    s3.overwrite(keyFor('gone'), 'still-here');
    // Leaving the key alive at v2 proves the refusal comes from the pin, not
    // from an empty key that any implementation shape would reject.
    s3.removeVersion(keyFor('gone'), 'v1');
    await expect(store.statVersion!(ref)).rejects.toBeInstanceOf(PinnedVersionMissingError);
    expect(await store.statVersion!({ ...ref, versionId: 'v2', byteLength: 10 })).toEqual({ byteLength: 10 });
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
      return { $metadata: { httpStatusCode: 200 }, VersionId: 'v1', ContentLength: 5, Body: body };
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

/**
 * Astra MAJOR — the per-release reference sidecar and its cutover marker are
 * create-only control metadata. The double answers real PreconditionFailed,
 * real missing objects and real transport failures, so each refusal below is an
 * independent statement about the store rather than about a stub.
 */
function referenceS3() {
  const objects = new Map<string, string>();
  const requests: Array<{ op: string; key: string; range?: string; ifNoneMatch?: unknown }> = [];
  const failures = new Map<string, string>();
  const fail = (name: string): never => { throw Object.assign(new Error(name), { name }); };
  const client = {
    async send(command: unknown) {
      const input = (command as { input: Record<string, unknown> }).input;
      const key = String(input.Key);
      if (command instanceof PutObjectCommand) {
        requests.push({ op: 'put', key, ifNoneMatch: input.IfNoneMatch });
        const failure = failures.get(`put:${key}`);
        if (failure !== undefined) fail(failure);
        if (input.IfNoneMatch === '*' && objects.has(key)) fail('PreconditionFailed');
        objects.set(key, new TextDecoder().decode(input.Body as Uint8Array));
        return {};
      }
      if (command instanceof GetObjectCommand) {
        const range = input.Range as string | undefined;
        requests.push({ op: 'get', key, range });
        const failure = failures.get(`get:${key}`);
        if (failure !== undefined) fail(failure);
        const stored = objects.get(key);
        if (stored === undefined) fail('NoSuchKey');
        const bytes = new TextEncoder().encode(stored);
        const end = range === undefined ? bytes.byteLength - 1 : Number(/^bytes=0-(\d+)$/.exec(range)?.[1]);
        const sliced = bytes.subarray(0, Math.min(end, bytes.byteLength - 1) + 1);
        const body = {
          async *[Symbol.asyncIterator]() { yield sliced; },
          async transformToString() { return new TextDecoder().decode(sliced); },
        };
        return { $metadata: { httpStatusCode: range === undefined ? 200 : 206 },
          ContentLength: sliced.byteLength,
          ...(range === undefined ? {} : { ContentRange: `bytes 0-${sliced.byteLength - 1}/${bytes.byteLength}` }),
          Body: body };
      }
      return fail('NotImplemented');
    },
  };
  return { client, objects, requests, failures };
}

describe('createS3VersionedReferences', () => {
  const SHA = `sha256:${'a'.repeat(64)}`;
  const SIDECAR = 'artifacts/scope-1/releases/release-1/versions.json';
  const document = { releaseId: 'release-1', refs: { 'index.html': { versionId: 'v1', sha256: SHA, byteLength: 5 } } };
  const refsFor = (s3: ReturnType<typeof referenceS3>) =>
    createS3VersionedReferences({ client: s3.client as never, bucket: BUCKET, scopeId: 'scope-1' });

  it('creates the sidecar once and never replaces it', async () => {
    const s3 = referenceS3();
    const references = refsFor(s3);
    await expect(references.create(document)).resolves.toBe(true);
    await expect(references.create({ releaseId: 'release-1', refs: {} })).resolves.toBe(false);
    expect(s3.requests).toEqual([{ op: 'put', key: SIDECAR, ifNoneMatch: '*' },
      { op: 'put', key: SIDECAR, ifNoneMatch: '*' }]);
    await expect(references.read('release-1')).resolves.toEqual(document);
  });

  it('answers undefined for a release without a sidecar', async () => {
    const references = refsFor(referenceS3());
    await expect(references.read('release-2')).resolves.toBeUndefined();
  });

  it('refuses a malformed sidecar instead of treating it as absent', async () => {
    const s3 = referenceS3();
    s3.objects.set(SIDECAR, 'not json');
    await expect(refsFor(s3).read('release-1')).rejects.toThrow(/JSON|Unexpected/);
  });

  it('propagates a transport failure instead of reporting an absent sidecar', async () => {
    const s3 = referenceS3();
    s3.failures.set(`get:${SIDECAR}`, 'InternalError');
    await expect(refsFor(s3).read('release-1')).rejects.toThrow(/InternalError/);
    s3.failures.set(`put:${SIDECAR}`, 'InternalError');
    await expect(refsFor(s3).create(document)).rejects.toThrow(/InternalError/);
  });
});

// Astra MAJOR — the cutover marker is the scope-wide boundary between
// pre-pinned and pinned publication: the first instant wins, a later caller
// recovers it instead of moving it, and an unreadable marker fails closed.
describe('createS3VersionedReferences cutover marker', () => {
  const MARKER = 'artifacts/scope-1/pin-cutover.json';
  const FIRST = '2026-12-11T10:00:00.000Z';
  const refsFor = (s3: ReturnType<typeof referenceS3>) =>
    createS3VersionedReferences({ client: s3.client as never, bucket: BUCKET, scopeId: 'scope-1' });

  it('records the first instant and answers it to every later caller', async () => {
    const s3 = referenceS3();
    const references = refsFor(s3);
    await expect(references.ensureCutover(FIRST)).resolves.toBe(FIRST);
    await expect(references.ensureCutover('2026-12-11T10:00:05.000Z')).resolves.toBe(FIRST);
    await expect(references.readCutover!()).resolves.toEqual({ cutoverAt: FIRST });
    expect(s3.requests).toEqual([
      { op: 'put', key: MARKER, ifNoneMatch: '*' },
      { op: 'put', key: MARKER, ifNoneMatch: '*' },
      { op: 'get', key: MARKER, range: 'bytes=0-4096' },
      { op: 'get', key: MARKER, range: 'bytes=0-4096' },
    ]);
  });

  it('answers undefined when the scope records no marker yet', async () => {
    await expect(refsFor(referenceS3()).readCutover!()).resolves.toBeUndefined();
  });

  it('refuses an instant that is not canonical, before any write', async () => {
    const s3 = referenceS3();
    const references = refsFor(s3);
    for (const cutoverAt of ['2026-12-11T10:00:00Z', '2026-12-11 10:00:00.000Z', 'not-a-date']) {
      await expect(references.ensureCutover(cutoverAt)).rejects.toThrow(/not canonical/);
    }
    expect(s3.requests).toEqual([]);
  });

  it('fails closed when the recorded marker is unreadable', async () => {
    for (const recorded of ['not json', JSON.stringify({ cutoverAt: '2026-12-11T10:00:00Z' })]) {
      const s3 = referenceS3();
      s3.objects.set(MARKER, recorded);
      await expect(refsFor(s3).ensureCutover(FIRST)).rejects.toThrow();
    }
  });

  it('propagates a transport failure on the marker read', async () => {
    const s3 = referenceS3();
    s3.failures.set(`get:${MARKER}`, 'InternalError');
    await expect(refsFor(s3).readCutover!()).rejects.toThrow(/InternalError/);
  });
});
