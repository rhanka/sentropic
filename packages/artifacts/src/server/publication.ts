/**
 * L-5b — publication with intents-first commit (spec-v8 §9).
 *
 * Every commit records a `commit-release` intent before any external object
 * operation, writes blobs under digest-addressed keys, verifies final bytes
 * by read-back (digest first, then size) before the release is marked ready,
 * and CAS-promotes the current pointer. A failed step leaves the intent
 * pending and nothing visible; a lost CAS race is an explicit conflict (the
 * loser's blobs stay addressable orphans for L-5c GC, never a visible
 * release). Repeating a request with the same idempotency key returns the
 * one stored release. State and blob stores are ports; the memory doubles
 * serve unit tests and the Postgres/S3 adapters serve integration.
 */
import { createHash } from 'node:crypto';
import { assertBlobPrefix } from './blob-prefix.js';
import { canonicalManifest, manifestDigest } from '../codecs.js';
import type { JsonValue } from '../contracts.js';
import type { IntentStore } from './object-intents.js';
import type { IdempotencyStore } from './idempotency.js';
import { parseSourceRef, type SourceRef, type SourceStore } from './sources.js';
import { publicationLimits, validatePublicationFiles, type PublicationLimits } from './publication-limits.js';
import type { ArtifactAcl, ArtifactMetadata } from './access.js';
import type {
  BlobRange, BlobVersionStore, OpenedBlobBody, VersionedReferenceDocument, VersionedReferenceEntry,
} from '../content/versioned-ref.js';
import { ArtifactOperationError } from './failures.js';
import type { ArtifactState, ReleaseState } from './lifecycle.js';
import { createPostgresDeletionClaimStore, type RefcountStore } from './gc.js';
import type { CommandIdentity } from './command-identity.js';
import type {
  AuthorizeCommit,
  CommitLockFn,
  ArtifactCommitCoordinator,
  FinalizeRequest,
  FinalizeResult,
  FinalizeTxClient,
} from './commit/types.js';
export { DEFAULT_PUBLICATION_LIMITS, type PublicationLimits } from './publication-limits.js';

export interface ReleaseRecord {
  authorPrincipalId?: string | null;
  parentReleaseId?: string | null;
  revertedFromReleaseId?: string | null;
  releaseId: string;
  artifactId: string;
  manifestDigest: string;
  manifest: string;
  state: ReleaseState;
  createdAt: string;
}

export interface PublicationStateStore {
  putRelease(release: ReleaseRecord): Promise<void>;
  getRelease(releaseId: string): Promise<ReleaseRecord | undefined>;
  /** Full release history of one artifact, oldest first (creation order, then id). */
  listReleases(artifactId: string): Promise<ReleaseRecord[]>;
  getCurrentReleaseId(artifactId: string): Promise<string | undefined>;
  compareAndSwapCurrent(artifactId: string, expected: string | null, next: string): Promise<boolean>;
}

/**
 * CMF-S1 (CR-4) — bounded keyset page over a digest-addressed blob prefix.
 * `startAfter` resumes after a full key (exclusive); absent starts at the
 * prefix. Stores return at most `maxItems` keys (fewer under `maxEncodedBytes`
 * only when the caller trims; see `cutBlobKeysByBudget`); `hasMore` is true
 * when unreturned keys remain. Resume is by key, never by offset, so a
 * trimmed page replays exactly (bounded re-read, no skip, no duplication).
 * Enumerating the whole prefix still uses `listKeys` (GC/crash recovery).
 */
export interface BlobKeyPage {
  readonly maxItems: number;
  readonly maxEncodedBytes: number;
  readonly startAfter?: string;
}

export interface BlobKeyPageResult {
  readonly keys: string[];
  readonly hasMore: boolean;
}

export interface PublicationBlobStore {
  putBlob(key: string, bytes: Uint8Array): Promise<void>;
  getBlob(key: string): Promise<Uint8Array | undefined>;
  /**
   * M4 wiring (R1) — metadata of one stored blob without reading its bytes:
   * the length and, on a versioned bucket, the immutable version identity of
   * the current version. Absent means the store cannot pin a reference, so
   * reference-based resolution fails closed instead of reading the blob.
   */
  statBlob?(key: string): Promise<{ readonly byteLength: number; readonly versionId?: string;
    /** N8 — trusted, adapter-verified digest of the pinned current version
     * (storage metadata, e.g. an S3 checksum), when the store can vouch for
     * it. Absent means the store cannot bind digest to version by metadata,
     * and the guarded copy verification downstream carries the binding. */
    readonly sha256?: string } | undefined>;
  /**
   * Files parity LOT 2 §B.4: byte-range read (inclusive bounds). Optional:
   * the content handler falls back to getBlob + in-memory slicing.
   */
  getBlobRange?(key: string, start: number, endInclusive: number): Promise<Uint8Array | undefined>;
  /**
   * N4 — single-pass read of one object (whole, or one inclusive range) that
   * never materializes it. `byteLength` is the length of the whole object.
   * Absent means the store cannot stream, so the content handler refuses the
   * compatibility read instead of falling back to a whole-body read.
   */
  openBlobBody?(key: string, range?: BlobRange): Promise<OpenedBlobBody>;
  /** List keys under a prefix (orphan enumeration for crash recovery/GC). */
  listKeys(prefix: string): Promise<string[]>;
  /**
   * CMF-S1 (CR-4): bounded keyset page. Optional: the bridge
   * (`listBlobKeysPaged`) falls back to `listKeys` + in-memory slicing when
   * absent. Every in-repo store implements it.
   */
  listKeysPaged?(prefix: string, page: BlobKeyPage): Promise<BlobKeyPageResult>;
  /** Delete a key (strict: unknown keys fail so callers notice). */
  deleteBlob(key: string, transaction?: import('./commit/types.js').FinalizeTxClient): Promise<void>;
}

