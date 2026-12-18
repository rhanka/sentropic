/**
 * L-5b — S3 adapter: digest-addressed blob store (spec-v8 §9).
 *
 * Implements PublicationBlobStore over an injected S3 client and bucket.
 * Only keys under `artifacts/<scope>/blobs/sha256/<64 hex>` are accepted;
 * anything else (traversal, absolute paths, foreign prefixes, non-hex
 * digests) is refused before any network call. Absent objects read as
 * undefined; listing is prefix-scoped and sorted (orphan enumeration).
 * The client (endpoint, region, credentials, path style) is built by the
 * host and injected — this module never reads env or creates connections.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import type { BlobKeyPage, BlobKeyPageResult, PublicationBlobStore } from '../server/publication.js';
import { assertBlobPrefix } from '../server/blob-prefix.js';
import { cloneBlobBytes, verifyBytesForKey, verifyStoredBytesForKey } from '../server/blob-bridge.js';
import type { BlobRange, OpenedBlobBody } from '../content/versioned-ref.js';

/** Per-call fetch cap: one page never materializes more than this (S3 MaxKeys bound). */
const PAGE_FETCH_CAP = 1000;

const BLOB_KEY_PATTERN = /^artifacts\/[A-Za-z0-9_-]+\/blobs\/sha256\/[0-9a-f]{64}$/;
const DEFAULT_CHUNK_BYTES = 64 * 1024;

export interface S3BlobStoreOptions {
  client: S3Client;
  bucket: string;
}

/** The S3 blob store always offers a bounded, cancellable streaming read. */
export interface S3BlobStore extends PublicationBlobStore {
  openBlobBody(key: string, range?: BlobRange): Promise<OpenedBlobBody>;
}

/** Reject anything but digest-addressed blob keys, before any I/O. */
function assertBlobKey(key: string): void {
  if (!BLOB_KEY_PATTERN.test(key)) {
    throw new Error(`invalid blob key (must be artifacts/<scope>/blobs/sha256/<hex>): ${key}`);
  }
}

/**
 * N7 — the single place an unversioned response is believed: the status, the
 * range answer and the declared length must agree with the request before any
 * byte is served, and a whole-object length never comes from a header the
 * response was not asked to carry.
 */
function responseLength(out: { ContentLength?: number; ContentRange?: string;
  $metadata?: { httpStatusCode?: number } }, range?: BlobRange): number {
  const declared = out.ContentLength;
  if (range === undefined) {
    if (out.$metadata?.httpStatusCode !== 200 || out.ContentRange !== undefined) {
      throw new Error('blob response did not answer a whole-object read');
    }
    if (!Number.isSafeInteger(declared) || (declared as number) < 0) throw new Error('blob response has no usable length');
    return declared as number;
  }
  const ranged = typeof out.ContentRange === 'string' ? /^bytes (\d+)-(\d+)\/(\d+)$/.exec(out.ContentRange) : null;
  if (out.$metadata?.httpStatusCode !== 206 || ranged === null) {
    throw new Error('blob response did not answer the requested range');
  }
  const [, first, last, total] = ranged;
  if (Number(first) !== range.start || Number(last) !== range.endInclusive ||
    !Number.isSafeInteger(Number(total)) || Number(total) <= range.endInclusive ||
    declared !== range.endInclusive - range.start + 1) {
    throw new Error('blob response did not answer the requested range');
  }
  return Number(total);
}

/** Release a response body that will never be read, on any refusal path. */
async function releaseBody(body: unknown): Promise<void> {
  if (body instanceof ReadableStream) {
    await body.cancel().catch(() => undefined);
    return;
  }
  if (body instanceof Readable) body.destroy();
  await (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]?.().return?.().catch(() => undefined);
}

/**
 * N4 — one bounded read of a response body. Cancelling destroys the Node or
 * Web stream, a read interrupted by that cancellation ends the iterator
 * instead of surfacing a transport error, no yielded slice exceeds the bound
 * whatever the upstream chunk size is, and the delivered length must complete
 * exactly.
 */
