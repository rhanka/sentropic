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
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, type S3Client,
} from '@aws-sdk/client-s3';
import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';
import { verifyBytesForKey } from '../server/blob-bridge.js';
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

/** The response metadata of a pinned read that must agree with the reference. */
interface PinnedResponse {
  ContentLength?: number;
  ContentRange?: string;
  VersionId?: string;
  $metadata?: { httpStatusCode?: number };
}

/** Bytes a pinned response must deliver: the range length, or the whole object. */
function pinnedLength(ref: VerifiedBlobRef, range?: BlobRange): number {
  return range === undefined ? ref.byteLength : range.endInclusive - range.start + 1;
}

/**
 * Pre-flight request shape: a negative, fractional, reversed or out-of-bounds
 * range cannot describe a slice of the pinned object, so it is refused before
 * any I/O instead of being answered by whatever the backend makes of it.
 */
function assertPinnedRead(ref: VerifiedBlobRef, range?: BlobRange): void {
  if (!Number.isSafeInteger(ref.byteLength) || ref.byteLength < 0) {
    throw new Error(`blob reference for ${ref.key} has no usable length`);
  }
  if (range === undefined) return;
  const { start, endInclusive } = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(endInclusive) || start < 0 ||
    endInclusive < start || endInclusive >= ref.byteLength) {
    throw new Error(`pinned version ${ref.versionId} was asked for an invalid byte range`);
  }
}

/**
 * The single place where a pinned response is believed. A backend that answers
 * another version, no version at all, a whole object for a range, another
 * range or another length is refused here, before any byte of its body is
 * served, so both readers and the publication read-back share one check.
 */
function validatePinnedResponse(ref: VerifiedBlobRef, out: PinnedResponse, range?: BlobRange): void {
  const expectedLength = pinnedLength(ref, range);
  const expectedRange = range === undefined ? undefined : `bytes ${range.start}-${range.endInclusive}/${ref.byteLength}`;
  const status = range === undefined ? 200 : 206;
  const problems: string[] = [];
  if (!isImmutableVersionId(out.VersionId)) problems.push('absent version identity');
  else if (out.VersionId !== ref.versionId) problems.push(`version ${out.VersionId} is not the pinned version`);
  if (out.$metadata?.httpStatusCode !== status) problems.push(`status ${String(out.$metadata?.httpStatusCode)} is not ${status}`);
  if (out.ContentRange !== expectedRange) {
    problems.push(`content range ${String(out.ContentRange)} is not ${String(expectedRange)}`);
  }
  if (out.ContentLength !== expectedLength) problems.push(`length ${String(out.ContentLength)} is not ${expectedLength}`);
  if (problems.length > 0) {
    throw new Error(`pinned version ${ref.versionId} returned an unverified response: ${problems.join(', ')}`);
  }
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
    assertPinnedRead(ref, range);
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
    const expected = pinnedLength(ref, range);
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
            // Cancellation ends the split: no slice of an already buffered
            // source chunk outlives the cancel.
            if (closed) return;
            const slice = value.subarray(offset, Math.min(offset + chunkBytes, value.byteLength));
            if (served + slice.byteLength > expected) {
              throw new Error(`pinned version ${ref.versionId} returned more bytes than the pinned response length`);
            }
            served += slice.byteLength;
            yield slice;
          }
        }
        if (!closed && served !== expected) {
          throw new Error(`pinned version ${ref.versionId} returned fewer bytes than the pinned response length`);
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
    try {
      validatePinnedResponse(ref, out, range);
      return body;
    } catch (error) {
      await body.cancel();
      throw error;
    }
  }

  /** Both readers and the publication read-back go through the same check. */
  async function* readVersion(ref: VerifiedBlobRef, range?: BlobRange): AsyncIterable<Uint8Array> {
    yield* (await openVersionBody(ref, range)).stream;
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
    if (!isImmutableVersionId(out.VersionId) || out.VersionId !== ref.versionId) {
      throw new Error(`pinned version ${ref.versionId} for ${ref.key} answered another version identity`);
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
          Body: bytes, ContentLength: bytes.byteLength, IfNoneMatch: '*' }));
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
  };
  return store;
}

/**
 * N12 — one capped read of bucket-trusted control metadata. Delivered bytes are
 * counted as they arrive, so a backend that ignores `Range` or understates the
 * length still cannot make this read materialize more than the cap; an oversized
 * declaration is refused before the first pull, and every refusal path releases
 * the response.
 */
async function readCappedText(body: unknown, cap: number, label: string, declared?: number): Promise<string> {
  const reader = body instanceof ReadableStream ? body.getReader() : undefined;
  const iterator = reader === undefined && body !== null && typeof body === 'object'
    ? (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]?.()
    : undefined;
  if (reader === undefined && iterator === undefined) throw new Error(`${label} has no body`);
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    if (reader !== undefined) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    } else {
      if (body instanceof Readable) body.destroy();
      await iterator?.return?.().catch(() => undefined);
    }
  };
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    // A declared length beyond the cap is refused before the first pull, and
    // the body is released by the `finally` below like every other refusal.
    if (typeof declared === 'number' && declared > cap + 1) throw new Error(`${label} exceeds its size cap`);
    for (;;) {
      const step = await (reader !== undefined ? reader.read() : iterator!.next());
      if (step.done === true) break;
      const value = step.value;
      if (!(value instanceof Uint8Array)) throw new Error(`${label} yielded a non-byte chunk`);
      total += value.byteLength;
      if (total > cap) throw new Error(`${label} exceeds its size cap`);
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await release();
  }
  return text;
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
      // never user content. One explicit byte range asks for a bounded
      // transfer, but the cap is enforced on the bytes actually delivered, so a
      // backend that ignores the range or understates the length still cannot
      // make this read materialize an oversized response.
      out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key,
        Range: `bytes=0-${CUTOVER_MARKER_MAX_BYTES}` }));
    } catch (error) {
      if (MISSING_OBJECT_NAMES.has(errorName(error))) return undefined;
      throw error;
    }
    const text = await readCappedText(out.Body, CUTOVER_MARKER_MAX_BYTES,
      'pinned publication cutover marker', out.ContentLength);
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
    async delete(releaseId: string): Promise<void> {
      // Compensation only: callers invoke this for a release that provably
      // never committed. S3 deletes are idempotent, so a missing sidecar is
      // already compensated.
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: keyFor(releaseId) }));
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