/**
 * Create-only store of the verified references of one release (owner decision
 * 2026-12-11). Written before a release becomes visible; never overwritten.
 */
export interface ReleaseReferencesStore {
  /** `false` means the release already has stored references: never replaced. */
  create(document: VersionedReferenceDocument): Promise<boolean>;
  /**
   * N4 — get-or-create the pinned-publication cutover of the storage scope
   * and return the authoritative recorded instant. Create-only: the first
   * marker wins and is returned to every later caller, so concurrent first
   * publications and skewed clocks publish at or after the boundary instead
   * of moving it. An unreadable recorded marker fails closed.
   */
  ensureCutover(cutoverAt: string): Promise<string>;
}

/** Derive the `sha256:<hex>` digest from a digest-addressed blob key. */
export function blobDigestOfKey(key: string): string {
  const hex = key.split('/').pop() ?? '';
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error(`invalid blob key: ${key}`);
  return `sha256:${hex}`;
}

/** In-memory state-store double for unit tests (synchronous CAS). */
export function createMemoryStateStore(): PublicationStateStore {
  const releases = new Map<string, ReleaseRecord>();
  const current = new Map<string, string>();
  return {
    putRelease(release: ReleaseRecord): Promise<void> {
      releases.set(release.releaseId, release);
      return Promise.resolve();
    },
    getRelease(releaseId: string): Promise<ReleaseRecord | undefined> {
      return Promise.resolve(releases.get(releaseId));
    },
    listReleases(artifactId: string): Promise<ReleaseRecord[]> {
      // Stable sort: createdAt ties keep insertion (creation) order.
      return Promise.resolve([...releases.values()]
        .filter((release) => release.artifactId === artifactId)
        .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)));
    },
    getCurrentReleaseId(artifactId: string): Promise<string | undefined> {
      return Promise.resolve(current.get(artifactId));
    },
    compareAndSwapCurrent(artifactId: string, expected: string | null, next: string): Promise<boolean> {
      const actual = current.get(artifactId) ?? null;
      if (actual !== expected) return Promise.resolve(false);
      current.set(artifactId, next);
      return Promise.resolve(true);
    },
  };
}

/** In-memory blob-store double for unit tests. */
export function createMemoryBlobStore(): PublicationBlobStore {
  const blobs = new Map<string, Uint8Array>();
  // One version identity per write, mirroring a versioned bucket: a later
  // overwrite of a key never reuses the version a reference already pinned.
  const versions = new Map<string, string>();
  // N8 — the digest this store verified for the bytes it accepted at write
  // time, answered as trusted stat metadata for the pinned current version.
  const digests = new Map<string, string>();
  let sequence = 0;
  const store: PublicationBlobStore = {
    putBlob(key: string, bytes: Uint8Array): Promise<void> {
      blobs.set(key, bytes);
      versions.set(key, `v-${++sequence}`);
      digests.set(key, `sha256:${shaHex(bytes)}`);
      return Promise.resolve();
    },
    getBlob(key: string): Promise<Uint8Array | undefined> {
      return Promise.resolve(blobs.get(key));
    },
    statBlob(key: string): Promise<{ readonly byteLength: number; readonly versionId: string;
      readonly sha256: string } | undefined> {
      const bytes = blobs.get(key);
      return Promise.resolve(bytes === undefined ? undefined
        : { byteLength: bytes.byteLength, versionId: versions.get(key)!, sha256: digests.get(key)! });
    },
    getBlobRange(key: string, start: number, endInclusive: number): Promise<Uint8Array | undefined> {
      const bytes = blobs.get(key);
      if (bytes === undefined || start < 0 || endInclusive < start) return Promise.resolve(undefined);
      return Promise.resolve(bytes.slice(start, Math.min(endInclusive + 1, bytes.length)));
    },
    async listKeys(prefix: string): Promise<string[]> {
      assertBlobPrefix(prefix);
      return [...blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
    },
    async listKeysPaged(prefix: string, page: BlobKeyPage): Promise<BlobKeyPageResult> {
      assertBlobPrefix(prefix);
      const ordered = [...blobs.keys()].filter((key) => key.startsWith(prefix)).sort();
      const start = page.startAfter === undefined ? 0 : (() => {
        if (!page.startAfter.startsWith(prefix)) throw new Error(`invalid blob page resume key: ${page.startAfter}`);
        const index = ordered.findIndex((key) => key > page.startAfter!);
        return index === -1 ? ordered.length : index;
      })();
      const keys = ordered.slice(start, start + page.maxItems);
      return { keys, hasMore: start + page.maxItems < ordered.length };
    },
    deleteBlob(key: string): Promise<void> {
      if (!blobs.has(key)) throw new Error(`unknown blob: ${key}`);
      blobs.delete(key);
      versions.delete(key);
      digests.delete(key);
      return Promise.resolve();
    },
  };
  return store;
}

/**
 * M4 wiring — one already-staged verified version: private staging key, its
 * immutable version, the full-content digest and the byte length. Internal
 * only: it is produced by the host's staged-content service, never accepted
 * from public caller-supplied parameters.
 */
export interface StagedPublicationRef {
  key: string;
  versionId: string;
  sha256: string;
  byteLength: number;
}

export interface PublicationFileInput {
  path: string;
  mimeType: string;
  /** Inline bytes, or exactly one staged reference instead (never both). */
  bytes?: Uint8Array;
  staged?: StagedPublicationRef;
}

export interface PublishInput {
  ownerId: string;
  storageScopeId: string;
  artifactId: string;
  profile: Record<string, JsonValue | undefined>;
  files: PublicationFileInput[];
  source?: SourceRef;
  idempotencyKey?: string;
  /** @deprecated Ignored; the server hashes release metadata and file digests. */
  paramsHash?: string;
}

export interface PublishResult {
  releaseId: string;
  manifest: string;
}

function shaHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface StagedBlob {
  entry: { path: string; digest: string; size: number; mimeType: string };
  key: string;
  /** Inline bytes; absent for a staged file, whose bytes stay in staging. */
  bytes?: Uint8Array;
  staged?: StagedPublicationRef;
}

/** Minimal shape needed for a read-back verification batch (uploads commit reuses this). */
export interface VerifyStagedBlobEntry {
  readonly key: string;
  readonly bytes: Uint8Array;
}

interface PreparedPublication {
  entries: StagedBlob[];
  digest: string;
  manifest: string;
}

/** Validate-free preparation shared by the split and finalized paths. */
function preparePublication(input: PublishInput, pinned = false): PreparedPublication {
  const entries = input.files.map((file) => {
    if (file.staged !== undefined) {
      // The staged reference already carries the verified digest and length;
      // the destination key is that digest, exactly as for inline bytes.
      return {
        entry: { path: file.path, digest: file.staged.sha256, size: file.staged.byteLength, mimeType: file.mimeType },
        key: `artifacts/${input.storageScopeId}/blobs/sha256/${file.staged.sha256.slice('sha256:'.length)}`,
        staged: file.staged,
      };
    }
    const hex = shaHex(file.bytes!);
    return {
      entry: { path: file.path, digest: `sha256:${hex}`, size: file.bytes!.length, mimeType: file.mimeType },
      key: `artifacts/${input.storageScopeId}/blobs/sha256/${hex}`,
      bytes: file.bytes,
    };
  });
  const body = {
    schemaVersion: 'artifacts/v1',
    artifactId: input.artifactId,
    storageScopeId: input.storageScopeId,
    ownerId: input.ownerId,
    profile: input.profile,
    // Durable per-release publication-mode evidence, sealed by the digest:
    // a pinned release stays pinned even if its sidecar and marker are lost.
    ...(pinned ? { publicationMode: 'pinned' } : {}),
    files: entries.map((e) => e.entry),
  };
  const digest = manifestDigest(body);
  const manifest = canonicalManifest({ ...body, digest });
  return { entries, digest, manifest };
}

/** Default bounded in-flight blob operations per publish batch. */
export const DEFAULT_BLOB_CONCURRENCY = 6;
/** Hard ceiling for the configurable blob concurrency: no unbounded parallelism. */
export const MAX_BLOB_CONCURRENCY = 8;

/** Resolve the bounded blob-operation concurrency: default 6, clamped to 8, never below 1. */
export function resolveBlobConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_BLOB_CONCURRENCY;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('invalid blob concurrency');
  return Math.min(value, MAX_BLOB_CONCURRENCY);
}

