/**
 * CMF-S1 — S3 create-only unit proof (mocked client, no network).
 * Verifies `If-None-Match: '*'` is sent, `PreconditionFailed` settles by
 * verified read-back (identical idempotent), and successful puts read back
 * verified bytes.
 */
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createS3BlobStore } from '../src/adapters/s3.js';

function keyFor(bytes: Uint8Array, scope = 'scope-a'): string {
  return `artifacts/${scope}/blobs/sha256/${createHash('sha256').update(bytes).digest('hex')}`;
}

const BYTES = new TextEncoder().encode('s3 unit fixture bytes');
const KEY = keyFor(BYTES);

describe('s3 create-only puts', () => {
  it('sends IfNoneMatch and settles PreconditionFailed by verified read-back', async () => {
    const stored = new Map<string, Uint8Array>();
    const puts: unknown[] = [];
    const send = vi.fn(async (command: { constructor: { name: string }; input?: Record<string, unknown> }) => {
      const name = command.constructor.name;
      if (name === 'PutObjectCommand') {
        puts.push(command.input);
        const key = command.input?.Key as string;
        if (stored.has(key)) {
          const error = new Error('precondition');
          (error as { name: string }).name = 'PreconditionFailed';
          throw error;
        }
        stored.set(key, new Uint8Array(command.input?.Body as Uint8Array));
        return {};
      }
      if (name === 'GetObjectCommand') {
        const key = command.input?.Key as string;
        const bytes = stored.get(key);
        if (bytes === undefined) {
          const error = new Error('missing');
          (error as { name: string }).name = 'NoSuchKey';
          throw error;
        }
        return { Body: { transformToByteArray: async () => new Uint8Array(bytes) } };
      }
      throw new Error(`unexpected command ${name}`);
    });
    const blobs = createS3BlobStore({ client: { send } as never, bucket: 'unit' });
    await blobs.putBlob(KEY, BYTES);
    expect(puts[0]).toMatchObject({ Bucket: 'unit', Key: KEY, IfNoneMatch: '*' });
    // Identical retry settles through PreconditionFailed without overwrite.
    await blobs.putBlob(KEY, BYTES);
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({ IfNoneMatch: '*' });
    expect(await blobs.getBlob(KEY)).toEqual(new Uint8Array(BYTES));
  });

  it('pages with StartAfter and MaxKeys without loading the whole prefix', async () => {
    const prefix = 'artifacts/scope-a/blobs/sha256/';
    const all = [0, 1, 2, 3, 4].map((index) => `${prefix}${String(index).repeat(64).slice(0, 64)}`).sort();
    const seen: Array<{ startAfter: unknown; maxKeys: unknown }> = [];
    const send = vi.fn(async (command: { constructor: { name: string }; input?: Record<string, unknown> }) => {
      if (command.constructor.name !== 'ListObjectsV2Command') throw new Error(`unexpected command ${command.constructor.name}`);
      const input = command.input ?? {};
      seen.push({ startAfter: input.StartAfter, maxKeys: input.MaxKeys });
      const keys = all.filter((key) => key.startsWith(input.Prefix as string) && (input.StartAfter === undefined || key > (input.StartAfter as string)));
      const maxKeys = input.MaxKeys as number;
      const page = keys.slice(0, maxKeys);
      return { Contents: page.map((Key) => ({ Key })), IsTruncated: keys.length > maxKeys };
    });
    const blobs = createS3BlobStore({ client: { send } as never, bucket: 'unit' });
    expect(blobs.listKeysPaged).toBeDefined();
    const walked: string[] = [];
    let startAfter: string | undefined;
    for (;;) {
      const result = await blobs.listKeysPaged!(prefix, startAfter === undefined
        ? { maxItems: 2, maxEncodedBytes: 1_000_000 }
        : { maxItems: 2, maxEncodedBytes: 1_000_000, startAfter });
      expect(result.keys.length).toBeLessThanOrEqual(2);
      walked.push(...result.keys);
      if (!result.hasMore) break;
      startAfter = result.keys[result.keys.length - 1];
    }
    expect(walked).toEqual(all);
    for (const selected of [all[4]!, all[4]!.slice(0, -60)]) {
      expect(await blobs.listKeysPaged!(selected, { maxItems: 1, maxEncodedBytes: 1000 }))
        .toEqual({ keys: [all[4]], hasMore: false });
    }
    expect(seen[0]).toMatchObject({ startAfter: undefined, maxKeys: 3 });
    expect(seen[1]).toMatchObject({ startAfter: all[1], maxKeys: 3 });
    await expect(blobs.listKeysPaged!(prefix, {
      maxItems: 2, maxEncodedBytes: 1_000_000, startAfter: 'artifacts/other/blobs/sha256/' + 'f'.repeat(64),
    })).rejects.toThrow(/resume key/);
  });

  it('destroys a rejected compatibility body without pulling it when length metadata is unusable', async () => {
    for (const contentLength of [undefined, 1.5]) {
      let pulls = 0;
      const body = new Readable({
        read() { pulls += 1; this.push(BYTES); },
      });
      const send = vi.fn(async () => ({ Body: body, ContentLength: contentLength,
        $metadata: { httpStatusCode: 200 } }));
      const blobs = createS3BlobStore({ client: { send } as never, bucket: 'unit' });
      await expect(blobs.openBlobBody(KEY)).rejects.toThrow(/no usable length/);
      expect(body.destroyed).toBe(true);
      expect(pulls).toBe(0);
    }
  });

  it('fails closed when stored bytes do not verify', async () => {
    const send = vi.fn(async (command: { constructor: { name: string }; input?: Record<string, unknown> }) => {
      const name = command.constructor.name;
      if (name === 'PutObjectCommand') {
        const error = new Error('precondition');
        (error as { name: string }).name = 'PreconditionFailed';
        throw error;
      }
      if (name === 'GetObjectCommand') {
        return { Body: { transformToByteArray: async () => new TextEncoder().encode('corrupt') } };
      }
      throw new Error(`unexpected command ${name}`);
    });
    const blobs = createS3BlobStore({ client: { send } as never, bucket: 'unit' });
    await expect(blobs.putBlob(KEY, BYTES)).rejects.toThrow(/digest mismatch/);
  });
});

