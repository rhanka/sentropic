/**
 * M3 — version-pinned S3 blob adapter (design r2 §4.1/§4.3).
 *
 * The only module that touches immutable object versions. Writes are
 * create-only, capture the S3 VersionId and then verify the exact
 * destination version by one streaming SHA-256 pass: multipart composite
 * checksums and ETags are never accepted as a full-object digest. Reads are
 * version-pinned and range-bounded, so an overwrite of a key cannot alter an
 * already published release and a missing version fails closed.
 */
import {
  GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { cloneBlobBytes, verifyBytesForKey } from '../server/blob-bridge.js';
import {
  digestOfKey, digestOfStream, PinnedVersionMissingError, PublicationDigestMismatchError,
  type BlobRange, type BlobVersionStore, type VerifiedBlobRef,
} from '../content/versioned-ref.js';

const BLOB_KEY_PATTERN = /^artifacts\/[A-Za-z0-9_-]+\/blobs\/sha256\/[0-9a-f]{64}$/;
const VERSION_ID = /^[\x21-\x7e]{1,1024}$/;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MISSING_VERSION_NAMES = new Set(['NoSuchVersion', 'NoSuchKey', 'NotFound', '404']);

export interface S3VersionedBlobStoreOptions {
  client: Pick<S3Client, 'send'>;
  bucket: string;
  /** Upper bound for one yielded chunk (default: 64 KiB). */
  chunkBytes?: number;
}

function assertBlobKey(key: string): void {
  if (!BLOB_KEY_PATTERN.test(key)) {
    throw new Error(`invalid blob key (must be artifacts/<scope>/blobs/sha256/<hex>): ${key}`);
  }
}

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && 'name' in error ? String((error as { name: unknown }).name) : '';
}

export function createS3VersionedBlobStore(options: S3VersionedBlobStoreOptions): BlobVersionStore {
  const { client, bucket } = options;
  const chunkBytes = Math.max(1, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);

  async function currentVersion(key: string): Promise<string | undefined> {
    try {
      const out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return typeof out.VersionId === 'string' && VERSION_ID.test(out.VersionId) ? out.VersionId : undefined;
    } catch (error) {
      if (MISSING_VERSION_NAMES.has(errorName(error))) return undefined;
      throw error;
    }
  }

  async function* readVersion(ref: VerifiedBlobRef, range?: BlobRange): AsyncIterable<Uint8Array> {
    if (!VERSION_ID.test(ref.versionId)) throw new PinnedVersionMissingError('blob reference pins no version');
    let out;
    try {
      out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: ref.key, VersionId: ref.versionId,
        ...(range === undefined ? {} : { Range: `bytes=${range.start}-${range.endInclusive}` }) }));
    } catch (error) {
      if (MISSING_VERSION_NAMES.has(errorName(error))) {
        throw new PinnedVersionMissingError(`pinned version ${ref.versionId} for ${ref.key} is missing`);
      }
      throw error;
    }
    if (out.Body === undefined) throw new PinnedVersionMissingError(`pinned version ${ref.versionId} has no body`);
    const limit = range === undefined ? undefined : range.endInclusive - range.start + 1;
    let served = 0;
    for await (const chunk of out.Body as AsyncIterable<Uint8Array>) {
      if (!(chunk instanceof Uint8Array)) throw new Error('blob stream yielded a non-byte chunk');
      for (let offset = 0; offset < chunk.byteLength; offset += chunkBytes) {
        const slice = chunk.subarray(offset, Math.min(offset + chunkBytes, chunk.byteLength));
        if (limit !== undefined && served + slice.byteLength > limit) {
          throw new Error(`pinned version ${ref.versionId} returned more bytes than the requested range`);
        }
        served += slice.byteLength;
        yield slice;
      }
    }
    if (limit !== undefined && served !== limit) {
      throw new Error(`pinned version ${ref.versionId} returned a short range`);
    }
  }

  const store: BlobVersionStore = {
    versioning: true,
    openVersionStream: readVersion,
    async putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef> {
      assertBlobKey(key);
      const snapshot = cloneBlobBytes(bytes);
      verifyBytesForKey(key, snapshot);
      const sha256 = digestOfKey(key);
      if (sha256 === undefined) throw new Error(`invalid blob key digest: ${key}`);
      let versionId: string | undefined;
      try {
        const out = await client.send(new PutObjectCommand({ Bucket: bucket, Key: key,
          Body: snapshot, ContentLength: snapshot.byteLength, IfNoneMatch: '*' }));
        versionId = typeof out.VersionId === 'string' && VERSION_ID.test(out.VersionId) ? out.VersionId : undefined;
      } catch (error) {
        // Create-only: an identical retry is idempotent, different bytes are
        // refused below by digest verification of the resident version.
        if (errorName(error) !== 'PreconditionFailed') throw error;
        versionId = await currentVersion(key);
      }
      if (versionId === undefined) {
        throw new Error(`S3 bucket versioning is required to publish a verified blob: ${key}`);
      }
      const ref: VerifiedBlobRef = { key, versionId, sha256, byteLength: snapshot.byteLength };
      const verified = await digestOfStream(readVersion(ref));
      if (verified.sha256 !== ref.sha256 || verified.byteLength !== ref.byteLength) {
        throw new PublicationDigestMismatchError(
          `publication digest mismatch for ${key}: stored ${verified.sha256} (${verified.byteLength} bytes)`);
      }
      return ref;
    },
  };
  return store;
}