/** Deadline expiry is projected exactly like a provider timeout (failures.ts TIMEOUT_NAMES). */
function blobDeadlineError(): Error {
  const error = new Error('blob staging deadline exceeded');
  error.name = 'TimeoutError';
  return error;
}

export interface BlobPoolOptions {
  /** Resolved max operations in flight (1..MAX_BLOB_CONCURRENCY). */
  readonly concurrency: number;
  /** One deadline (epoch ms) shared by every operation of the batch; no new operation starts after it. */
  readonly deadlineAt?: number;
  /** Checked before each operation starts; a throw becomes the batch's first fatal error. */
  readonly beforeEach?: () => void | Promise<void>;
}

/**
 * Run one async operation per item with bounded concurrency. At most
 * `concurrency` operations are in flight at any time; every operation of the
 * batch shares the same `deadlineAt`; the first fatal error stops scheduling
 * (in-flight operations run to completion — the blob-store port has no abort
 * signal) and is rethrown unchanged, so the per-operation error projection is
 * identical to the sequential loop.
 */
export async function runBlobPool<T>(
  items: readonly T[],
  options: BlobPoolOptions,
  operation: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  let fatal: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (;;) {
      if (fatal !== undefined) return;
      if (options.deadlineAt !== undefined && Date.now() >= options.deadlineAt) {
        fatal = { error: blobDeadlineError() };
        return;
      }
      const index = next++;
      if (index >= items.length) return;
      try {
        if (options.beforeEach !== undefined) await options.beforeEach();
        await operation(items[index]);
      } catch (error) {
        fatal = { error };
        return;
      }
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency, items.length)) }, () => worker());
  await Promise.all(workers);
  if (fatal !== undefined) throw fatal.error;
}

export interface VerifyStagedOptions {
  /** Bounded in-flight read-backs; defaults to DEFAULT_BLOB_CONCURRENCY, clamped to MAX_BLOB_CONCURRENCY. */
  readonly concurrency?: number;
  /** Shared deadline (epoch ms) for the whole read-back batch. */
  readonly deadlineAt?: number;
}

/** Read-back verification shared by the split and finalized paths (bounded concurrency).
 *  Exported for files parity LOT 1: commit_upload re-verifies a promoted staging object
 *  through the same #907 bounded pool before pinning it. */
export async function verifyStagedBlobs<T extends VerifyStagedBlobEntry>(blobs: PublicationBlobStore,
  entries: readonly T[], options: VerifyStagedOptions = {}): Promise<void> {
  await runBlobPool(entries, {
    concurrency: resolveBlobConcurrency(options.concurrency),
    ...(options.deadlineAt === undefined ? {} : { deadlineAt: options.deadlineAt }),
  }, async ({ key, bytes }) => {
    const stored = await blobs.getBlob(key);
    if (stored === undefined || shaHex(stored) !== shaHex(bytes)) {
      throw new Error(`publication digest mismatch for ${key}: read-back failed`);
    }
    if (stored.length !== bytes.length) {
      throw new Error(`publication size mismatch for ${key}: read-back failed`);
    }
  });
}

