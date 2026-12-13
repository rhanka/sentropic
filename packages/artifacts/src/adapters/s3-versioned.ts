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
  CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { verifyBytesForKey } from '../server/blob-bridge.js';
import { blobDigestOfKey } from '../server/publication.js';
import type { ReleaseReferencesStore } from '../server/publication.js';
import type { VersionReferencesPort } from '../content/handler.js';
import {
  digestOfStream, isImmutableVersionId, parsePinCutoverMarker, PinnedVersionMissingError, PublicationDigestMismatchError,
  type BlobRange, type BlobVersionStore, type OpenVersionBody, type VerifiedBlobRef, type VersionedReferenceDocument,
} from '../content/versioned-ref.js';

const BLOB_KEY_PATTERN = /^artifacts\/[A-Za-z0-9_-]+\/blobs\/sha256\/[0-9a-f]{64}$/;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MISSING_VERSION_NAMES = new Set(['NoSuchVersion', 'NoSuchKey', 'NotFound', '404']);
const MISSING_OBJECT_NAMES = new Set(['NoSuchKey', 'NotFound', '404']);
/** N12 — hard cap for the bucket-trusted cutover marker (~40 bytes in practice). */
const CUTOVER_MARKER_MAX_BYTES = 4096;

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
      return isImmutableVersionId(out.VersionId) ? out.VersionId : undefined;
    } catch (error) {
      if (MISSING_VERSION_NAMES.has(errorName(error))) return undefined;
      throw error;
    }
  }

  async function getVersion(ref: VerifiedBlobRef, range?: BlobRange) {
    if (!isImmutableVersionId(ref.versionId)) throw new PinnedVersionMissingError('blob reference pins no version');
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
    return { ...out, Body: out.Body };
  }

  function versionBody(body: Awaited<ReturnType<typeof getVersion>>['Body'], ref: VerifiedBlobRef,
    range?: BlobRange): OpenVersionBody {
    const limit = range === undefined ? undefined : range.endInclusive - range.start + 1;
    const reader = body instanceof ReadableStream ? body.getReader() : undefined;
    const iterator = reader === undefined ? (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]() : undefined;
    let closed = false;
    async function cancel() {
      if (closed) return;
      closed = true;
      if (reader) {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
      } else {
        if (body instanceof Readable) body.destroy();
        await iterator?.return?.().catch(() => undefined);
      }
    }
    async function* chunks() {
      let served = 0;
      try {
        while (!closed) {
          let step: { done?: boolean; value?: Uint8Array };
          try {
            step = await (reader ? reader.read() : iterator!.next());
          } catch (error) {
            // A read interrupted by cancellation ends the stream: it is not a
            // transport failure, and repeating the cancel stays a no-op.
            if (closed) return;
            throw error;
          }
          if (closed || step.done === true) break;
          const value = step.value;
          if (!(value instanceof Uint8Array)) throw new Error('blob stream yielded a non-byte chunk');
          for (let offset = 0; offset < value.byteLength; offset += chunkBytes) {
            const slice = value.subarray(offset, Math.min(offset + chunkBytes, value.byteLength));
            if (limit !== undefined && served + slice.byteLength > limit) {
              throw new Error(`pinned version ${ref.versionId} returned more bytes than the requested range`);
            }
            served += slice.byteLength;
            yield slice;
          }
        }
        if (!closed && limit !== undefined && served !== limit) {
          throw new Error(`pinned version ${ref.versionId} returned a short range`);
        }
      } finally {
        await cancel();
      }
    }
    return { stream: chunks(), cancel };
  }

  async function openVersionBody(ref: VerifiedBlobRef, range?: BlobRange): Promise<OpenVersionBody> {
    const out = await getVersion(ref, range);
    const body = versionBody(out.Body, ref, range);
    const expectedLength = range === undefined ? ref.byteLength : range.endInclusive - range.start + 1;
    const expectedRange = range === undefined ? undefined : `bytes ${range.start}-${range.endInclusive}/${ref.byteLength}`;
    if (out.$metadata.httpStatusCode !== (range === undefined ? 200 : 206) || out.ContentRange !== expectedRange ||
      (out.ContentLength !== undefined && out.ContentLength !== expectedLength)) {
      await body.cancel();
      throw new Error(`pinned version ${ref.versionId} returned unverified response lengths`);
    }
    return body;
  }

  async function* readVersion(ref: VerifiedBlobRef, range?: BlobRange): AsyncIterable<Uint8Array> {
    const out = await getVersion(ref, range);
    yield* versionBody(out.Body, ref, range).stream;
  }

  /** Pinned existence check: one HEAD on the exact version, never a body read. */
  async function statVersion(ref: VerifiedBlobRef): Promise<{ byteLength: number }> {
    if (!isImmutableVersionId(ref.versionId)) throw new PinnedVersionMissingError('blob reference pins no version');
    let out;
    try {
      out = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: ref.key, VersionId: ref.versionId }));
    } catch (error) {
      if (MISSING_VERSION_NAMES.has(errorName(error))) {
        throw new PinnedVersionMissingError(`pinned version ${ref.versionId} for ${ref.key} is missing`);
      }
      throw error;
    }
    const byteLength = out.ContentLength;
    if (!Number.isSafeInteger(byteLength) || (byteLength as number) < 0) {
      throw new PinnedVersionMissingError(`pinned version ${ref.versionId} for ${ref.key} has no length`);
    }
    return { byteLength: byteLength as number };
  }

  const store: BlobVersionStore = {
    versioning: true,
    openVersionStream: readVersion,
    openVersionBody,
    statVersion,
    /** `bytes` stays the caller's buffer: no second full-object allocation. */
    async putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef> {
      assertBlobKey(key);
      const sha256 = verifyBytesForKey(key, bytes);
      let versionId: string | undefined;
      try {
        const out = await client.send(new PutObjectCommand({ Bucket: bucket, Key: key,
          Body: bytes, ContentLength: bytes.byteLength, IfNoneMatch: '*',
          // N8 — store the verified checksum as object metadata so a later
          // stat binds digest to version without reading the object.
          ChecksumSHA256: Buffer.from(sha256.slice(7), 'hex').toString('base64') }));
        versionId = isImmutableVersionId(out.VersionId) ? out.VersionId : undefined;
      } catch (error) {
        // Create-only: an identical retry is idempotent, different bytes are
        // refused below by digest verification of the resident version.
        if (errorName(error) !== 'PreconditionFailed') throw error;
        versionId = await currentVersion(key);
      }
      if (versionId === undefined) {
        throw new Error(`S3 bucket versioning is required to publish a verified blob: ${key}`);
      }
      const ref: VerifiedBlobRef = { key, versionId, sha256, byteLength: bytes.byteLength };
      const verified = await digestOfStream(readVersion(ref));
      if (verified.sha256 !== ref.sha256 || verified.byteLength !== ref.byteLength) {
        throw new PublicationDigestMismatchError(
          `publication digest mismatch for ${key}: stored ${verified.sha256} (${verified.byteLength} bytes)`);
      }
      return ref;
    },
    /**
     * M4 wiring — publish one staged version at its CAS key. The exact source
     * version is copied server-side (no bytes enter this process), the new
     * destination version is captured, and one streaming read-back must match
     * the staged digest and length before the reference is returned.
     */
    async putVerifiedStagedBlob(key: string, source: VerifiedBlobRef): Promise<VerifiedBlobRef> {
      assertBlobKey(key);
      if (blobDigestOfKey(key) !== source.sha256) {
        throw new Error(`staged digest ${source.sha256} does not name destination key ${key}`);
      }
      if (!isImmutableVersionId(source.versionId)) {
        throw new PinnedVersionMissingError('staged reference pins no version');
      }
      const copySource = `${bucket}/${source.key.split('/').map(encodeURIComponent).join('/')}?versionId=${encodeURIComponent(source.versionId)}`;
      const out = await client.send(new CopyObjectCommand({ Bucket: bucket, Key: key, CopySource: copySource }));
      // Only the copy answer attributes a destination version to this
      // operation. A HEAD answers whatever version the key holds now, which
      // a concurrent writer may already have replaced, so falling back to it
      // would pin a version this copy did not create.
      if (!isImmutableVersionId(out.VersionId)) {
        throw new PinnedVersionMissingError(`copy of ${source.key} answered no destination version for ${key}`);
      }
      const versionId = out.VersionId;
      const ref: VerifiedBlobRef = { key, versionId, sha256: source.sha256, byteLength: source.byteLength };
      const verified = await digestOfStream(readVersion(ref));
      if (verified.sha256 !== ref.sha256 || verified.byteLength !== ref.byteLength) {
        throw new PublicationDigestMismatchError(
          `publication digest mismatch for ${key}: stored ${verified.sha256} (${verified.byteLength} bytes), staged ${ref.sha256}`);
      }
      return ref;
    },
  };
  return store;
}

