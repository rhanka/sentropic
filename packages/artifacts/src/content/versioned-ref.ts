/**
 * M3 — verified blob references (design r2 §4.1/§4.3).
 *
 * A published blob reference names the storage key, the immutable object
 * version, the verified full-content SHA-256 and the byte length. The digest
 * is carried by the digest-addressed key, so a reference that disagrees with
 * its key is refused rather than repaired. Serving a reference never hashes
 * the object again and never falls back to the latest version.
 */
import { createHash } from 'node:crypto';
import { blobDigestOfKey } from '../server/publication.js';

export interface VerifiedBlobRef {
  /** Digest-addressed blob key. */
  readonly key: string;
  /** Immutable storage version identity (S3 VersionId). */
  readonly versionId: string;
  /** Verified full-content digest, `sha256:<64 lowercase hex>`. */
  readonly sha256: string;
  readonly byteLength: number;
}

/** Inclusive byte range; absent means the whole object. */
export interface BlobRange {
  readonly start: number;
  readonly endInclusive: number;
}

/** Version-pinned, single-pass reader. Never materializes a whole object. */
export interface VersionedBlobReader {
  openVersionStream(ref: VerifiedBlobRef, range?: BlobRange): AsyncIterable<Uint8Array>;
}

/** Publishes once and verifies the exact destination version before release. */
export interface VersionedBlobWriter {
  putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef>;
}

export interface BlobVersionStore extends VersionedBlobReader, VersionedBlobWriter {
  readonly versioning: true;
}

const VERSION_ID = /^[\x21-\x7e]{1,1024}$/;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

export class PinnedVersionMissingError extends Error {
  readonly code = 'pinned_version_missing';
  constructor(message = 'pinned blob version is missing') {
    super(message);
    this.name = 'PinnedVersionMissingError';
  }
}

export class PublicationDigestMismatchError extends Error {
  readonly code = 'publication_digest_mismatch';
  constructor(message = 'published blob digest does not match its key') {
    super(message);
    this.name = 'PublicationDigestMismatchError';
  }
}

export function isBlobVersionStore(value: unknown): value is BlobVersionStore {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<BlobVersionStore>;
  return candidate.versioning === true && typeof candidate.openVersionStream === 'function' &&
    typeof candidate.putVerifiedBlob === 'function';
}

/** Fail-closed parse of a persisted reference; `undefined` means "not verified". */
export function parseVerifiedBlobRef(value: unknown): VerifiedBlobRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const { key, versionId, sha256, byteLength } = record;
  if (typeof key !== 'string' || typeof versionId !== 'string' || typeof sha256 !== 'string') return undefined;
  if (!VERSION_ID.test(versionId) || !SHA256.test(sha256) || !Number.isSafeInteger(byteLength) || (byteLength as number) < 0) {
    return undefined;
  }
  let expected: string;
  try {
    expected = blobDigestOfKey(key);
  } catch {
    return undefined;
  }
  if (expected !== sha256) return undefined;
  return { key, versionId, sha256, byteLength: byteLength as number };
}

/**
 * Reference carried by one manifest entry, or `undefined` when the entry does
 * not pin an immutable version (an unverified historical reference).
 */
export function pinnedRefFor(key: string, entry: unknown): VerifiedBlobRef | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const record = entry as { digest?: unknown; size?: unknown; versionId?: unknown };
  if (typeof record.digest !== 'string' || typeof record.versionId !== 'string') return undefined;
  return parseVerifiedBlobRef({ key, versionId: record.versionId, sha256: record.digest, byteLength: record.size });
}

const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** One streaming SHA-256 pass: no concatenation, one chunk held at a time. */
export async function digestOfStream(source: AsyncIterable<Uint8Array>): Promise<{ sha256: string; byteLength: number }> {
  const hash = createHash('sha256');
  let byteLength = 0;
  for await (const chunk of source) {
    if (!(chunk instanceof Uint8Array)) throw new Error('blob stream yielded a non-byte chunk');
    hash.update(chunk);
    byteLength += chunk.byteLength;
  }
  return { sha256: `sha256:${hash.digest('hex')}`, byteLength };
}

/** Digest carried by a digest-addressed key, or `undefined` for a foreign key. */
export function digestOfKey(key: string): string | undefined {
  try {
    const digest = blobDigestOfKey(key);
    return HEX_DIGEST.test(digest.slice(7)) ? digest : undefined;
  } catch {
    return undefined;
  }
}