export interface PublicationService {
  readonly limits?: Readonly<PublicationLimits>;
  /** The host source store participates in the idempotent commit when a source is supplied. */
  publish(input: PublishInput, sources?: SourceStore): Promise<PublishResult>;
  getCurrent(artifactId: string): Promise<ReleaseRecord | undefined>;
  getRelease(releaseId: string): Promise<ReleaseRecord | undefined>;
  /** Release history records (digest, manifest, createdAt) for list_versions. */
  listReleases(artifactId: string): Promise<ReleaseRecord[]>;
}

/** Create a publication service over injected stores (no driver imports). */
export function createPublicationService(deps: {
  state: PublicationStateStore;
  blobs: PublicationBlobStore;
  intents: IntentStore;
  idempotency?: IdempotencyStore;
  limits?: Partial<PublicationLimits>;
  /** Bounded in-flight blob read-backs per publish; default 6, clamped to 8. */
  blobConcurrency?: number;
  /** Versioned writer: every published blob is pinned and verified by read-back. */
  versions?: BlobVersionStore;
  /** Required with `versions`: stores the verified references before the release commits. */
  references?: ReleaseReferencesStore;
}): PublicationService {
  const limits = publicationLimits(deps.limits);
  const blobConcurrency = resolveBlobConcurrency(deps.blobConcurrency);
  if ((deps.versions === undefined) !== (deps.references === undefined)) {
    throw new Error('pinned publication needs both a versioned blob writer and a references store');
  }

  /** One staged PUT: pinned through the versioned writer when configured. */
  async function putStaged(pins: Map<string, VersionedReferenceEntry> | undefined, staged: StagedBlob): Promise<void> {
    if (staged.staged !== undefined) {
      if (deps.versions?.putVerifiedStagedBlob === undefined || pins === undefined) {
        throw new Error('staged publication requires a versioned blob store');
      }
      const ref = await deps.versions.putVerifiedStagedBlob(staged.key, staged.staged);
      pins.set(staged.entry.path, { versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength });
      return;
    }
    if (deps.versions === undefined || pins === undefined) {
      await deps.blobs.putBlob(staged.key, staged.bytes!);
      return;
    }
    const ref = await deps.versions.putVerifiedBlob(staged.key, staged.bytes!);
    pins.set(staged.entry.path, { versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength });
  }

  /** Authoritative cutover, established once per process before any pinned blob. */
  let recordedCutover: string | undefined;
  async function ensureCutover(nowMs: number): Promise<number> {
    recordedCutover ??= await deps.references!.ensureCutover(new Date(nowMs).toISOString());
    const at = Date.parse(recordedCutover);
    if (!Number.isFinite(at)) throw new Error('recorded cutover marker is unreadable');
    // Enforce the boundary on this release: a skewed or losing clock never
    // publishes before the marker, and equality is pinned-era.
    return Math.max(nowMs, at);
  }

  /** The sidecar is written before the release: no visible release without refs. */
  async function writeReferences(releaseId: string, pins: Map<string, VersionedReferenceEntry> | undefined): Promise<void> {
    if (deps.references === undefined) return;
    if (pins === undefined || pins.size === 0) throw new Error('pinned publication produced no verified references');
    const created = await deps.references.create({ releaseId, refs: Object.fromEntries(pins) });
    if (!created) throw new Error(`verified references for release ${releaseId} already exist`);
  }

  async function commitOnce(input: PublishInput, prepared: PreparedPublication, sources?: SourceStore): Promise<PublishResult> {
    const releaseId = crypto.randomUUID();
    const { entries, digest, manifest } = prepared;
    const createdAt = new Date(deps.references === undefined ? Date.now()
      : await ensureCutover(Date.now())).toISOString();
    const intent = await deps.intents.record('commit-release', {
      artifactId: input.artifactId,
      releaseId,
      manifestDigest: digest,
      blobKeys: entries.map((e) => e.key),
    });
    const pins = deps.versions === undefined ? undefined : new Map<string, VersionedReferenceEntry>();
    for (const staged of entries) {
      await putStaged(pins, staged);
    }
    // The versioned writer verified each destination version by one streaming
    // pass; the byte-array read-back only runs on the legacy store.
    // Legacy read-back only: a staged entry already threw in putStaged above.
    if (deps.versions === undefined) await verifyStagedBlobs(deps.blobs,
      entries as VerifyStagedBlobEntry[], { concurrency: blobConcurrency });
    await writeReferences(releaseId, pins);
    await deps.state.putRelease({
      releaseId,
      artifactId: input.artifactId,
      manifestDigest: digest,
      manifest,
      state: 'ready',
      createdAt,
    });
    const expected = (await deps.state.getCurrentReleaseId(input.artifactId)) ?? null;
    const won = await deps.state.compareAndSwapCurrent(input.artifactId, expected, releaseId);
    if (!won) {
      await deps.intents.markFailed(intent.intentId, 'commit race lost: explicit conflict');
      throw new Error(`publication conflict for ${input.artifactId}: concurrent commit won`);
    }
    if (input.source !== undefined) await sources!.putSource(input.artifactId, input.source);
    await deps.intents.complete(intent.intentId);
    return { releaseId, manifest };
  }

  return {
    limits,
    async publish(input: PublishInput, sources?: SourceStore): Promise<PublishResult> {
      validatePublicationFiles(input.files, limits);
      const source = input.source === undefined ? undefined : parseSourceRef(input.source);
      if (source !== undefined && sources === undefined) throw new Error('invalid publication: missing source store');
      input = { ...input, source, files: input.files.map((file) => file.staged !== undefined
        ? file : { ...file, bytes: new Uint8Array(file.bytes!) }) };
      const prepared = preparePublication(input, deps.versions !== undefined);
      const requestHash = createHash('sha256').update(JSON.stringify([prepared.digest, source ?? null])).digest('hex');
      if (input.idempotencyKey !== undefined && deps.idempotency !== undefined) {
        const { result } = await deps.idempotency.execute(
          JSON.stringify(['publish', input.ownerId, input.idempotencyKey]),
          requestHash,
          () => commitOnce(input, prepared, sources),
        );
        return result;
      }
      return commitOnce(input, prepared, sources);
    },
    async getCurrent(artifactId: string): Promise<ReleaseRecord | undefined> {
      const releaseId = await deps.state.getCurrentReleaseId(artifactId);
      if (releaseId === undefined) return undefined;
      const release = await deps.state.getRelease(releaseId);
      if (release === undefined) return undefined;
      return release;
    },
    async getRelease(releaseId: string): Promise<ReleaseRecord | undefined> {
      const release = await deps.state.getRelease(releaseId);
      if (release === undefined) return undefined;
      return release;
    },
    async listReleases(artifactId: string): Promise<ReleaseRecord[]> {
      return deps.state.listReleases(artifactId);
    },
  };
}