/**
 * N4 — the compatibility streaming read is bounded and exact. The status, the
 * range answer and the declared length must agree with the request before any
 * byte is served, the delivered length must match what was declared, and no
 * yielded slice may exceed the declared 64 KiB bound whatever the upstream
 * chunk size is.
 */
describe('s3 compatibility streaming', () => {
  const chunked = (bytes: Uint8Array, size: number) => (async function* () {
    for (let offset = 0; offset < bytes.byteLength; offset += size) {
      yield bytes.subarray(offset, Math.min(offset + size, bytes.byteLength));
    }
  })();
  const storeFor = (response: Record<string, unknown>) => createS3BlobStore({
    bucket: 'unit', client: { async send() { return response; } } as never,
  });
  const readAll = async (stream: AsyncIterable<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return { bytes: Buffer.concat(chunks), chunks };
  };

  it('answers a whole-object read with the declared length and bytes', async () => {
    const blobs = storeFor({ Body: chunked(BYTES, 7), ContentLength: BYTES.byteLength,
      $metadata: { httpStatusCode: 200 } });
    const opened = await blobs.openBlobBody(KEY);
    expect(opened.byteLength).toBe(BYTES.byteLength);
    expect((await readAll(opened.stream)).bytes).toEqual(Buffer.from(BYTES));
  });

  it('answers a ranged read from the total its range carries', async () => {
    const blobs = storeFor({ Body: chunked(BYTES.subarray(3, 7), 2), ContentLength: 4,
      ContentRange: `bytes 3-6/${BYTES.byteLength}`, $metadata: { httpStatusCode: 206 } });
    const opened = await blobs.openBlobBody(KEY, { start: 3, endInclusive: 6 });
    expect(opened.byteLength).toBe(BYTES.byteLength);
    expect((await readAll(opened.stream)).bytes).toEqual(Buffer.from(BYTES.subarray(3, 7)));
  });

  it('slices an oversized upstream chunk to the declared bound', async () => {
    const big = new Uint8Array(200_000);
    const blobs = storeFor({ Body: chunked(big, 200_000), ContentLength: big.byteLength,
      $metadata: { httpStatusCode: 200 } });
    const opened = await blobs.openBlobBody(KEY);
    const { chunks } = await readAll(opened.stream);
    expect(Math.max(...chunks.map((chunk) => chunk.byteLength))).toBeLessThanOrEqual(64 * 1024);
    expect(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)).toBe(big.byteLength);
  });

  it('refuses a whole-object read that carries a range answer, without pulling it', async () => {
    for (const contentRange of [`bytes 0-4/${BYTES.byteLength}`, `bytes 3-6/${BYTES.byteLength}`]) {
      let pulls = 0;
      const body = new Readable({ read() { pulls += 1; this.push(BYTES); } });
      const blobs = storeFor({ Body: body, ContentLength: BYTES.byteLength, ContentRange: contentRange,
        $metadata: { httpStatusCode: 200 } });
      await expect(blobs.openBlobBody(KEY)).rejects.toThrow(/whole-object read/);
      expect(body.destroyed).toBe(true);
      expect(pulls).toBe(0);
    }
  });

  it('refuses a range answered as a whole object or with another range', async () => {
    for (const response of [
      { Body: chunked(BYTES, 4), ContentLength: 4, $metadata: { httpStatusCode: 200 } },
      { Body: chunked(BYTES, 4), ContentLength: 4, ContentRange: `bytes 2-5/${BYTES.byteLength}`,
        $metadata: { httpStatusCode: 206 } },
      { Body: chunked(BYTES, 4), ContentLength: 3, ContentRange: `bytes 3-6/${BYTES.byteLength}`,
        $metadata: { httpStatusCode: 206 } },
    ]) {
      await expect(storeFor(response).openBlobBody(KEY, { start: 3, endInclusive: 6 }))
        .rejects.toThrow(/did not answer the requested range/);
    }
  });

  it('refuses a body that delivers fewer or more bytes than declared', async () => {
    await expect(readAll((await storeFor({ Body: chunked(BYTES.subarray(0, 4), 2),
      ContentLength: BYTES.byteLength, $metadata: { httpStatusCode: 200 } }).openBlobBody(KEY)).stream))
      .rejects.toThrow(/fewer bytes than the declared length/);
    await expect(readAll((await storeFor({ Body: chunked(BYTES, 2), ContentLength: 4,
      $metadata: { httpStatusCode: 200 } }).openBlobBody(KEY)).stream))
      .rejects.toThrow(/more bytes than the declared length/);
  });

  it('refuses an invalid range before any I/O', async () => {
    const blobs = createS3BlobStore({ bucket: 'unit', client: { async send() {
      throw new Error('no I/O expected');
    } } as never });
    for (const range of [{ start: -1, endInclusive: 2 }, { start: 1.5, endInclusive: 2 },
      { start: 3, endInclusive: 2 }]) {
      await expect(blobs.openBlobBody(KEY, range)).rejects.toThrow(/invalid byte range/);
    }
  });
});
