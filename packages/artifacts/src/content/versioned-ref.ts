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

/** An opened response that can be released before any of its bytes are read. */
export interface OpenVersionBody {
  readonly stream: AsyncIterable<Uint8Array>;
  cancel(): Promise<void>;
}

/**
 * An opened unversioned object body (N4 compatibility read). `byteLength` is
 * the length of the whole object, so a bounded range read still proves the
 * stored object is the file the release manifest describes.
 */
export interface OpenedBlobBody extends OpenVersionBody {
  readonly byteLength: number;
}

/**
 * Version-pinned, single-pass reader. Never materializes a whole object.
 * `statVersion` answers an existence/length question without opening a body.
 */
export interface VersionedBlobReader {
  openVersionStream(ref: VerifiedBlobRef, range?: BlobRange): AsyncIterable<Uint8Array>;
  openVersionBody?(ref: VerifiedBlobRef, range?: BlobRange): Promise<OpenVersionBody>;
  statVersion?(ref: VerifiedBlobRef): Promise<{ readonly byteLength: number }>;
}

/** Publishes once and verifies the exact destination version before release. */
export interface VersionedBlobWriter {
  putVerifiedBlob(key: string, bytes: Uint8Array): Promise<VerifiedBlobRef>;
  /**
   * M4 wiring — publishes one already-staged version at a digest-addressed
   * destination: the exact source version is copied server-side and the
   * destination version is verified by streaming read-back before it is
   * returned. Absent means the store cannot publish staged content, and
   * staged publication input fails closed instead of falling back to bytes.
   */
  putVerifiedStagedBlob?(key: string, source: VerifiedBlobRef): Promise<VerifiedBlobRef>;
}

export interface BlobVersionStore extends VersionedBlobReader, VersionedBlobWriter {
  readonly versioning: true;
}

const VERSION_ID = /^[\x21-\x7e]{1,1024}$/;
/** S3 answers the literal `null` when versioning is suspended on the bucket. */
const NULL_VERSION = /^null$/i;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

/**
 * A usable immutable version identity. The null version names no immutable
 * object, so it is refused at publication, parsing, backfill and serving
 * alike instead of being treated as a pin.
 */
export function isImmutableVersionId(value: unknown): value is string {
  return typeof value === 'string' && VERSION_ID.test(value) && !NULL_VERSION.test(value);
}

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
  if (!isImmutableVersionId(versionId) || !SHA256.test(sha256) || !Number.isSafeInteger(byteLength) || (byteLength as number) < 0) {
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

/**
 * Create-only per-release sidecar (owner decision 2026-12-11): the verified
 * references of one release, kept out of the manifest so release identity,
 * manifest digest and idempotency hash never change.
 */
export interface VersionedReferenceEntry {
  readonly versionId: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface VersionedReferenceDocument {
  readonly releaseId: string;
  readonly refs: Readonly<Record<string, VersionedReferenceEntry>>;
}

/** Fail-closed parse of a persisted sidecar; `undefined` means "not verified". */
export function parseVersionedReferenceDocument(value: unknown): VersionedReferenceDocument | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { releaseId, refs } = value as { releaseId?: unknown; refs?: unknown };
  if (typeof releaseId !== 'string' || releaseId.length === 0) return undefined;
  if (typeof refs !== 'object' || refs === null || Array.isArray(refs)) return undefined;
  const entries: Record<string, VersionedReferenceEntry> = {};
  for (const [path, raw] of Object.entries(refs as Record<string, unknown>)) {
    if (path.length === 0) return undefined;
    if (typeof raw !== 'object' || raw === null) return undefined;
    const { versionId, sha256, byteLength } = raw as { versionId?: unknown; sha256?: unknown; byteLength?: unknown };
    if (!isImmutableVersionId(versionId)) return undefined;
    if (typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
    if (!Number.isSafeInteger(byteLength) || (byteLength as number) < 0) return undefined;
    entries[path] = { versionId, sha256, byteLength: byteLength as number };
  }
  return { releaseId, refs: entries };
}

/** Reference for one manifest path, resolved from a verified sidecar only. */
export function referenceFromDocument(document: VersionedReferenceDocument, path: string,
  key: string): VerifiedBlobRef | undefined {
  const entry = document.refs[path];
  if (entry === undefined) return undefined;
  return parseVerifiedBlobRef({ key, versionId: entry.versionId, sha256: entry.sha256, byteLength: entry.byteLength });
}

/**
 * N4 — the recorded boundary between pre-pinned and pinned publication. A
 * release is legacy only when its publication time precedes this marker:
 * sidecar absence alone never licenses the compatibility path.
 */
export interface PinCutoverMarker {
  /** ISO-8601 instant of the first pinned publication. */
  readonly cutoverAt: string;
}

const CANONICAL_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Fail-closed parse of a canonical UTC instant (`toISOString()` form) into
 * epoch milliseconds; `undefined` means "not a canonical instant". Publication
 * always emits that form, so a merely parseable timestamp can only come from
 * external or migrated state and must never move a boundary or license a path.
 */
export function parseCanonicalInstant(value: unknown): number | undefined {
  if (typeof value !== 'string' || !CANONICAL_UTC.test(value)) return undefined;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value) return undefined;
  return at;
}

/**
 * Fail-closed parse of a persisted marker; `undefined` means "not a marker".
 * Only the canonical UTC form publication emits (`toISOString()`) is
 * accepted: a merely parseable timestamp may depend on timezone or locale
 * rules, so it never licenses or moves the boundary.
 */
export function parsePinCutoverMarker(value: unknown): PinCutoverMarker | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { cutoverAt } = value as { cutoverAt?: unknown };
  if (parseCanonicalInstant(cutoverAt) === undefined) return undefined;
  return { cutoverAt: cutoverAt as string };
}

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