export interface S3VersionedReferencesOptions {
  client: Pick<S3Client, 'send'>;
  bucket: string;
  /** Storage scope owning the releases; ignored when `keyFor` is supplied. */
  scopeId?: string;
  /** Sidecar key of one release (default `artifacts/<scope>/releases/<id>/versions.json`). */
  keyFor?: (releaseId: string) => string;
  /** Cutover marker key (default `artifacts/<scope>/pin-cutover.json`). */
  cutoverKey?: string;
}

/**
 * Create-only sidecar store for verified release references (owner decision
 * 2026-12-11): the document is written once, before the release is visible,
 * and an existing sidecar is never replaced. Reads answer `undefined` only
 * when the release has no sidecar; a malformed body throws so the handler
 * fails closed instead of falling back to manifest pins.
 *
 * N4 — the same store keeps the cutover marker: the instant of the first
 * pinned publication, written once per scope. A release is historical only
 * when it predates that marker, so losing a sidecar never downgrades a
 * release that was published with verified references.
 */
export function createS3VersionedReferences(
  options: S3VersionedReferencesOptions,
): ReleaseReferencesStore & VersionReferencesPort {
  const { client, bucket } = options;
  const keyFor = options.keyFor ?? ((releaseId: string) => {
    if (options.scopeId === undefined) throw new Error('S3 references need a scope id or a key function');
    return `artifacts/${options.scopeId}/releases/${releaseId}/versions.json`;
  });
  const cutoverKey = options.cutoverKey ??
    (options.scopeId === undefined ? undefined : `artifacts/${options.scopeId}/pin-cutover.json`);
  const markerKey = (): string => {
    if (cutoverKey === undefined) throw new Error('S3 references need a scope id or a cutover key');
    return cutoverKey;
  };
  const readCutover = async (): Promise<unknown> => {
    const key = markerKey();
    let out;
    try {
      // N12: the marker is bucket-trusted control metadata of about 40 bytes,
      // never user content. One explicit byte range bounds the transfer, and
      // the declared length is checked before the body is materialized, so an
      // accidentally oversized object never lands in memory whole.
      out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key,
        Range: `bytes=0-${CUTOVER_MARKER_MAX_BYTES}` }));
    } catch (error) {
      if (MISSING_OBJECT_NAMES.has(errorName(error))) return undefined;
      throw error;
    }
    const declared = (out as { ContentLength?: unknown }).ContentLength;
    if (typeof declared === 'number' && declared > CUTOVER_MARKER_MAX_BYTES + 1) {
      throw new Error('pinned publication cutover marker exceeds its size cap');
    }
    const text = await out.Body?.transformToString();
    if (typeof text !== 'string') throw new Error('pinned publication cutover marker has no body');
    if (Buffer.byteLength(text, 'utf8') > CUTOVER_MARKER_MAX_BYTES) {
      throw new Error('pinned publication cutover marker exceeds its size cap');
    }
    return JSON.parse(text) as unknown;
  };
  return {
    async create(document: VersionedReferenceDocument): Promise<boolean> {
      const key = keyFor(document.releaseId);
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, IfNoneMatch: '*',
          ContentType: 'application/json', Body: new TextEncoder().encode(JSON.stringify(document)),
        }));
        return true;
      } catch (error) {
        if (errorName(error) === 'PreconditionFailed') return false;
        throw error;
      }
    },
    async read(releaseId: string): Promise<unknown> {
      const key = keyFor(releaseId);
      let out;
      try {
        out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      } catch (error) {
        if (MISSING_OBJECT_NAMES.has(errorName(error))) return undefined;
        throw error;
      }
      const text = await out.Body?.transformToString();
      if (typeof text !== 'string') throw new Error(`verified references for ${releaseId} have no body`);
      return JSON.parse(text) as unknown;
    },
    async ensureCutover(cutoverAt: string): Promise<string> {
      const marker = parsePinCutoverMarker({ cutoverAt });
      if (marker === undefined) throw new Error('pinned publication cutover marker is not canonical');
      const key = markerKey();
      try {
        await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, IfNoneMatch: '*',
          ContentType: 'application/json', Body: new TextEncoder().encode(JSON.stringify({ cutoverAt: marker.cutoverAt })),
        }));
        return marker.cutoverAt;
      } catch (error) {
        // The first marker wins and is authoritative: read it back instead
        // of trusting this caller's clock. Unreadable means fail closed.
        if (errorName(error) !== 'PreconditionFailed') throw error;
        const recorded = parsePinCutoverMarker(await readCutover());
        if (recorded === undefined) throw new Error('recorded cutover marker is unreadable');
        return recorded.cutoverAt;
      }
    },
    readCutover,
  };
}
