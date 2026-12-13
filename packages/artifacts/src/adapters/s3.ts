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
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import type { BlobKeyPage, BlobKeyPageResult, PublicationBlobStore } from '../server/publication.js';
import { assertBlobPrefix } from '../server/blob-prefix.js';
import { cloneBlobBytes, verifyBytesForKey, verifyStoredBytesForKey } from '../server/blob-bridge.js';
import { isImmutableVersionId, type BlobRange, type OpenedBlobBody } from '../content/versioned-ref.js';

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

/** Whole-object length of a GET response (the ranged form carries the total). */
function objectLength(out: { ContentRange?: string; ContentLength?: number }): number {
  const ranged = typeof out.ContentRange === 'string' ? /^bytes \d+-\d+\/(\d+)$/.exec(out.ContentRange) : null;
  if (ranged !== null) return Number(ranged[1]);
  if (Number.isSafeInteger(out.ContentLength) && (out.ContentLength as number) >= 0) {
    return out.ContentLength as number;
  }
  throw new Error('blob response has no usable length');
}

/**
 * N4 — one bounded read of a response body. Cancelling destroys the Node or
 * Web stream, and a read interrupted by that cancellation ends the iterator
 * instead of surfacing a transport error.
 */
function streamBody(body: unknown, limit: number | undefined): { stream: AsyncIterable<Uint8Array>; cancel(): Promise<void> } {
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
        if (limit !== undefined && served + value.byteLength > limit) {
          throw new Error('blob stream returned more bytes than the requested range');
        }
        served += value.byteLength;
        yield value;
      }
      if (!closed && limit !== undefined && served !== limit) {
        throw new Error('blob stream returned a short range');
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
      const verified = verifyBytesForKey(key, snapshot);
      try {
        await options.client.send(
          // N8 — the verified full-content checksum is stored as object
          // metadata, so a later stat can bind digest to the pinned version
          // from trusted storage metadata without reading the object.
          new PutObjectCommand({ Bucket: options.bucket, Key: key, Body: snapshot, IfNoneMatch: '*',
            ChecksumSHA256: Buffer.from(verified.slice(7), 'hex').toString('base64') }),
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
    async statBlob(key: string): Promise<{ byteLength: number; versionId?: string } | undefined> {
      assertBlobKey(key);
      try {
        const out = await options.client.send(new HeadObjectCommand({ Bucket: options.bucket, Key: key }));
        if (!Number.isSafeInteger(out.ContentLength) || (out.ContentLength as number) < 0) {
          throw new Error(`blob ${key} has no usable length`);
        }
        // Only an immutable version identity pins a reference; a suspended-
        // versioning `null` version answers length only and the caller fails
        // closed instead of pinning a mutable version.
        // N8 — a stored SHA-256 checksum answer binds the digest to this
        // version from trusted storage metadata; a malformed answer is
        // dropped, never repaired into a digest.
        const checksum = typeof out.ChecksumSHA256 === 'string' &&
          /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(out.ChecksumSHA256)
          ? `sha256:${Buffer.from(out.ChecksumSHA256, 'base64').toString('hex')}` : undefined;
        return { byteLength: out.ContentLength as number,
          ...(isImmutableVersionId(out.VersionId) ? { versionId: out.VersionId } : {}),
          ...(checksum !== undefined && /^sha256:[0-9a-f]{64}$/.test(checksum)
            ? { sha256: checksum } : {}) };
      } catch (error) {
        if (typeof error === 'object' && error !== null && 'name' in error) {
          const name = (error as { name?: unknown }).name;
          if (name === 'NoSuchKey' || name === 'NotFound' || name === '404') return undefined;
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
      // A missing body and an unknown length are both unusable: never guess.
      // N7: cancellation is established the instant the body arrives, before
      // any validation can reject the response, so a rejected body is always
      // destroyed without being pulled.
      if (out.Body === undefined) throw new Error(`blob ${key} has no body`);
      const body = streamBody(out.Body, range === undefined ? undefined : range.endInclusive - range.start + 1);
      try {
        const byteLength = objectLength(out);
        const expected = range === undefined ? undefined : `bytes ${range.start}-${range.endInclusive}/${byteLength}`;
        if (out.$metadata.httpStatusCode !== (range === undefined ? 200 : 206) ||
          (range !== undefined && out.ContentRange !== expected) ||
          (out.ContentLength !== undefined && range !== undefined &&
            out.ContentLength !== range.endInclusive - range.start + 1)) {
          throw new Error(`blob ${key} did not answer the requested range`);
        }
        return { byteLength, stream: body.stream, cancel: body.cancel };
      } catch (error) {
        await body.cancel();
        throw error;
      }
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