/**
 * L4 (immo #861) — guarded publication through the L3 atomic finalization
 * unit (spec r2 A3–A6).
 *
 * Blob bytes are staged and read-back-verified in preparation (no key lock
 * or leased connection spans S3 I/O). The unit then runs caller lifecycle /
 * ACL / pointer locks, provisional release + pointer + refcount writes, the
 * host guard after all waits (lifecycle-active + owner ACL + participant
 * approval), a single success insert with intent completion, and one COMMIT.
 * Denial or conflict rolls everything back: no release, pointer, receipt or
 * (transactional) refcount residue. Same caller key replays the winner.
 */

export type PublishDenialReason = 'denied' | 'revoked' | 'invalid_object';

export interface PublishAuthorizationInput {
  readonly lifecycleState: ArtifactState;
  readonly acl: ArtifactAcl | undefined;
  readonly actorId: string;
}

/**
 * Pure lifecycle/ACL predicate evaluated after the unit waits with fresh
 * reads. Owner-only publication: lifecycle mutations are owner-only across
 * the service, and grant-based publish rights stay a host/L5 decision.
 */
export function decidePublishAuthorization(
  input: PublishAuthorizationInput,
): { allowed: true } | { allowed: false; reason: PublishDenialReason } {
  if (input.lifecycleState === 'withdrawn') return { allowed: false, reason: 'revoked' };
  if (input.lifecycleState === 'deleted' || input.lifecycleState === 'purged') {
    return { allowed: false, reason: 'invalid_object' };
  }
  if (input.lifecycleState !== 'active') return { allowed: false, reason: 'revoked' };
  if (input.acl === undefined || input.acl.ownerId !== input.actorId) {
    return { allowed: false, reason: 'denied' };
  }
  return { allowed: true };
}

/** Transaction-scoped provisional writers for the finalized unit. */
export interface PublicationUnitWriter {
  /** Lock the artifact row, including when no pointer exists, then read the current release. */
  lockCurrent(artifactId: string): Promise<{ currentReleaseId: string | null; currentDigest: string | null }>;
  updateMetadata(artifactId: string, metadata: ArtifactMetadata): Promise<ArtifactMetadata>;
  readAuthorization(artifactId: string): Promise<{ state: ArtifactState; acl: ArtifactAcl | undefined }>;
  putSource(artifactId: string, source: SourceRef): Promise<void>;
  putRelease(release: ReleaseRecord): Promise<void>;
  registerBlob(storageScopeId: string, digest: string, size: number, placement?: 'db' | 'object'): Promise<void>;
  promoteCurrentLatestWins(artifactId: string, releaseId: string): Promise<void>;
  addReleaseRef(digest: string, holder: string): Promise<void>;
  completeIntent(intentId: string): Promise<void>;
}