function streamBody(body: unknown, expected: number, chunkBytes: number): {
  stream: AsyncIterable<Uint8Array>; cancel(): Promise<void>;
} {
  const reader = body instanceof ReadableStream ? body.getReader() : undefined;
  const iterator = reader === undefined ? (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() : undefined;
  let closed = false;
  async function cancel(): Promise<void> {
    if (closed) return;
    closed = true;
    if (reader !== undefined) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    } else {
      if (body instanceof Readable) body.destroy();
      await iterator?.return?.().catch(() => undefined);
    }
  }
  async function* chunks(): AsyncGenerator<Uint8Array> {
    let served = 0;
    try {
      while (!closed) {
        let step: { done?: boolean; value?: Uint8Array };
        try {
          step = await (reader !== undefined ? reader.read() : iterator!.next());
        } catch (error) {
          if (closed) return;
          throw error;
        }
        if (closed || step.done === true) break;
        const value = step.value;
        if (!(value instanceof Uint8Array)) throw new Error('blob stream yielded a non-byte chunk');
        for (let offset = 0; offset < value.byteLength; offset += chunkBytes) {
          // Cancellation ends the split: no slice of an already buffered
          // source chunk outlives the cancel.
          if (closed) return;
          const slice = value.subarray(offset, Math.min(offset + chunkBytes, value.byteLength));
          if (served + slice.byteLength > expected) {
            throw new Error('blob stream returned more bytes than the declared length');
          }
          served += slice.byteLength;
          yield slice;
        }
      }
      if (!closed && served !== expected) {
        throw new Error('blob stream returned fewer bytes than the declared length');
      }
    } finally {
      await cancel();
    }
  }
  return { stream: chunks(), cancel };
}