/** PostgreSQL unit writer over the coordinator's leased client. */
export function createPostgresPublicationUnitWriter(client: FinalizeTxClient): PublicationUnitWriter {
  return {
    async lockCurrent(artifactId) {
      await client.query('SELECT id FROM artifacts.artifacts WHERE id = $1 FOR UPDATE', [artifactId]);
      const { rows } = await client.query<{ release_id: string; manifest_digest: string }>(
        `SELECT c.release_id, r.manifest_digest FROM artifacts.artifact_current c
         JOIN artifacts.releases r ON r.id = c.release_id WHERE c.artifact_id = $1`, [artifactId]);
      return { currentReleaseId: rows[0]?.release_id ?? null, currentDigest: rows[0]?.manifest_digest ?? null };
    },
    async updateMetadata(artifactId, metadata) {
      const { rows } = await client.query<{ metadata: ArtifactMetadata }>(
        `UPDATE artifacts.artifacts SET metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb
         WHERE id = $1 RETURNING metadata`, [artifactId, JSON.stringify(metadata)]);
      return rows[0]?.metadata ?? {};
    },
    async readAuthorization(artifactId: string) {
      const { rows } = await client.query<{ lifecycle_state: ArtifactState; owner_id: string }>(
        'SELECT lifecycle_state, owner_id FROM artifacts.artifacts WHERE id = $1', [artifactId],
      );
      const row = rows[0];
      return { state: row?.lifecycle_state ?? 'purged' as ArtifactState,
        acl: row === undefined ? undefined : { ownerId: row.owner_id, grants: [], isPublic: false,
          withdrawn: row.lifecycle_state === 'withdrawn' } };
    },
    async putSource(artifactId: string, source: SourceRef): Promise<void> {
      await client.query(
        `INSERT INTO artifacts.artifact_sources (artifact_id, kind, commit_tx, steps)
         VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT (artifact_id) DO UPDATE
         SET kind = EXCLUDED.kind, commit_tx = EXCLUDED.commit_tx, steps = EXCLUDED.steps`,
        [artifactId, source.kind, source.kind === 'base-commit' ? source.commit : null,
          source.kind === 'recipe' ? JSON.stringify(source.steps) : null],
      );
    },
    async putRelease(release: ReleaseRecord): Promise<void> {
      await client.query(
        `INSERT INTO artifacts.releases (id, artifact_id, manifest_digest, manifest, state, created_at,
          author_principal_id, parent_release_id, reverted_from_release_id)
         VALUES ($1, $2, $3, $4, 'ready', $5, $6, $7, $8)`,
        [release.releaseId, release.artifactId, release.manifestDigest, release.manifest, release.createdAt,
          release.authorPrincipalId ?? null, release.parentReleaseId ?? null, release.revertedFromReleaseId ?? null],
      );
    },
    async registerBlob(storageScopeId: string, digest: string, size: number, placement: 'db' | 'object' = 'object'): Promise<void> {
      await client.query(
        `INSERT INTO artifacts.blobs (storage_scope_id, digest, size, placement)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [storageScopeId, digest, size, placement],
      );
    },
    async promoteCurrentLatestWins(artifactId: string, releaseId: string): Promise<void> {
      // CR-3 latest-wins: last committer wins the pointer, no loser conflict.
      await client.query(
        `INSERT INTO artifacts.artifact_current (artifact_id, release_id)
         VALUES ($1, $2) ON CONFLICT (artifact_id) DO UPDATE SET release_id = EXCLUDED.release_id`,
        [artifactId, releaseId],
      );
    },
    async addReleaseRef(digest: string, holder: string): Promise<void> {
      await createPostgresDeletionClaimStore(client).withDigestLock(digest, async (claims) => {
        if (await claims.isClaimed(digest)) throw new Error(`blob scheduled for deletion: ${digest}`);
        await client.query(
          `INSERT INTO artifacts.blob_ref_holders (digest, holder)
           VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [digest, holder],
        );
      });
    },
    async completeIntent(intentId: string): Promise<void> {
      const { rowCount } = await client.query(
        `UPDATE artifacts.object_intents SET state = 'done', updated_at = now() WHERE id = $1
         AND state = 'pending' AND (NOT (payload ? 'cleanupDeadlineMs')
           OR (payload->>'cleanupDeadlineMs')::numeric > EXTRACT(EPOCH FROM clock_timestamp()) * 1000)`,
        [intentId],
      );
      if (rowCount === 0) throw new Error('preparation expired or abandoned; explicit retry required');
    },
  };
}

export interface GuardedPublishInput extends PublishInput {
  readonly expectedCurrentReleaseId?: string | null;
  readonly metadata?: ArtifactMetadata;
  readonly operation?: 'publish' | 'revert';
  /** Frozen trusted identity supplied by the host's L1 command normalizer. */
  readonly identity: CommandIdentity;
  readonly actorId: string;
  readonly policyRevision: string;
  /** Request-bound host approval guard; defaults to participant.checkApproval. */
  readonly authorizeCommit?: AuthorizeCommit;
  readonly callerKey?: string;
  readonly attemptId?: string;
  readonly invocationId?: string;
}

export interface GuardedPublicationDeps {
  readonly coordinator: ArtifactCommitCoordinator;
  readonly blobs: PublicationBlobStore;
  readonly intents: IntentStore;
  readonly createUnitWriter: (client: FinalizeTxClient) => PublicationUnitWriter;
  /** Host row locks in PARTICIPANT_LOCK_ORDER classes (PG FOR UPDATE; empty for memory). */
  readonly locks?: Partial<Record<'artifact-lifecycle' | 'acl' | 'current-pointer', CommitLockFn[]>>;
  /** Shared retention store: preparation pins and denial compensation. */
  readonly refs: RefcountStore;
  readonly noteAbandoned?: (attemptId: string) => void | Promise<void>;
  readonly cleanupWindowMs?: number;
  readonly limits?: Partial<PublicationLimits>;
  /** Bounded in-flight blob PUTs/read-backs per publish; default 6, clamped to 8. */
  readonly blobConcurrency?: number;
  /** Per-publish blob-staging budget in ms; one shared deadline for every concurrent blob operation. */
  readonly blobDeadlineMs?: number;
  /**
   * M3 — versioned publication: every staged blob is pinned and verified by one
   * streaming read-back, and its verified references are stored create-only
   * before the release commits. Both stores are configured together.
   */
  readonly versions?: BlobVersionStore;
  readonly references?: ReleaseReferencesStore;
  /**
   * CMF-S2 — DB placement promotion. Decides, per staged blob size, whether
   * the finalized `artifacts.blobs` row reads 'db' (bytes in `blob_bytes`)
   * instead of the default 'object'. Absent = 'object' (current behavior).
   * Promotion only; a publication never demotes a row (mode changes go
   * through placement migration).
   */
  readonly placementForSize?: (sizeBytes: number) => 'db' | 'object';
}

export interface GuardedPublicationService {
  replayFinalized(input: Omit<GuardedPublishInput, 'files' | 'source' | 'profile'>): Promise<FinalizeResult | undefined>;
  publishFinalized(input: GuardedPublishInput): Promise<FinalizeResult>;
}

const DEFAULT_CLEANUP_WINDOW_MS = 15 * 60 * 1000;