/** Create an S3-backed blob store over an injected client (no env reads). */
export function createS3BlobStore(options: S3BlobStoreOptions): S3BlobStore {
  const store: S3BlobStore = {
    async putBlob(key: string, bytes: Uint8Array): Promise<void> {
      // CR-1: clone before verification, then verify before any I/O.
      const snapshot = cloneBlobBytes(bytes);
      verifyBytesForKey(key, snapshot);
      try {
        await options.client.send(
          new PutObjectCommand({ Bucket: options.bucket, Key: key, Body: snapshot, IfNoneMatch: '*' }),
        );
      } catch (error) {
        // Create-only: the key already exists. Settle by read-back — identical
        // bytes are idempotent (verified digest match), different bytes fail
        // closed without overwrite.
        if (typeof error === 'object' && error !== null && 'name' in error &&
          (error as { name?: unknown }).name === 'PreconditionFailed') {
          const stored = await store.getBlob(key);
          if (stored !== undefined) {
            verifyStoredBytesForKey(key, stored);
            return;
          }
        }
        throw error;
      }
      const stored = await store.getBlob(key);
      if (stored === undefined) throw new Error(`blob missing after write: ${key}`);
      verifyStoredBytesForKey(key, stored);
    },
    async getBlob(key: string): Promise<Uint8Array | undefined> {
      assertBlobKey(key);
      try {
        const out = await options.client.send(
          new GetObjectCommand({ Bucket: options.bucket, Key: key }),
        );
        if (out.Body === undefined) return undefined;
        const collected = await out.Body.transformToByteArray();
        // CR-2: digest and length verified before serving bytes as verified.
        return verifyStoredBytesForKey(key, new Uint8Array(collected));
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'name' in error) {
          const name = (error as { name?: unknown }).name;
          if (name === 'NoSuchKey' || name === 'NotFound') return undefined;
        }
        throw error;
      }
    },
    async getBlobRange(key: string, start: number, endInclusive: number): Promise<Uint8Array | undefined> {
      assertBlobKey(key);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endInclusive) || start < 0 ||
        endInclusive < start) {
        return undefined;
      }
      try {
        const out = await options.client.send(
          new GetObjectCommand({ Bucket: options.bucket, Key: key,
            Range: `bytes=${start}-${endInclusive}` }),
        );
        if (out.Body === undefined) return undefined;
        const collected = await out.Body.transformToByteArray();
        return new Uint8Array(collected);
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'name' in error) {
          const name = (error as { name?: unknown }).name;
          if (name === 'NoSuchKey' || name === 'NotFound' || name === 'InvalidRange') return undefined;
        }
        throw error;
      }
    },
    async openBlobBody(key: string, range?: BlobRange): Promise<OpenedBlobBody> {
      assertBlobKey(key);
      // A range that cannot describe a real slice is refused before any I/O.
      if (range !== undefined && (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.endInclusive) ||
        range.start < 0 || range.endInclusive < range.start)) {
        throw new Error(`blob ${key} was asked for an invalid byte range`);
      }
      let out;
      try {
        out = await options.client.send(
          new GetObjectCommand({ Bucket: options.bucket, Key: key,
            ...(range === undefined ? {} : { Range: `bytes=${range.start}-${range.endInclusive}` }) }),
        );
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'name' in error) {
          const name = (error as { name?: unknown }).name;
          if (name === 'NoSuchKey' || name === 'NotFound' || name === 'InvalidRange') {
            throw new Error(`blob ${key} is missing for a compatibility read`);
          }
        }
        throw error;
      }
      // A missing body and an unverified response are both unusable: never guess.
      // N7: cancellation is established the instant the body arrives, before
      // any validation can reject the response, so a rejected body is always
      // destroyed without being pulled.
      if (out.Body === undefined) throw new Error(`blob ${key} has no body`);
      let byteLength: number;
      try {
        byteLength = responseLength(out, range);
      } catch (error) {
        await releaseBody(out.Body);
        throw error;
      }
      const expected = range === undefined ? byteLength : range.endInclusive - range.start + 1;
      const body = streamBody(out.Body, expected, DEFAULT_CHUNK_BYTES);
      return { byteLength, stream: body.stream, cancel: body.cancel };
    },
    async listKeys(prefix: string): Promise<string[]> {
      assertBlobPrefix(prefix);
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const out = await options.client.send(
          new ListObjectsV2Command({ Bucket: options.bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const entry of out.Contents ?? []) {
          if (entry.Key !== undefined) keys.push(entry.Key);
        }
        token = out.IsTruncated === true ? out.NextContinuationToken : undefined;
      } while (token !== undefined);
      return keys.sort();
    },
    async deleteBlob(key: string): Promise<void> {
      assertBlobKey(key);
      await options.client.send(new DeleteObjectCommand({ Bucket: options.bucket, Key: key }));
    },
    async listKeysPaged(prefix: string, page: BlobKeyPage): Promise<BlobKeyPageResult> {
      assertBlobPrefix(prefix);
      if (!Number.isSafeInteger(page.maxItems) || page.maxItems < 1) throw new Error('invalid blob page maxItems');
      if (page.startAfter !== undefined) {
        if (!page.startAfter.startsWith(prefix)) {
          throw new Error(`invalid blob page resume key: ${page.startAfter}`);
        }
        assertBlobKey(page.startAfter);
      }
      // Keyset resume: one bounded ListObjectsV2 from the resume key (no
      // full-prefix load). The caller replays byte-trimmed tails by key.
      const maxKeys = Math.min(page.maxItems + 1, PAGE_FETCH_CAP);
      const out = await options.client.send(
        new ListObjectsV2Command({ Bucket: options.bucket, Prefix: prefix,
          StartAfter: page.startAfter, MaxKeys: maxKeys }),
      );
      const keys = (out.Contents ?? []).flatMap((entry) => entry.Key === undefined ? [] : [entry.Key])
        .filter((key) => key.startsWith(prefix))
        .sort();
      return {
        keys: keys.slice(0, page.maxItems),
        hasMore: out.IsTruncated === true || keys.length > page.maxItems,
      };
    },
  };
  return store;
}