/** Create a publication service whose commits finalize through L3 ports. */
export function createGuardedPublicationService(deps: GuardedPublicationDeps): GuardedPublicationService {
  const limits = publicationLimits(deps.limits);
  const cleanupWindowMs = deps.cleanupWindowMs ?? DEFAULT_CLEANUP_WINDOW_MS;
  if (!Number.isSafeInteger(cleanupWindowMs) || cleanupWindowMs < 1) throw new Error('invalid preparation lifetime');
  const blobConcurrency = resolveBlobConcurrency(deps.blobConcurrency);
  const blobDeadlineMs = deps.blobDeadlineMs;
  if (blobDeadlineMs !== undefined && (!Number.isSafeInteger(blobDeadlineMs) || blobDeadlineMs < 1)) {
    throw new Error('invalid blob deadline');
  }
  if ((deps.versions === undefined) !== (deps.references === undefined)) {
    throw new Error('pinned publication needs both a versioned blob writer and a references store');
  }

  /** One staged PUT: pinned through the versioned writer when configured. */
  async function putStaged(pins: Map<string, VersionedReferenceEntry> | undefined, staged: StagedBlob): Promise<void> {
    if (staged.staged !== undefined) {
      if (deps.versions?.putVerifiedStagedBlob === undefined || pins === undefined) {
        throw new Error('staged publication requires a versioned blob store');
      }
      const ref = await deps.versions.putVerifiedStagedBlob(staged.key, staged.staged);
      pins.set(staged.entry.path, { versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength });
      return;
    }
    if (deps.versions === undefined || pins === undefined) {
      await deps.blobs.putBlob(staged.key, staged.bytes!);
      return;
    }
    const ref = await deps.versions.putVerifiedBlob(staged.key, staged.bytes!);
    pins.set(staged.entry.path, { versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength });
  }

  /** Authoritative cutover, established once per process before any pinned blob. */
  let recordedCutover: string | undefined;
  async function ensureCutover(nowMs: number): Promise<number> {
    recordedCutover ??= await deps.references!.ensureCutover(new Date(nowMs).toISOString());
    const at = Date.parse(recordedCutover);
    if (!Number.isFinite(at)) throw new Error('recorded cutover marker is unreadable');
    return Math.max(nowMs, at);
  }

  /** The sidecar is written before the release: no visible release without refs. */
  async function writeReferences(releaseId: string, pins: Map<string, VersionedReferenceEntry> | undefined): Promise<void> {
    if (deps.references === undefined) return;
    if (pins === undefined || pins.size === 0) throw new Error('pinned publication produced no verified references');
    const created = await deps.references.create({ releaseId, refs: Object.fromEntries(pins) });
    if (!created) throw new Error(`verified references for release ${releaseId} already exist`);
  }

  const guard = (client: () => FinalizeTxClient, authorizeCommit?: AuthorizeCommit): AuthorizeCommit => async (context, transaction) => {
    const { state, acl } = await deps.createUnitWriter(client()).readAuthorization(context.artifactId);
    const verdict = decidePublishAuthorization({ lifecycleState: state, acl, actorId: context.actorId });
    if (!verdict.allowed) {
      return {
        allowed: false,
        reason: verdict.reason,
        publicCode: 'access_denied',
        status: 403,
        retriable: false,
      };
    }
    const revision = await transaction.participant.readRevision();
    if (revision !== context.policyRevision) {
      return {
        allowed: false,
        reason: 'revoked',
        publicCode: 'access_denied',
        status: 403,
        retriable: false,
      };
    }
    if (authorizeCommit !== undefined) return authorizeCommit(context, transaction);
    const approval = await transaction.participant.checkApproval({ actorId: context.actorId, operation: context.operation });
    if (!approval.approved) {
      return { allowed: false, reason: approval.reason ?? 'denied', publicCode: 'access_denied', status: 403, retriable: false };
    }
    return { allowed: true, fence: transaction.participant.mintFence(revision, context.invocationId) };
  };

  return {
    async replayFinalized(input) {
      let client: FinalizeTxClient;
      return deps.coordinator.findReplayPrepared({ ...input.identity,
        scopeId: input.storageScopeId, invocationId: input.invocationId!, actorId: input.actorId,
        artifactId: input.artifactId, operation: input.operation ?? 'publish', policyRevision: input.policyRevision,
        receiptData: null, locks: { ...deps.locks, 'artifact-lifecycle': [
          async tx => { client = tx; await deps.createUnitWriter(tx).lockCurrent(input.artifactId); },
          ...(deps.locks?.['artifact-lifecycle'] ?? []),
        ] }, guard: guard(() => client, input.authorizeCommit),
      });
    },
    async publishFinalized(input: GuardedPublishInput): Promise<FinalizeResult> {
      validatePublicationFiles(input.files, limits);
      const prepared = preparePublication(input, deps.versions !== undefined);
      const { internalKey, commandHash, codecVersion } = input.identity;
      const callerKey = input.callerKey ?? internalKey;
      const releaseId = crypto.randomUUID();
      const invocationId = input.invocationId ?? crypto.randomUUID();
      const attemptId = input.attemptId ?? releaseId;
      const nowMs = Date.now();
      // Establish the authoritative cutover before any pinned blob and clamp
      // this release to it: equality is pinned-era, never historical.
      const createdAtMs = deps.references === undefined ? nowMs : await ensureCutover(nowMs);
      const intent = await deps.intents.record('commit-release', {
        artifactId: input.artifactId,
        releaseId,
        manifestDigest: prepared.digest,
        blobKeys: prepared.entries.map((e) => e.key),
        attemptId,
        invocationId,
        operation: 'publish',
        preparedAtMs: nowMs,
        cleanupDeadlineMs: nowMs + cleanupWindowMs,
      });
      const pinned: string[] = [];
      const refsByPath = deps.versions === undefined ? undefined : new Map<string, VersionedReferenceEntry>();
      const pinReason = `preparation:${releaseId}`;
      let preservePins = false;
      try {
      for (const digest of [...new Set(prepared.entries.map((entry) => entry.entry.digest))].sort()) {
        await deps.refs.pin(digest, pinReason);
        pinned.push(digest);
      }
      await deps.coordinator.testObserver?.arrive('before_blob_put', invocationId);
      // Bounded concurrency over the staged PUTs: one shared deadline for the
      // whole batch, the intent-pending check before every PUT, and the first
      // fatal error stops scheduling and propagates unchanged.
      const deadlineAt = blobDeadlineMs === undefined ? undefined : nowMs + blobDeadlineMs;
      await runBlobPool(prepared.entries, {
        concurrency: blobConcurrency,
        ...(deadlineAt === undefined ? {} : { deadlineAt }),
        beforeEach: async () => {
          if ((await deps.intents.get(intent.intentId))?.state !== 'pending') {
            throw new Error('preparation abandoned before blob PUT');
          }
        },
      }, async (staged) => {
        await putStaged(refsByPath, staged);
      });
      await deps.coordinator.testObserver?.arrive('after_blob_put_before_verify', invocationId);
      await deps.coordinator.testObserver?.arrive('before_blob_readback', invocationId);
      // The versioned writer already verified each exact destination version by
      // one streaming pass; the byte-array read-back stays on the legacy store.
      if (deps.versions === undefined) {
        await verifyStagedBlobs(deps.blobs, prepared.entries as VerifyStagedBlobEntry[], {
          concurrency: blobConcurrency,
          ...(deadlineAt === undefined ? {} : { deadlineAt }),
        });
      }
      await writeReferences(releaseId, refsByPath);
      const addedRefs: string[] = [];
      const source = input.source === undefined ? undefined : parseSourceRef(input.source);
      let finalizationClient: FinalizeTxClient | undefined;
      let current: { currentReleaseId: string | null; currentDigest: string | null };
      const revertedFromReleaseId = input.operation === 'revert' && source?.kind === 'base-commit' ? source.commit : null;
      const receiptData = { releaseId, manifest: prepared.manifest, metadata: {} as ArtifactMetadata,
        previousReleaseId: null as string | null, updatedAt: new Date(nowMs).toISOString(), revertedFromReleaseId };
      const request: FinalizeRequest = {
        scopeId: input.storageScopeId,
        internalKey,
        commandHash,
        codecVersion,
        invocationId,
        actorId: input.actorId,
        operation: input.operation ?? 'publish',
        artifactId: input.artifactId,
        bindingName: null,
        policyRevision: input.policyRevision,
        quotaBytes: prepared.entries.reduce((total, entry) => total + entry.entry.size, 0),
        locks: { ...deps.locks, 'artifact-lifecycle': [
          async (client) => { finalizationClient = client;
            current = await deps.createUnitWriter(client).lockCurrent(input.artifactId); },
          ...(deps.locks?.['artifact-lifecycle'] ?? []),
        ] },
        assertPrecondition: () => {
          if (input.expectedCurrentReleaseId !== undefined && current.currentReleaseId !== input.expectedCurrentReleaseId) {
            throw new ArtifactOperationError('pointer_conflict', { conflict: { ...current,
              artifactId: input.artifactId, expectedCurrentReleaseId: input.expectedCurrentReleaseId } });
          }
        },
        provisional: async (client) => {
          const unit = deps.createUnitWriter(client);
          receiptData.previousReleaseId = current.currentReleaseId;
          await unit.putRelease({
            authorPrincipalId: input.actorId, parentReleaseId: current.currentReleaseId, revertedFromReleaseId,
            releaseId,
            artifactId: input.artifactId,
            manifestDigest: prepared.digest,
            manifest: prepared.manifest,
            state: 'ready',
            createdAt: new Date(createdAtMs).toISOString(),
          });
          for (const staged of prepared.entries) {
            const placement = deps.placementForSize?.(staged.entry.size) ?? 'object';
            await unit.registerBlob(input.storageScopeId, staged.entry.digest, staged.entry.size, placement);
            await unit.addReleaseRef(staged.entry.digest, releaseId);
            addedRefs.push(staged.entry.digest);
          }
          await unit.promoteCurrentLatestWins(input.artifactId, releaseId);
          receiptData.metadata = await unit.updateMetadata(input.artifactId, input.metadata ?? {});
          if (source !== undefined) await unit.putSource(input.artifactId, source);
        },
        guard: guard(() => {
          if (finalizationClient === undefined) throw new Error('publication guard needs the finalization client');
          return finalizationClient;
        }, input.authorizeCommit),
        finishIntents: async (client) => {
          await deps.createUnitWriter(client).completeIntent(intent.intentId);
        },
        noteAbandonedAttempt:
          deps.noteAbandoned === undefined
            ? undefined
            : async (attemptId: string) => {
                await deps.noteAbandoned?.(attemptId);
              },
        attemptId,
        receiptData,
      };
      preservePins = true;
      const outcome = await deps.coordinator.finalizePrepared(request);
      preservePins = !outcome.ok && outcome.failure.commitState === 'unknown';
      if (!outcome.ok && outcome.failure.commitState === 'not_committed') {
        // Best-effort compensation for ref stores outside the unit transaction.
        for (const digest of addedRefs) {
          try {
            await deps.refs.releaseRef(digest, releaseId);
          } catch {
            /* already rolled back or never added */
          }
        }
      }
      return outcome;
      } finally {
        if (!preservePins) {
          for (const digest of pinned) {
            try { await deps.refs.unpin(digest, pinReason); }
            catch (error) { if (!(error instanceof Error) || !/not pinned/.test(error.message)) throw error; }
          }
        }
      }
    },
  };
}
