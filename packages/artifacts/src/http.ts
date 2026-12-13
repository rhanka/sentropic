/** Selected HTTP control surface over the authorized atomic services. */
import { createHash } from 'node:crypto';
import type { JsonValue } from './contracts.js';
import { canonicalManifest, manifestDigest, parseManifest } from './codecs.js';
import { assertCompiledArtifactsProfile, ArtifactProfileInputError,
  type CompiledArtifactsProfile } from './profile/index.js';
import { createArtifactCommand, type ArtifactKeyDerivationBinding } from './server/command-identity.js';
import { createGuardedEnsureService, type GuardedEnsureHost } from './server/service.js';
import { assertArtifactReplayMigration, type IdempotencyStore } from './server/idempotency.js';
import { combineSharingPolicy, maskEmailHint, resolveSharingPolicy, UNKNOWN_USER_REF, type KvPort,
  type PrincipalDirectoryPort, type SharingPolicy, type SharingPolicyPort } from './server/ports.js';
import { blobDigestOfKey, createGuardedPublicationService,
  type GuardedPublicationDeps, type PublicationFileInput, type PublicationService,
  type StagedPublicationRef } from './server/publication.js';
import type { DeletionClaimStore, RefcountStore } from './server/gc.js';
import type { IntentStore } from './server/object-intents.js';
import { isImmutableVersionId } from './content/versioned-ref.js';
import { SERVER_MAX_FILE_BYTES, SERVER_MAX_SOURCE_FILES, SERVER_MAX_SOURCE_INLINE_BYTES,
  SERVER_MAX_SOURCE_TOTAL_BYTES, SERVER_MAX_UPLOAD_SESSIONS_PER_PRINCIPAL } from './server/publication-limits.js';
import { releaseBudget } from './profile/validation.js';
import { commitStagedUpload, createUploadService, STAGED_FILE_TTL_MS, stagedFileExpired,
  type CommitStagedUploadDeps, type StagedFileRecord, type StagingStore, type UploadSessionStore,
  type UploadSignerPort, type UploadVerificationReason, UploadVerificationError } from './server/uploads.js';
import { createHmacUploadPageCookieSigner, createMemoryUploadPageStore, createUploadPageService } from './server/upload-page.js';
import type { ArtifactsMetrics } from './server/metrics.js';
import type { UploadPageStore } from './server/upload-page.js';
import { accessModeOf, evaluateGrant, type ArtifactAcl, type ArtifactMetadata, type AclStore } from './server/access.js';
import { assertConsentScopeId } from './server/consent.js';
import type { ArtifactReaderStore } from './server/reader-store.js';
import type { LifecycleService } from './server/lifecycle.js';
import { applyEdits, applyTextEdits, type EditableFile, type EditOperation,
  type IndexedEditOperation } from './server/edits.js';
import { CommitQuarantineError, type ArtifactInvocationContext,
  type ArtifactCommitCoordinator, type FinalizeResult } from './server/commit/types.js';
import { ArtifactOperationError, classifyArtifactFailure, type ArtifactOutcome, type ArtifactHostFailureMapper } from './server/failures.js';
import { projectArtifactHttpOutcome } from './server/outcome-projection.js';
import { readArtifactSource } from './server/source-read.js';
import { artifactSummary } from './server/summary.js';
import { projectGitBinding, type GitProjectionPorts } from './server/git-projection.js';
import type { LiveService } from './server/live-contracts.js';
import type { GitToolService } from './server/git-tools-contracts.js';
import { isLiveBodyStream, readBoundedLiveJson } from './server/live-body.js';
import { LiveCommitUnknownError } from './server/live-commit-outcome.js';
import { artifactVersions } from './server/versions.js';
import { manageArtifact, type ManagementUnit, type ArtifactConfirmationPort } from './server/management.js';
import { createPostgresManagementUnit } from './adapters/postgres-management.js';
import type { FinalizeTxClient } from './server/commit/types.js';
import type { SourceStore } from './server/sources.js';
import { TEXT_MIME_RE, validateFileBytes } from './server/mime.js';
import { API_GUIDE_REF } from './server/templates.js';
export { projectArtifactHttpOutcome } from './server/outcome-projection.js';

export interface HttpRequest {
  method: string;
  path: string;
  body: unknown;
  actorId: string;
  /** Trusted host assertion, never caller authority. */
  storageScopeId?: string;
  /** Optional platform envelope; must equal the tool argument byte for byte. */
  idempotencyKey?: string;
}
export interface HttpResponse { status: number; body: unknown }
/** Stable content-route error codes; private driver messages never leave the host. */
export function errorBody(status: number): { error: string } {
  return { error: ({ 400: 'invalid_request', 401: 'anonymous', 403: 'access_denied',
    404: 'not_found', 409: 'conflict', 410: 'gone', 416: 'range_not_satisfiable', 422: 'verification_failed',
    500: 'internal_error', 503: 'capability_unavailable' } as Record<number, string>)[status] ?? 'internal_error' };
}
export interface HttpAppDeps {
  /** AL-T/AL-D: trusted service; absence is a closed capability refusal. */
  live?: LiveService;
  /** SG3: fetch_app_source, git_attach and git_publish executors; absence is a closed capability refusal. */
  gitTools?: GitToolService;
  /** SG1: host repository code access, independent of page/source grants. */
  git?: GitProjectionPorts;
  /** Trusted mapping of host wrapper errors; causes remain private. Also bind on the coordinator. */
  mapHostError?: ArtifactHostFailureMapper;
  profile: CompiledArtifactsProfile;
  coordinator: ArtifactCommitCoordinator;
  derivation: ArtifactKeyDerivationBinding;
  /** Explicit pilot-state inventory reader; supply an empty reader only for a verified fresh store. */
  legacyRecords: Pick<KvPort, 'get'>;
  ensureHost: GuardedEnsureHost;
  publication: Omit<GuardedPublicationDeps, 'coordinator' | 'limits'> & {
    getCurrent: PublicationService['getCurrent'];
    getRelease: PublicationService['getRelease'];
    listReleases: PublicationService['listReleases'];
    claims?: DeletionClaimStore;
  };
  sources?: Pick<SourceStore, 'getSource'>;
  management?: { createUnit?: (client: FinalizeTxClient) => ManagementUnit; confirmation?: ArtifactConfirmationPort };
  acls: AclStore;
  lifecycle: Pick<LifecycleService, 'stateOf' | 'canRead' | 'getReleaseState'>;
  isApprovedAccount?: (principalId: string) => boolean;
  /** G1 lock 2 (runtime, revocable): sharing policy per scope, resolved fail-closed. */
  sharingPolicy?: SharingPolicyPort;
  /** G1: server-resolved platform admin predicate (never a tool argument). */
  actorIsAdmin?: (actorId: string, storageScopeId: string) => boolean | Promise<boolean>;
  /** G2: host principal directory; required for userRef resolution and output projection. */
  directory?: PrincipalDirectoryPort;
  /** Lot 1a: reader consent store; absent ⇒ consent routes fail closed with `capability_unavailable`. */
  readerConsent?: ArtifactReaderStore;
  /** One trusted URL policy shared by HTTP and MCP receipts: the artifact page and the exact version page. */
  publicationUrls?: (artifactId: string, releaseId: string) => { stableUrl: string; versionUrl: string };
  /** Files parity LOT 1: upload session ports, required when an upload capability is selected. */
  uploads?: {
    sessions: UploadSessionStore;
    staging: StagingStore;
    signer: UploadSignerPort;
    idempotency?: IdempotencyStore;
    /** LOT 2 §D: per-artifact staged TTL (host option, ceiling 7 days) and per-scope staging aggregate. */
    stagedFileTtlMs?: number;
    stagingQuotaBytesPerScope?: number;
    /** LOT 2 §D.3: upload/storage metering; absent ⇒ no-op. */
    metrics?: ArtifactsMetrics;
  };
  /** LOT 2 §A.5: browser upload page host wiring (required when `artifacts_create_upload_page` is selected). */
  uploadPage?: {
    /** Page ledger; absent ⇒ an in-memory ledger (single process only). */
    pages?: UploadPageStore;
    cookieSecret: string | Uint8Array;
    controlOrigin: string;
    pageBaseUrl: string;
    s3Origins: readonly string[];
  };
}
export interface ArtifactApp {
  readonly selectedCapabilities: CompiledArtifactsProfile['selectedCapabilities'];
  readonly profileDigest: string;
  execute(request: HttpRequest, invocation: ArtifactInvocationContext): Promise<ArtifactOutcome<HttpResponse>>;
  handle(request: HttpRequest, invocation: ArtifactInvocationContext): Promise<HttpResponse>;
  /**
   * M4 wiring (r4 R1/R2) — resolve one publication's content as references
   * only, without committing anything. Staged entries stay references;
   * assets and retained paths resolve to pinned references of the immutable
   * stored versions (never read); an edit set reads each edited base file
   * once (stored size checked first), stages the result and keeps only its
   * reference. One cumulative budget is checked from metadata before any
   * read or copy. The parsed publish paths keep resolving to bytes.
   */
  preparePublicationContent(input: PublicationContentRequest,
    invocation: ArtifactInvocationContext): Promise<PublicationContent>;
}

/** Files the host already staged, keyed by the path the request declared. */
export type StagedContentEntry = { path: string; mimeType: string; staged: StagedPublicationRef };

/** A publication whose content the transport did not carry inline. */
export interface PublicationContentRequest {
  artifactId: string;
  operation: 'publish' | 'publish_bundle' | 'publish_bundle_v2';
  /** Inline files, already staged and verified by the transport. */
  staged: readonly StagedContentEntry[];
  /** Assets resolved from storage (upload, CAS digest, copy, or carry). */
  assets: readonly Record<string, JsonValue>[];
  /** Small old/new text edits on the pinned release; exclusive with `files`. */
  edits?: readonly EditOperation[];
  keepUnmodifiedPaths: boolean;
  expectedCurrentReleaseId: string | null | undefined;
}

export interface PublicationContent {
  files: PublicationFileInput[];
  origins: Record<string, string>;
  uploadPins: PublicationPinRelease[];
}

/**
 * A pin the content resolver holds so a staged or uploaded source stays alive
 * until the guarded publication pins its digests itself. The host releases it
 * only after `publishFinalized` took over; a preparation intent is completed
 * strictly after its pin, never before.
 */
export interface PublicationPinRelease {
  digest: string;
  /** Upload or staged edit that owns the pin. */
  uploadId: string;
  /** Exact pin owner; `upload:<uploadId>` when the pin is an upload's. */
  pinReason?: string;
  /** Stage-blob intent completed once the pin is gone. */
  intentId?: string;
}

/**
 * E2 — release the pins a publication no longer needs, in the only order that
 * cannot strand state: unpin first (the publication's own pins and the release
 * refs already protect the blob), then complete the preparation intent. A pin
 * that could not be released keeps its pending intent, so preparation cleanup
 * still finds and reclaims the pair.
 */
export async function releasePublicationPins(pins: readonly PublicationPinRelease[],
  host: { readonly refs: Pick<RefcountStore, 'unpin'>;
    readonly intents?: Pick<IntentStore, 'complete'> }): Promise<void> {
  for (const pin of pins) {
    try {
      await host.refs.unpin(pin.digest, pin.pinReason ?? `upload:${pin.uploadId}`);
    } catch (error) {
      if (!(error instanceof Error) || !/not pinned/.test(error.message)) throw error;
    }
    if (pin.intentId === undefined) continue;
    if (host.intents === undefined) throw new Error('publication release needs the intent store');
    await host.intents.complete(pin.intentId);
  }
}

/** Retained for consumers describing canonical textual publication inputs. */
export { TEXT_MIME_PATTERN } from './server/mime.js';

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ArtifactProfileInputError();
  return value as Record<string, unknown>;
}
/** Other mutation surfaces need their own qualification before host activation. */
export function assertArtifactsTransportProfile(value: unknown): asserts value is CompiledArtifactsProfile {
  assertCompiledArtifactsProfile(value);
  const supported = ['artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get',
    'artifacts_list_versions', 'artifacts_get_source', 'artifacts_revert', 'artifacts_set_access', 'artifacts_delete',
    'artifacts_lookup_people', 'artifacts_list_access',
    'artifacts_create_upload', 'artifacts_commit_upload', 'artifacts_publish_bundle',
    'artifacts_create_upload_page', 'artifacts_list_assets', 'artifacts_publish_bundle_v2',
    'artifacts_revoke_reader_consent', 'artifacts_git_commit', 'artifacts_live_write',
    'artifacts_live_read', 'artifacts_live_reset', 'artifacts_live_status', 'artifacts_live_control',
    'artifacts_fetch_app_source', 'artifacts_git_attach', 'artifacts_git_publish', 'artifacts_live_invite',
    'artifacts_live_accept_invitation', 'artifacts_live_revoke_invitation', 'artifacts_live_invitations'];
  if (value.selectedCapabilities.some((name) => !supported.includes(name))) {
    throw new Error('unsupported artifacts transport capability');
  }
}

const GIT_TOOL_CAPABILITIES: readonly string[] = ['artifacts_fetch_app_source', 'artifacts_git_attach', 'artifacts_git_publish'];

export function createHttpArtifactApp(deps: HttpAppDeps): ArtifactApp {
  assertArtifactsTransportProfile(deps.profile);
  if (typeof deps.coordinator?.finalizePrepared !== 'function' || typeof deps.coordinator.replayPrepared !== 'function') {
    throw new Error('artifacts requires an atomic commit coordinator');
  }
  if (deps.derivation?.algorithm !== deps.profile.rules.keyDerivationAlgorithm) {
    throw new Error('artifacts profile/derivation mismatch');
  }
  if (typeof deps.legacyRecords?.get !== 'function') throw new Error('artifacts requires a legacy record inventory');
  const profile = deps.profile;
  if (profile.selectedCapabilities.includes('artifacts_get_source') &&
    (!deps.sources || !deps.publication.getRelease)) throw new Error('artifact source read ports required');
  if (profile.selectedCapabilities.includes('artifacts_delete') && !deps.management?.confirmation) {
    throw new Error('artifact delete confirmation port required');
  }
  // Files parity LOT 1: upload ports are required as soon as one upload capability is selected.
  // list_assets needs only the session ledger (released listing works without staging/signer).
  const uploadCapabilities = ['artifacts_create_upload', 'artifacts_commit_upload', 'artifacts_publish_bundle',
    'artifacts_create_upload_page', 'artifacts_publish_bundle_v2'];
  const needsUploads = uploadCapabilities.some((name) =>
    (profile.selectedCapabilities as readonly string[]).includes(name));
  if (needsUploads && !deps.uploads) throw new Error('artifact upload ports required');
  const budget = releaseBudget(profile);
  const uploadService = deps.uploads === undefined ? undefined : createUploadService(
    { sessions: deps.uploads.sessions, staging: deps.uploads.staging, signer: deps.uploads.signer },
    { maxUploadBytes: Math.min(budget.fileBytesMax, SERVER_MAX_FILE_BYTES),
      maxSessionsPerPrincipal: SERVER_MAX_UPLOAD_SESSIONS_PER_PRINCIPAL,
      ...(deps.uploads.stagedFileTtlMs === undefined ? {} : { stagedFileTtlMs: deps.uploads.stagedFileTtlMs }),
      ...(deps.uploads.stagingQuotaBytesPerScope === undefined ? {}
        : { stagingQuotaBytesPerScope: deps.uploads.stagingQuotaBytesPerScope }),
      ...(deps.uploads.metrics === undefined ? {} : { metrics: deps.uploads.metrics }) });
  // LOT 2 §A: the browser page shares the session ledger, the CAS blobs and
  // the refs with the agent channel, so quotas cover both together.
  if (profile.selectedCapabilities.includes('artifacts_create_upload_page') && deps.uploadPage === undefined) {
    throw new Error('artifacts control plane needs upload page host wiring (uploadPage)');
  }
  const pageService = profile.selectedCapabilities.includes('artifacts_create_upload_page') &&
    uploadService !== undefined ? createUploadPageService({
      pages: deps.uploadPage?.pages ?? createMemoryUploadPageStore(),
      sessions: deps.uploads!.sessions, staging: deps.uploads!.staging, signer: deps.uploads!.signer,
      blobs: deps.publication.blobs, refs: deps.publication.refs,
      ...(deps.uploads!.idempotency === undefined ? {} : { idempotency: deps.uploads!.idempotency }),
      cookieSigner: createHmacUploadPageCookieSigner({ secret: deps.uploadPage!.cookieSecret }),
      controlOrigin: deps.uploadPage!.controlOrigin, pageBaseUrl: deps.uploadPage!.pageBaseUrl,
      s3Origins: deps.uploadPage!.s3Origins,
      profile: { maxFiles: budget.filesMax, maxFileBytes: budget.fileBytesMax,
        maxTotalBytes: budget.totalBytesMax, mimeTypes: profile.rules.mimeTypes,
        pathMaxBytes: profile.rules.pathMaxBytes },
      budget: { filesMax: budget.filesMax, totalBytesMax: budget.totalBytesMax },
      ...(deps.uploads!.stagingQuotaBytesPerScope === undefined ? {}
        : { stagingQuotaBytesPerScope: deps.uploads!.stagingQuotaBytesPerScope }),
      ...(deps.uploads!.metrics === undefined ? {} : { metrics: deps.uploads!.metrics }),
    }) : undefined;
  const stagedFileTtlMs = deps.uploads?.stagedFileTtlMs ?? STAGED_FILE_TTL_MS;
  const ensure = createGuardedEnsureService({ profile, coordinator: deps.coordinator,
    derivation: deps.derivation, host: {
      lockBinding: (client, binding) => deps.ensureHost.lockBinding(client, binding),
      abandonAttempt: id => deps.ensureHost.abandonAttempt(id),
      readPolicyRevision: () => deps.ensureHost.readPolicyRevision(),
      async resolveBinding(client, binding) {
        const receipt = await deps.ensureHost.resolveBinding(client, binding);
        if (receipt.created && binding.metadata) {
          await deps.publication.createUnitWriter(client).updateMetadata(receipt.artifactId, binding.metadata);
        }
        return receipt;
      },
    } });

  /** G1 double lock: profile capability (lock 1) AND runtime port (lock 2), fail-closed. */
  async function sharingPolicyContext(storageScopeId: string): Promise<SharingPolicy> {
    return combineSharingPolicy(profile.rules.allowPublicSharing,
      await resolveSharingPolicy(deps.sharingPolicy, storageScopeId));
  }

  async function visible(artifactId: string, invocation: ArtifactInvocationContext,
    action: 'read' | 'source' | true = 'read'): Promise<ArtifactAcl> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (!acl || acl.storageScopeId !== invocation.storageScopeId) throw new ArtifactOperationError('not_found');
    const state = await deps.lifecycle.stateOf(artifactId);
    if (acl.ownerId === invocation.actorId && (state === 'deleted' || state === 'purged')) {
      // Management must still authorize terminal owners before replaying a receipt.
      if (action === true) return acl;
      throw new ArtifactOperationError('gone');
    }
    const policy = await sharingPolicyContext(invocation.storageScopeId);
    if (!deps.lifecycle.canRead({ artifactId, state }, acl, invocation.actorId, action === true ? 'read' : action,
      deps.isApprovedAccount, policy)) {
      throw new ArtifactOperationError('not_found');
    }
    return acl;
  }

  /**
   * Files parity LOT 2 — resolve the files/assets union to bytes BEFORE any
   * commit step. One missing, expired, digest-mismatched or unauthorized asset
   * fails the whole publish and commits nothing. v1 only produces inline,
   * upload and cas forms; v2 additionally resolves copy/carry and the
   * keep-unmodified carry of the expected current release.
   */
  async function resolveBundleAssets(invocation: ArtifactInvocationContext, artifactId: string,
    entries: { files: Record<string, JsonValue>[]; assets: Record<string, JsonValue>[];
      staged?: readonly StagedContentEntry[] },
    options: { allowExtendedForms: boolean; keepUnmodifiedPaths: boolean;
      expectedCurrentReleaseId: string | null }): Promise<PublicationContent> {
    const fail = (path: string, reason: string): never => {
      throw new ArtifactOperationError('verification_failed',
        { publicDetails: { asset: { path, reason } } });
    };
    const checkBytes = (path: string, mimeType: string, bytes: Uint8Array): void => {
      if (!profile.rules.mimeTypes.includes(mimeType)) fail(path, 'MIME type not allowed by profile');
      validateFileBytes(mimeType, bytes);
    };
    const readCas = async (path: string, digest: string, size: number): Promise<Uint8Array> => {
      const bytes = await deps.publication.blobs.getBlob(blobKey(invocation.storageScopeId, digest)) ??
        fail(path, 'blob missing');
      if (bytes.length !== size ||
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== digest) {
        fail(path, 'size/digest mismatch');
      }
      return bytes;
    };
    const files: PublicationFileInput[] = [];
    const origins: Record<string, string> = {};
    const uploadPins: PublicationPinRelease[] = [];
    // M4 wiring — a file the transport streamed and verified stays a staged
    // reference: its bytes were never in this process, so they are pinned by
    // their digest exactly as inline bytes are, and the retained path set
    // below skips it because the request already supplied that path.
    for (const entry of entries.staged ?? []) {
      if (!profile.rules.mimeTypes.includes(entry.mimeType)) {
        fail(entry.path, 'MIME type not allowed by profile');
      }
      files.push({ path: entry.path, mimeType: entry.mimeType, staged: entry.staged });
      origins[entry.path] = 'inline';
    }
    for (const file of entries.files) {
      const bytes = Uint8Array.from(file.bytes as number[]);
      checkBytes(file.path as string, file.mimeType as string, bytes);
      files.push({ path: file.path as string, mimeType: file.mimeType as string, bytes });
      origins[file.path as string] = 'inline';
    }
    for (const asset of entries.assets) {
      const path = asset.path as string;
      if (Object.hasOwn(asset, 'uploadId')) {
        const staged = await deps.uploads!.sessions.getStagedFile(asset.uploadId as string) ??
          fail(path, 'unknown upload');
        if (staged.artifactId !== artifactId) fail(path, 'unknown upload');
        if (stagedFileExpired(staged, Date.now(), stagedFileTtlMs)) fail(path, 'staged file expired');
        const bytes = await deps.publication.blobs.getBlob(blobKey(invocation.storageScopeId, staged.digest)) ??
          fail(path, 'staged blob missing or digest mismatch');
        if (bytes.length !== staged.size ||
          `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== staged.digest) {
          fail(path, 'staged blob missing or digest mismatch');
        }
        checkBytes(path, staged.mimeType, bytes);
        files.push({ path, mimeType: staged.mimeType, bytes });
        origins[path] = `upload:${staged.uploadId}`;
        uploadPins.push({ digest: staged.digest, uploadId: staged.uploadId });
      } else if (Object.hasOwn(asset, 'sourceArtifactId') || Object.hasOwn(asset, 'carryFromReleaseId')) {
        if (!options.allowExtendedForms) fail(path, 'extended asset form needs publish_bundle_v2');
        const copy = await resolveCopiedAsset(invocation, artifactId, asset, fail);
        // The copied/carried MIME comes from a manifest, not the caller: it
        // must still be inside the target profile allowlist (v1 forms keep
        // their LOT 1 magic-only check; only the staged TTL is new there).
        if (!profile.rules.mimeTypes.includes(copy.mimeType)) fail(path, 'MIME type not allowed by profile');
        checkBytes(path, copy.mimeType, copy.bytes);
        files.push({ path, mimeType: copy.mimeType, bytes: copy.bytes });
        origins[path] = copy.origin;
      } else {
        const digest = asset.digest as string;
        const size = asset.size as number;
        const mimeType = asset.mimeType as string;
        const bytes = await readCas(path, digest, size);
        checkBytes(path, mimeType, bytes);
        files.push({ path, mimeType, bytes });
        origins[path] = 'cas';
      }
    }
    if (options.keepUnmodifiedPaths && options.expectedCurrentReleaseId !== null) {
      const base = await deps.publication.getRelease!(options.expectedCurrentReleaseId) ??
        fail('(base release)', 'unknown release');
      if (base.artifactId !== artifactId) fail('(base release)', 'unknown release');
      const manifest = parseManifest(base.manifest);
      for (const file of (manifest.files as { path: string; mimeType: string;
        size: number; digest: string }[] | undefined) ?? []) {
        if (Object.hasOwn(origins, file.path)) continue;
        const bytes = await readCas(file.path, file.digest, file.size);
        checkBytes(file.path, file.mimeType, bytes);
        files.push({ path: file.path, mimeType: file.mimeType, bytes });
        origins[file.path] = `carry:${options.expectedCurrentReleaseId}`;
      }
    }
    return { files, origins, uploadPins };
  }

  /** Copy/carry resolution for `artifacts_publish_bundle_v2` (same failure contract). */
  async function resolveCopiedAsset(invocation: ArtifactInvocationContext, artifactId: string,
    asset: Record<string, JsonValue>,
    fail: (path: string, reason: string) => never): Promise<{ mimeType: string; bytes: Uint8Array;
      origin: string }> {
    const path = asset.path as string;
    const readManifestFile = async (sourceArtifactId: string, sourceReleaseId: string | undefined,
      sourcePath: string | undefined): Promise<{ mimeType: string; bytes: Uint8Array;
      releaseId: string }> => {
      const sourceAcl = await deps.acls.getArtifactAcl(sourceArtifactId) ??
        fail(path, 'unknown source artifact');
      if (sourceAcl.storageScopeId !== invocation.storageScopeId) fail(path, 'cross-scope copy not supported');
      const sourceState = await deps.lifecycle.stateOf(sourceArtifactId);
      if (!deps.lifecycle.canRead({ artifactId: sourceArtifactId, state: sourceState }, sourceAcl,
        invocation.actorId, 'source', deps.isApprovedAccount,
        await sharingPolicyContext(invocation.storageScopeId))) {
        throw new ArtifactOperationError('access_denied');
      }
      const release = (sourceReleaseId === undefined ? await deps.publication.getCurrent(sourceArtifactId)
        : deps.publication.getRelease === undefined ? undefined
          : await deps.publication.getRelease(sourceReleaseId)) ?? fail(path, 'unknown source release');
      if (release.artifactId !== sourceArtifactId) fail(path, 'unknown source release');
      const manifest = parseManifest(release.manifest);
      const wanted = sourcePath ?? path;
      const entry = ((manifest.files as { path: string; mimeType: string; size: number;
        digest: string }[] | undefined) ?? []).find((file) => file.path === wanted) ??
        fail(path, 'source path missing');
      const bytes = await deps.publication.blobs.getBlob(blobKey(invocation.storageScopeId, entry.digest)) ??
        fail(path, 'source blob missing or digest mismatch');
      if (bytes.length !== entry.size ||
        `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== entry.digest) {
        fail(path, 'source blob missing or digest mismatch');
      }
      return { mimeType: entry.mimeType, bytes, releaseId: release.releaseId };
    };
    if (Object.hasOwn(asset, 'sourceArtifactId')) {
      const sourceArtifactId = asset.sourceArtifactId as string;
      const { mimeType, bytes, releaseId } = await readManifestFile(sourceArtifactId,
        asset.sourceReleaseId as string | undefined, asset.sourcePath as string | undefined);
      return { mimeType, bytes, origin: `copy:${sourceArtifactId}:${releaseId}` };
    }
    const carryFromReleaseId = asset.carryFromReleaseId as string;
    const release = await deps.publication.getRelease!(carryFromReleaseId) ??
      fail(path, 'unknown release');
    if (release.artifactId !== artifactId) fail(path, 'unknown release');
    const { mimeType, bytes } = await readManifestFile(artifactId, carryFromReleaseId,
      asset.sourcePath as string | undefined);
    return { mimeType, bytes, origin: `carry:${carryFromReleaseId}` };
  }

  /**
   * M4 wiring (r4 R1/R2) — reference-based resolution for the staged seam.
   * Assets and retained paths resolve to pinned references of the immutable
   * stored versions and are never read; one cumulative budget (file count,
   * per-file and aggregate bytes) is spent from metadata before any read or
   * copy, across every form. The guarded service keeps its own validation
   * as defense in depth.
   */
  function referenceBudget(): { fail: (path: string, reason: string) => never;
    check: (path: string, size: number) => void; spend: (path: string, size: number) => void;
    checkRead: (path: string, size: number) => void } {
    let count = 0;
    let total = 0;
    const paths = new Set<string>();
    const fail: (path: string, reason: string) => never = (path, reason) => {
      throw new ArtifactOperationError('verification_failed',
        { publicDetails: { asset: { path, reason } } });
    };
    const check = (path: string, size: number): void => {
      if (!Number.isSafeInteger(size) || size < 0) fail(path, 'invalid asset size');
      if (paths.has(path)) fail(path, 'duplicate publication path');
      if (count + 1 > budget.filesMax || size > budget.fileBytesMax ||
        total + size > budget.totalBytesMax) fail(path, 'release budget exceeded');
    };
    const spend = (path: string, size: number): void => {
      check(path, size); paths.add(path); count += 1; total += size;
    };
    // N5 — base-read limits are NOT output accounting: a base file is checked
    // against the per-file read limit (and the entry count) before it is
    // read, but its size never enters the cumulative total. Only output
    // sizes are spent.
    const checkRead = (path: string, size: number): void => {
      if (!Number.isSafeInteger(size) || size < 0) fail(path, 'invalid asset size');
      if (paths.has(path)) fail(path, 'duplicate publication path');
      if (count + 1 > budget.filesMax || size > budget.fileBytesMax) {
        fail(path, 'release budget exceeded');
      }
    };
    return { fail, check, spend, checkRead };
  }

  /**
   * Pins the current immutable version of one CAS blob by metadata only.
   * N8 — the reference's digest is derived from the digest-addressed key and
   * checked against the declared digest, never echoed from the request: a
   * declared digest that does not name the key is refused outright. When the
   * store answers trusted verified metadata for the pinned version (its
   * recorded digest or stored checksum), it must agree with the key digest;
   * when it cannot, the guarded service's copy-and-verify publication
   * carries the binding instead (length equality alone never does).
   */
  async function pinnedCasRef(invocation: ArtifactInvocationContext, path: string, digest: string,
    declaredSize: number, fail: (path: string, reason: string) => never,
    missingReason = 'blob missing'): Promise<StagedPublicationRef> {
    const key = blobKey(invocation.storageScopeId, digest);
    const derived = ((): string => {
      try { return blobDigestOfKey(key); } catch { fail(path, 'size/digest mismatch'); }
    })();
    if (derived !== digest) fail(path, 'size/digest mismatch');
    if (deps.publication.blobs.statBlob === undefined) {
      throw new Error('publication blob store cannot pin references');
    }
    const stat = await deps.publication.blobs.statBlob(key) ?? fail(path, missingReason);
    stat.byteLength === declaredSize || fail(path, 'size/digest mismatch');
    if (stat.sha256 !== undefined && stat.sha256 !== derived) {
      fail(path, 'size/digest mismatch');
    }
    const versionId = stat.versionId;
    if (!isImmutableVersionId(versionId)) {
      throw new Error('publication blob store cannot pin references');
    }
    return { key, versionId, sha256: derived, byteLength: declaredSize };
  }

  /** Copy/carry manifest metadata for the reference resolver (no blob read). */
  async function resolveCopiedAssetMeta(invocation: ArtifactInvocationContext, artifactId: string,
    asset: Record<string, JsonValue>,
    fail: (path: string, reason: string) => never): Promise<{ mimeType: string; digest: string;
      size: number; origin: string }> {
    const path = asset.path as string;
    const readManifestEntry = async (sourceArtifactId: string, sourceReleaseId: string | undefined,
      sourcePath: string | undefined): Promise<{ mimeType: string; digest: string; size: number;
      releaseId: string }> => {
      const sourceAcl = await deps.acls.getArtifactAcl(sourceArtifactId) ?? fail(path, 'unknown source artifact');
      if (sourceAcl.storageScopeId !== invocation.storageScopeId) fail(path, 'cross-scope copy not supported');
      const sourceState = await deps.lifecycle.stateOf(sourceArtifactId);
      if (!deps.lifecycle.canRead({ artifactId: sourceArtifactId, state: sourceState }, sourceAcl,
        invocation.actorId, 'source', deps.isApprovedAccount,
        await sharingPolicyContext(invocation.storageScopeId))) {
        throw new ArtifactOperationError('access_denied');
      }
      const release = (sourceReleaseId === undefined ? await deps.publication.getCurrent(sourceArtifactId)
        : deps.publication.getRelease === undefined ? undefined
          : await deps.publication.getRelease(sourceReleaseId)) ?? fail(path, 'unknown source release');
      if (release.artifactId !== sourceArtifactId) fail(path, 'unknown source release');
      const manifest = parseManifest(release.manifest);
      const wanted = sourcePath ?? path;
      const entry = ((manifest.files as { path: string; mimeType: string; size: number;
        digest: string }[] | undefined) ?? []).find((file) => file.path === wanted);
      // N9 — the selected release id travels with the entry from this first
      // lookup, so the copy origin can never name a different release than
      // the one the entry was read from.
      return entry === undefined ? fail(path, 'source path missing')
        : { ...entry, releaseId: release.releaseId };
    };
    if (Object.hasOwn(asset, 'sourceArtifactId')) {
      const sourceArtifactId = asset.sourceArtifactId as string;
      const entry = await readManifestEntry(sourceArtifactId,
        asset.sourceReleaseId as string | undefined, asset.sourcePath as string | undefined);
      return { mimeType: entry.mimeType, digest: entry.digest, size: entry.size,
        origin: `copy:${sourceArtifactId}:${entry.releaseId}` };
    }
    const carryFromReleaseId = asset.carryFromReleaseId as string;
    const release = await deps.publication.getRelease!(carryFromReleaseId) ?? fail(path, 'unknown release');
    if (release.artifactId !== artifactId) fail(path, 'unknown release');
    const entry = await readManifestEntry(artifactId, carryFromReleaseId,
      asset.sourcePath as string | undefined);
    return { ...entry, origin: `carry:${carryFromReleaseId}` };
  }

  /** Staged, upload, CAS, copy/carry and retained forms as pinned references (R1/R2). */
  async function resolvePublicationReferences(input: PublicationContentRequest,
    invocation: ArtifactInvocationContext): Promise<PublicationContent> {
    const { fail, spend } = referenceBudget();
    const files: PublicationFileInput[] = [];
    const origins: Record<string, string> = {};
    const uploadPins: PublicationPinRelease[] = [];
    for (const entry of input.staged) {
      spend(entry.path, entry.staged.byteLength);
      if (!profile.rules.mimeTypes.includes(entry.mimeType)) fail(entry.path, 'MIME type not allowed by profile');
      files.push({ path: entry.path, mimeType: entry.mimeType, staged: { ...entry.staged } });
      origins[entry.path] = 'inline';
    }
    for (const asset of input.assets) {
      const path = asset.path as string;
      if (Object.hasOwn(asset, 'uploadId')) {
        const staged = await deps.uploads!.sessions.getStagedFile(asset.uploadId as string) ??
          fail(path, 'unknown upload');
        if (staged.artifactId !== input.artifactId) fail(path, 'unknown upload');
        if (stagedFileExpired(staged, Date.now(), stagedFileTtlMs)) fail(path, 'staged file expired');
        spend(path, staged.size);
        if (!profile.rules.mimeTypes.includes(staged.mimeType)) fail(path, 'MIME type not allowed by profile');
        const ref = await pinnedCasRef(invocation, path, staged.digest, staged.size, fail,
          'staged blob missing or digest mismatch');
        files.push({ path, mimeType: staged.mimeType, staged: ref });
        origins[path] = `upload:${staged.uploadId}`;
        uploadPins.push({ digest: staged.digest, uploadId: staged.uploadId });
      } else if (Object.hasOwn(asset, 'sourceArtifactId') || Object.hasOwn(asset, 'carryFromReleaseId')) {
        if (input.operation !== 'publish_bundle_v2') fail(path, 'extended asset form needs publish_bundle_v2');
        const copy = await resolveCopiedAssetMeta(invocation, input.artifactId, asset, fail);
        spend(path, copy.size);
        if (!profile.rules.mimeTypes.includes(copy.mimeType)) fail(path, 'MIME type not allowed by profile');
        const ref = await pinnedCasRef(invocation, path, copy.digest, copy.size, fail,
          'source blob missing or digest mismatch');
        files.push({ path, mimeType: copy.mimeType, staged: ref });
        origins[path] = copy.origin;
      } else {
        const digest = asset.digest as string;
        const size = asset.size as number;
        const mimeType = asset.mimeType as string;
        spend(path, size);
        if (!profile.rules.mimeTypes.includes(mimeType)) fail(path, 'MIME type not allowed by profile');
        const ref = await pinnedCasRef(invocation, path, digest, size, fail);
        files.push({ path, mimeType, staged: ref });
        origins[path] = 'cas';
      }
    }
    if (input.keepUnmodifiedPaths && input.expectedCurrentReleaseId != null) {
      const base = await deps.publication.getRelease!(input.expectedCurrentReleaseId) ??
        fail('(base release)', 'unknown release');
      if (base.artifactId !== input.artifactId) fail('(base release)', 'unknown release');
      const manifest = parseManifest(base.manifest);
      for (const file of (manifest.files as { path: string; mimeType: string;
        size: number; digest: string }[] | undefined) ?? []) {
        if (Object.hasOwn(origins, file.path)) continue;
        spend(file.path, file.size);
        if (!profile.rules.mimeTypes.includes(file.mimeType)) fail(file.path, 'MIME type not allowed by profile');
        const ref = await pinnedCasRef(invocation, file.path, file.digest, file.size, fail);
        files.push({ path: file.path, mimeType: file.mimeType, staged: ref });
        origins[file.path] = `carry:${input.expectedCurrentReleaseId}`;
      }
    }
    return { files, origins, uploadPins };
  }

  /**
   * N6 — stages one edited result through the versioned writer and answers
   * the reference that write returned: the immutable version identity comes
   * atomically from the write itself, never from a put followed by a stat of
   * whatever the key holds afterwards. A store without the versioned writer
   * cannot stage an edit; there is no unmanaged fallback.
   */
  async function stageEditedBytes(key: string, bytes: Uint8Array): Promise<StagedPublicationRef> {
    const versions = deps.publication.versions;
    if (versions?.putVerifiedBlob === undefined) {
      throw new Error('edit staging requires a versioned blob store');
    }
    const ref = await versions.putVerifiedBlob(key, bytes);
    return { key: ref.key, versionId: ref.versionId, sha256: ref.sha256, byteLength: ref.byteLength };
  }

  /**
   * Edit form (R1): the only form allowed to read a base file. Its stored
   * size is checked against the per-file budget BEFORE reading; the result
   * is spent against the cumulative budget before it is staged; the bytes
   * are dropped before the next file. Unedited base files stay pinned
   * references and are never read.
   */
  async function resolveEditedReferences(input: PublicationContentRequest,
    invocation: ArtifactInvocationContext, edits: readonly EditOperation[]): Promise<PublicationContent> {
    if (input.staged.length > 0 || input.assets.length > 0) {
      // Edits apply to the pinned release: a request that also staged files
      // would have to be resolved against two sources, which the profile
      // already refuses on the parsed paths.
      throw new ArtifactProfileInputError();
    }
    const { fail, spend, checkRead } = referenceBudget();
    const expected = input.expectedCurrentReleaseId;
    const current = expected === undefined ? await deps.publication.getCurrent(input.artifactId)
      : expected === null ? undefined : await deps.publication.getRelease(expected);
    if (current === undefined) {
      if (expected === null || expected === undefined) {
        throw new ArtifactOperationError('release_unavailable', { release: { reason: 'unpublished' } });
      }
      throw new ArtifactOperationError('not_found');
    }
    if (parseManifest(current.manifest).artifactId !== input.artifactId) {
      throw new ArtifactOperationError('not_found');
    }
    if (await deps.lifecycle.getReleaseState(current.releaseId) === 'purged') {
      throw new ArtifactOperationError('release_unavailable', { release: { reason: 'purged' } });
    }
    const entries = (parseManifest(current.manifest).files as ManifestFileEntry[] | undefined) ?? [];
    const byPath = new Map<string, IndexedEditOperation[]>();
    edits.forEach((edit, editIndex) => {
      const list = byPath.get(edit.path) ?? [];
      list.push({ ...edit, editIndex });
      byPath.set(edit.path, list);
    });
    for (const [path, list] of byPath) {
      if (!entries.some((entry) => entry.path === path)) {
        throw new ArtifactOperationError('edit_mismatch', { edit: { path, occurrences: -1,
          editIndex: list[0]!.editIndex, reason: 'file_missing' } });
      }
    }
    const files: PublicationFileInput[] = [];
    const origins: Record<string, string> = {};
    const origin = `edit:${expected ?? 'current'}`;
    const digestOf = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    // N6 + D1 — managed staging: every edited result is pinned under its
    // digest and registered under a `stage-blob` intent BEFORE staging, and
    // stays pending until resolution completes. Withdrawal applies the GC
    // discipline under the digest lock (unpin, re-check refcount and pins,
    // claim, delete only if unreferenced and unpinned, release claim).
    const claims = deps.publication.claims;
    if (claims === undefined) {
      throw new Error('edit staging requires a deletion claim store');
    }
    const cleanupWindowMs = deps.publication.cleanupWindowMs ?? 15 * 60 * 1000;
    const stagedEdits: { intentId: string; key: string; digest: string; pinReason: string; putStarted: boolean }[] = [];
    const stageManagedEdit = async (path: string, key: string, digest: string,
      bytes: Uint8Array): Promise<StagedPublicationRef> => {
      const stageId = crypto.randomUUID();
      const pinReason = `preparation:${stageId}`;
      const nowMs = Date.now();
      const intent = await deps.publication.intents.record('stage-blob', {
        artifactId: input.artifactId, storageScopeId: invocation.storageScopeId, path,
        blobKey: key, blobKeys: [key], attemptId: stageId, releaseId: stageId,
        invocationId: invocation.invocationId, preparedAtMs: nowMs,
        cleanupDeadlineMs: nowMs + cleanupWindowMs,
      });
      const staged = { intentId: intent.intentId, key, digest, pinReason, putStarted: false };
      stagedEdits.push(staged);
      await deps.publication.refs.pin(digest, pinReason);
      staged.putStarted = true;
      return stageEditedBytes(key, bytes);
    };
    try {
    for (const entry of entries) {
      const fileEdits = byPath.get(entry.path);
      if (fileEdits === undefined) {
        spend(entry.path, entry.size as number);
        const ref = await pinnedCasRef(invocation, entry.path, entry.digest, entry.size as number, fail);
        files.push({ path: entry.path, mimeType: entry.mimeType, staged: ref });
        origins[entry.path] = origin;
        continue;
      }
      // N5 — the manifest size decides the read limit from metadata first;
      // then the ACTUAL stored length of the pinned current version must
      // agree with it before any read materializes the base. The bounded
      // range read never asks the store for more than the pinned length.
      checkRead(entry.path, entry.size as number);
      const baseKey = blobKey(invocation.storageScopeId, entry.digest);
      if (deps.publication.blobs.statBlob === undefined) {
        throw new Error('publication blob store cannot pin references');
      }
      const stat = await deps.publication.blobs.statBlob(baseKey);
      if (stat === undefined) {
        throw new ArtifactOperationError('release_unavailable', { release: { reason: 'not_retained' } });
      }
      if (!isImmutableVersionId(stat.versionId)) throw new Error('publication blob store cannot pin references');
      checkRead(entry.path, stat.byteLength);
      if (stat.byteLength !== entry.size) fail(entry.path, 'size/digest mismatch');
      // N4 — one bounded representation at a time: the blob bytes live only
      // in this block (verified, then decoded); the decoded text is then the
      // sole representation until it is encoded once into the staged output.
      // No copy of the bytes and no Buffer conversion is ever made.
      let text: string | undefined;
      {
        const rangeRead = deps.publication.blobs.getBlobRange;
        if (rangeRead === undefined) {
          throw new Error('publication blob store cannot perform bounded reads');
        }
        const bytes = stat.byteLength === 0
          ? await deps.publication.blobs.getBlob(baseKey)
          : await rangeRead.call(deps.publication.blobs, baseKey, 0, stat.byteLength - 1);
        if (bytes === undefined) {
          throw new ArtifactOperationError('release_unavailable', { release: { reason: 'not_retained' } });
        }
        if (bytes.byteLength !== stat.byteLength || digestOf(bytes) !== entry.digest) {
          throw new ArtifactOperationError('verification_failed');
        }
        if (TEXT_MIME_RE.test(entry.mimeType)) {
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* not editable */ }
        }
      }
      if (text === undefined) {
        throw new ArtifactOperationError('edit_mismatch', { edit: { path: entry.path, occurrences: -1,
          editIndex: fileEdits[0]!.editIndex, reason: 'not_text' } });
      }
      const editedText = applyTextEdits(entry.path, text, fileEdits, budget.fileBytesMax);
      const result = new TextEncoder().encode(editedText);
      spend(entry.path, result.byteLength);
      const digest = digestOf(result);
      const ref = await stageManagedEdit(entry.path,
        blobKey(invocation.storageScopeId, digest), digest, result);
      files.push({ path: entry.path, mimeType: entry.mimeType, staged: ref });
      origins[entry.path] = origin;
    }
    } catch (error) {
      const cleanupErrors: unknown[] = [];
      for (const staged of [...stagedEdits].reverse()) {
        try {
          // E3 — the lock's own transaction serves every reference read and
          // the unpin, and it is released as soon as the claim is durable: the
          // external listing and DELETE below never span the lease.
          const claimed = await claims.withDigestLock(staged.digest, async (locked) => {
            const refs = locked.refs ?? deps.publication.refs;
            try { await refs.unpin(staged.digest, staged.pinReason); }
            catch (unpinError) { if (!(unpinError instanceof Error) || !/not pinned/.test(unpinError.message)) throw unpinError; }
            if (!staged.putStarted) return false;
            if ((await refs.count(staged.digest)) > 0 || (await refs.isPinned(staged.digest))) return false;
            if (await locked.isClaimed(staged.digest)) {
              throw new Error(`edit withdrawal blocked by deletion claim: ${staged.digest}`);
            }
            await locked.claim(staged.digest, `withdraw:${staged.intentId}`, staged.key);
            return true;
          });
          if (claimed) {
            try {
              if ((await deps.publication.blobs.listKeys(staged.key)).includes(staged.key)) {
                await deps.publication.blobs.deleteBlob(staged.key);
              }
            } finally {
              // Acknowledged in its own short transaction, after the I/O.
              await claims.releaseClaim(staged.digest);
            }
          }
        } catch (withdrawError) {
          cleanupErrors.push(withdrawError);
        }
        try {
          await deps.publication.intents.markFailed(staged.intentId,
            'edit staging withdrawn: a later edit failed');
        } catch (markError) {
          cleanupErrors.push(markError);
        }
      }
      if (cleanupErrors.length > 0) {
        const details = cleanupErrors.map((entry) => entry instanceof Error ? entry.message : String(entry)).join('; ');
        throw new AggregateError([error, ...cleanupErrors], `edit staging withdrawal failed: ${details}`);
      }
      throw error;
    }
    // E2 — the edit pins and their stage-blob intents stay alive across the
    // handoff: `publishFinalized` pins every digest before it writes, and only
    // the release that follows it may drop them (unpin, then complete). A
    // publication that never takes over leaves a pending intent owning a live
    // pin, which preparation cleanup still finds and reclaims.
    return { files, origins, uploadPins: stagedEdits.map((staged) => ({
      digest: staged.digest, uploadId: staged.intentId,
      pinReason: staged.pinReason, intentId: staged.intentId })) };
  }

  async function preparePublicationContent(input: PublicationContentRequest,
    invocation: ArtifactInvocationContext): Promise<PublicationContent> {
    if (input.edits === undefined) return resolvePublicationReferences(input, invocation);
    return resolveEditedReferences(input, invocation, input.edits);
  }

  /**
   * G1 management visibility for `set_access` (converged-r2 §2.3 order (2)):
   * readers pass as before; any other actor gets `not_found` unless it is an
   * APPROVED platform admin of the SAME storageScopeId. The predicate is
   * evaluated per call — never inferred from merely being wired — so a
   * non-reader non-admin cannot distinguish an existing artifact (403) from a
   * missing one (404): the existence oracle is closed. The management right
   * itself (owner, or admin-reduce-only) is decided inside the transaction by
   * `canManageAccess` (403 otherwise). The exception never makes the admin a
   * content reader.
   */
  async function visibleForManagement(artifactId: string, invocation: ArtifactInvocationContext): Promise<ArtifactAcl> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (!acl || acl.storageScopeId !== invocation.storageScopeId) throw new ArtifactOperationError('not_found');
    const state = await deps.lifecycle.stateOf(artifactId);
    if (acl.ownerId === invocation.actorId && (state === 'deleted' || state === 'purged')) return acl;
    const policy = await sharingPolicyContext(invocation.storageScopeId);
    if (deps.lifecycle.canRead({ artifactId, state }, acl, invocation.actorId, 'read', deps.isApprovedAccount, policy)) {
      return acl;
    }
    if (await deps.actorIsAdmin?.(invocation.actorId, invocation.storageScopeId) === true &&
      deps.isApprovedAccount?.(invocation.actorId) === true) return acl;
    throw new ArtifactOperationError('not_found');
  }

  /** Display metadata fields present on validated args (ensure/publish). */
  function metadataOf(normalized: Record<string, JsonValue>): ArtifactMetadata | undefined {
    const meta: ArtifactMetadata = {};
    if (typeof normalized.title === 'string') meta.title = normalized.title;
    if (typeof normalized.description === 'string') meta.description = normalized.description;
    if (typeof normalized.icon === 'string' || normalized.icon === null) meta.icon = normalized.icon;
    return Object.keys(meta).length > 0 ? meta : undefined;
  }

  /**
   * G2 projection (converged-r2 §2.3): no internal principal id (`sub`) ever
   * reaches a model payload. When a directory port is wired, every summary
   * `ownerId` and grant `principalId` keeps its field name but carries the
   * opaque `userRef` (re-injectable into `set_access`). Without a port the
   * legacy trusted form is kept (G1 behaviour).
   */
  async function projectUserRef(internalId: string, storageScopeId: string): Promise<string> {
    if (!deps.directory) return internalId;
    return (await deps.directory.describePrincipal(storageScopeId, internalId))?.userRef ?? UNKNOWN_USER_REF;
  }
  async function projectSummary<T extends { ownerId: string }>(summary: T, storageScopeId: string): Promise<T> {
    if (!deps.directory) return summary;
    return { ...summary, ownerId: await projectUserRef(summary.ownerId, storageScopeId) };
  }
  async function projectGrants(grants: ArtifactAcl['grants'], storageScopeId: string): Promise<ArtifactAcl['grants']> {
    if (!deps.directory) return grants;
    return Promise.all(grants.map(async (grant) => ({ ...grant,
      principalId: await projectUserRef(grant.principalId, storageScopeId) })));
  }

  /**
   * G2 visibility for `artifacts_list_access` (§2.3 order (2), same admin
   * exception as `set_access`): the owner, a grant holder, a content reader
   * or an APPROVED platform admin of the SAME storageScopeId pass; any other
   * actor gets `not_found` so the artifact's existence never leaks. The
   * exception never makes the admin a content reader.
   */
  async function visibleForAccessList(artifactId: string, invocation: ArtifactInvocationContext): Promise<ArtifactAcl> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (!acl || acl.storageScopeId !== invocation.storageScopeId) throw new ArtifactOperationError('not_found');
    if (acl.ownerId === invocation.actorId) return acl;
    if (acl.grants.some((grant) => grant.principalId === invocation.actorId)) return acl;
    const state = await deps.lifecycle.stateOf(artifactId);
    const policy = await sharingPolicyContext(invocation.storageScopeId);
    if (deps.lifecycle.canRead({ artifactId, state }, acl, invocation.actorId, 'read', deps.isApprovedAccount, policy)) {
      return acl;
    }
    if (await deps.actorIsAdmin?.(invocation.actorId, invocation.storageScopeId) === true &&
      deps.isApprovedAccount?.(invocation.actorId) === true) return acl;
    throw new ArtifactOperationError('not_found');
  }

  function blobKey(storageScopeId: string, digest: string): string {
    // Manifest digests are `sha256:<hex>`; physical keys are `.../blobs/sha256/<hex>`.
    return `artifacts/${storageScopeId}/blobs/${digest.replace(':', '/')}`;
  }

  interface ManifestFileEntry { path: string; digest: string; size?: number; mimeType: string }

  async function readManifestFiles(manifest: string, storageScopeId: string): Promise<EditableFile[]> {
    const parsed = parseManifest(manifest);
    const entries = (parsed.files as ManifestFileEntry[] | undefined) ?? [];
    const files: EditableFile[] = [];
    for (const entry of entries) {
      const bytes = await deps.publication.blobs.getBlob(blobKey(storageScopeId, entry.digest));
      if (bytes === undefined) throw new ArtifactOperationError('release_unavailable', { release: { reason: 'not_retained' } });
      if (bytes.byteLength !== entry.size || `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== entry.digest) {
        throw new ArtifactOperationError('verification_failed');
      }
      let text: string | undefined;
      if (TEXT_MIME_RE.test(entry.mimeType)) {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* Non-UTF-8 is not editable. */ }
      }
      files.push({ path: entry.path, mimeType: entry.mimeType, bytes: new Uint8Array(bytes),
        ...(text === undefined ? {} : { text }) });
    }
    return files;
  }

  /** Apply publish edits to the current release's text files; typed edit_mismatch changes nothing. */
  async function editedFiles(artifactId: string, invocation: ArtifactInvocationContext,
    edits: readonly EditOperation[], expected: string | null | undefined) {
    const current = expected === undefined ? await deps.publication.getCurrent(artifactId)
      : expected === null ? undefined : await deps.publication.getRelease(expected);
    if (current === undefined) {
      if (expected === null || expected === undefined) throw new ArtifactOperationError('release_unavailable', { release: { reason: 'unpublished' } });
      throw new ArtifactOperationError('not_found');
    }
    if (parseManifest(current.manifest).artifactId !== artifactId) throw new ArtifactOperationError('not_found');
    if (await deps.lifecycle.getReleaseState(current.releaseId) === 'purged') {
      throw new ArtifactOperationError('release_unavailable', { release: { reason: 'purged' } });
    }
    const files = await readManifestFiles(current.manifest, invocation.storageScopeId);
    return applyEdits(files, edits).map((file) => ({
      path: file.path, mimeType: file.mimeType,
      bytes: file.text === undefined ? file.bytes : new Uint8Array(Buffer.from(file.text, 'utf8')),
    }));
  }

  async function conflictSource(outcome: ArtifactOutcome<HttpResponse>, normalized: Readonly<Record<string, JsonValue>>,
    invocation: ArtifactInvocationContext): Promise<ArtifactOutcome<HttpResponse>> {
    if (outcome.ok || outcome.failure.kind !== 'operational' || outcome.failure.variant !== 'pointer_conflict') return outcome;
    const artifactId = normalized.artifactId as string;
    await visible(artifactId, invocation, 'source');
    const conflict = outcome.failure.conflict;
    if (!conflict?.currentReleaseId || normalized.edits === undefined) return outcome;
    const release = await deps.publication.getRelease(conflict.currentReleaseId);
    if (!release || await deps.lifecycle.getReleaseState(release.releaseId) === 'purged') return outcome;
    const manifest = parseManifest(release.manifest);
    const paths = new Set((normalized.edits as unknown as EditOperation[]).map(edit => edit.path));
    const entries = manifest.files as unknown as ManifestFileEntry[];
    const files = (await readManifestFiles(release.manifest, invocation.storageScopeId)).filter(file => paths.has(file.path))
      .map(file => ({ path: file.path, mimeType: file.mimeType, size: file.bytes.byteLength,
        digest: entries.find(entry => entry.path === file.path)!.digest,
        ...(file.text === undefined
          ? { base64: Buffer.from(file.bytes).toString('base64'), encoding: 'base64' as const }
          : { text: file.text, encoding: 'utf8' as const }) }));
    await visible(artifactId, invocation, 'source');
    const projectedManifest = await projectManifestForOutput(release.manifest, invocation.storageScopeId);
    const failure = { ...outcome.failure, conflict: { ...conflict, currentSource: {
      artifactId, releaseId: release.releaseId, digest: parseManifest(projectedManifest).digest ?? conflict.currentDigest,
      manifest: projectedManifest,
      files, sourceRef: null, guideRef: API_GUIDE_REF, ...deps.publicationUrls?.(artifactId, release.releaseId),
    } } };
    Object.defineProperty(failure, 'cause', { value: outcome.failure.cause, enumerable: false });
    return { ok: false, failure: Object.freeze(failure) };
  }

  /**
   * R1 output-boundary projection for the release manifest embedded in
   * publish/revert/bundle receipts. Storage keeps the raw internal `ownerId`
   * (the manifest bytes are content-addressed); only this model-visible copy
   * carries the opaque `userRef` (or `UNKNOWN_USER_REF` when the directory
   * has no entry). Without a directory port the stored bytes pass through
   * unchanged (G1 legacy behaviour).
   */
  async function projectManifestForOutput(rawManifest: string, storageScopeId: string): Promise<string> {
    if (!deps.directory) return rawManifest;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawManifest) as Record<string, unknown>;
    } catch {
      return rawManifest;
    }
    const rawOwner = parsed.ownerId;
    if (typeof rawOwner !== 'string') return rawManifest;
    const projected = (await deps.directory.describePrincipal(storageScopeId, rawOwner))?.userRef
      ?? UNKNOWN_USER_REF;
    if (projected === rawOwner) return rawManifest;
    const { digest: _drop, ...body } = parsed;
    void _drop;
    const nextDigest = manifestDigest({ ...body, ownerId: projected } as unknown as Parameters<typeof manifestDigest>[0]);
    return canonicalManifest({ ...body, ownerId: projected, digest: nextDigest } as unknown as Parameters<typeof canonicalManifest>[0]);
  }

  /** Shared guarded-commit response for publish and revert (same commit path, same receipt shape). */
  async function commitOutcome(outcome: FinalizeResult,
    artifactId: string, meta: ArtifactMetadata | undefined,
    setCommitState: (state: 'not_committed' | 'committed' | 'unknown') => void,
    storageScopeId: string) {
    if (!outcome.ok) {
      const failure = { ...outcome.failure, kind: 'operational' as const };
      Object.defineProperty(failure, 'cause', { value: outcome.failure.cause, enumerable: false });
      return { ok: false as const, failure: Object.freeze(failure) };
    }
    setCommitState(outcome.commitState);
    const receipt = object(outcome.result.receipt);
    if (typeof receipt.releaseId !== 'string' || typeof receipt.manifest !== 'string') {
      throw new Error('invalid publication receipt');
    }
    const manifest = await projectManifestForOutput(receipt.manifest, storageScopeId);
    return { ...outcome, result: { status: 201, body: {
      artifactId, releaseId: receipt.releaseId, manifest,
      previousReleaseId: receipt.previousReleaseId ?? null, updatedAt: receipt.updatedAt ?? null,
      ...(typeof receipt.revertedFromReleaseId === 'string' ? { revertedFromReleaseId: receipt.revertedFromReleaseId } : {}),
      digest: parseManifest(manifest).digest,
      ...deps.publicationUrls?.(artifactId, receipt.releaseId), ...(receipt.metadata as ArtifactMetadata ?? meta ?? {}),
    } } };
  }

  const app: ArtifactApp = {
    selectedCapabilities: profile.selectedCapabilities,
    profileDigest: profile.profileDigest,
    preparePublicationContent: (input, invocation) => preparePublicationContent(input, invocation),
    async execute(request, supplied) {
      let operation = 'unsupported';
      let phase = 'selection';
      let commitState: 'not_committed' | 'committed' | 'unknown' = 'not_committed';
      let invocation = supplied;
      try {
        const capability = profile.capabilityForRoute(request.method, request.path) ??
          (request.method === 'GET' && /^\/meta\/[^/]*$/.test(request.path) &&
            profile.selectedCapabilities.includes('artifacts_get') ? 'artifacts_get' : undefined);
        if (!capability) throw new ArtifactProfileInputError(true);
        operation = capability.slice('artifacts_'.length);
        phase = 'entry';
        if (!supplied || !supplied.invocationId || typeof supplied.authorizeCommit !== 'function') {
          throw new ArtifactProfileInputError();
        }
        invocation = Object.freeze({ ...supplied });
        if (!invocation.actorId) throw new ArtifactOperationError('anonymous');
        if (request.actorId !== invocation.actorId || !invocation.storageScopeId ||
          (request.storageScopeId !== undefined && request.storageScopeId !== invocation.storageScopeId)) {
          throw new ArtifactProfileInputError();
        }
        let args: Record<string, unknown>;
        const getPrefix = request.method !== 'GET' ? undefined : capability === 'artifacts_get' ? '/meta/'
          : capability === 'artifacts_list_versions' ? '/versions/'
          : capability === 'artifacts_get_source' ? '/source/' : undefined;
        if (getPrefix !== undefined) {
          if (request.body !== undefined && Object.keys(object(request.body)).length) throw new ArtifactProfileInputError();
          args = { artifactId: request.path.slice(getPrefix.length) };
        } else {
          args = (capability.startsWith('artifacts_live_') || capability === 'artifacts_git_commit') && isLiveBodyStream(request.body)
            ? await readBoundedLiveJson(request.body, operation) : { ...object(request.body ?? {}) };
          if (Object.hasOwn(args, 'storageScopeId')) {
            if (args.storageScopeId !== invocation.storageScopeId) throw new ArtifactProfileInputError();
            delete args.storageScopeId;
          }
        }
        const normalized = profile.validate(capability, args, request.idempotencyKey, { deferPrecondition: true });
        if (GIT_TOOL_CAPABILITIES.includes(capability)) {
          if (!deps.gitTools) throw new ArtifactOperationError('capability_unselected');
          phase = 'dispatch';
          const result = await deps.gitTools.execute(operation, normalized, invocation);
          return { ok: true, invocationId: invocation.invocationId,
            commitState: operation === 'fetch_app_source' ? 'not_committed' : 'committed',
            replayed: result.replayed === true, result: { status: 200, body: result } };
        }
        if (capability.startsWith('artifacts_live_') || capability === 'artifacts_git_commit') {
          if (!deps.live) throw new ArtifactOperationError('capability_unselected');
          phase = 'dispatch';
          const result = await deps.live.execute(operation, normalized, invocation);
          return { ok: true, invocationId: invocation.invocationId,
            commitState: ['live_read', 'live_status', 'live_invitations'].includes(operation) ? 'not_committed' : 'committed',
            replayed: result.replayed === true, result: { status: 200, body: result } };
        }
        const command = ['artifacts_ensure', 'artifacts_publish', 'artifacts_set_access', 'artifacts_delete', 'artifacts_revert',
          'artifacts_commit_upload', 'artifacts_publish_bundle', 'artifacts_publish_bundle_v2'].includes(capability)
          ? createArtifactCommand(profile, capability, args, invocation, deps.derivation, request.idempotencyKey,
            { deferPrecondition: true }) : undefined;
        if (command && ['ensure', 'publish'].includes(command.operation)) {
          phase = 'migration';
          await assertArtifactReplayMigration(deps.legacyRecords, command, invocation, normalized.idempotencyKey as string);
        }
        phase = 'dispatch';
        if (capability === 'artifacts_ensure') {
          const outcome = await ensure.ensure(invocation, { ...normalized,
            envelopeKey: request.idempotencyKey } as Parameters<typeof ensure.ensure>[1]);
          if (outcome.ok) {
            commitState = outcome.commitState;
            const state = await deps.lifecycle.stateOf(outcome.result.artifactId);
            if (state === 'deleted' || state === 'purged') throw new ArtifactOperationError('gone');
          }
          if (!outcome.ok) return outcome;
          const artifactId = outcome.result.artifactId;
          const acl = await visible(artifactId, invocation);
          const summary = await projectSummary(artifactSummary({ artifactId, acl, actorId: invocation.actorId,
            state: await deps.lifecycle.stateOf(artifactId), current: await deps.publication.getCurrent(artifactId),
            urls: deps.publicationUrls, approved: deps.isApprovedAccount,
            policy: await sharingPolicyContext(invocation.storageScopeId) }), invocation.storageScopeId);
          return { ...outcome, result: { status: 201, body: profile.resultEnvelopeVersion === 2
            ? { ...summary, ...outcome.result } : { ...outcome.result, ...acl.metadata } } };
        }
        if (capability === 'artifacts_get_source') {
          const artifactId = normalized.artifactId as string;
          // LOT 2 §B.3: profile caps instead of hard-coded ceilings (fail-closed
          // at compile time; defaults stay 32 files / 262 144 B total).
          const sourceOp = profile.operations.find((entry) => entry.operation === 'get_source');
          const result = await readArtifactSource({
            storageScopeId: invocation.storageScopeId,
            authorize: async () => {
              const acl = await visible(artifactId, invocation);
              const state = await deps.lifecycle.stateOf(artifactId);
              if (!deps.lifecycle.canRead({ artifactId, state }, acl, invocation.actorId, 'source',
                deps.isApprovedAccount, await sharingPolicyContext(invocation.storageScopeId))) {
                throw new ArtifactOperationError('access_denied');
              }
            }, getCurrent: deps.publication.getCurrent, getRelease: deps.publication.getRelease!,
            getSource: (id) => deps.sources!.getSource(id), getBlob: (key) => deps.publication.blobs.getBlob(key),
            urls: deps.publicationUrls,
            maxFiles: sourceOp?.limits['sourceFilesMax'] ?? SERVER_MAX_SOURCE_FILES,
            maxInlineBytes: sourceOp?.limits['sourceInlineFileBytesMax'] ?? SERVER_MAX_SOURCE_INLINE_BYTES,
            maxTotalBytes: sourceOp?.limits['sourceTotalBytesMax'] ?? SERVER_MAX_SOURCE_TOTAL_BYTES,
          }, normalized as unknown as Parameters<typeof readArtifactSource>[1]);
          const projectedSourceManifest = await projectManifestForOutput(result.manifest, invocation.storageScopeId);
          const projectedSource = projectedSourceManifest === result.manifest ? result
            : { ...result, manifest: projectedSourceManifest,
              digest: parseManifest(projectedSourceManifest).digest ?? result.digest };
          return { ok: true, result: { status: 200, body: projectedSource }, invocationId: invocation.invocationId,
            commitState: 'not_committed', replayed: false };
        }
        if (capability === 'artifacts_list_assets') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          const listState = (normalized.state as string | undefined) ?? 'all';
          const wantStaged = listState === 'staged' || listState === 'all';
          const wantReleased = listState === 'released' || listState === 'all';
          // Staged rows are owner-only (access_denied, never a filtered empty list);
          // the source read right gates the released branch below.
          if (wantStaged && acl.ownerId !== invocation.actorId) {
            throw new ArtifactOperationError('access_denied');
          }
          const limit = normalized.limit as number;
          const cursor = normalized.cursor as string | undefined;
          const releaseId = normalized.releaseId as string | undefined;
          const pageSessionId = normalized.pageSessionId as string | undefined;
          type AssetEntry = { path: string; mimeType: string; size: number; digest: string;
            state: 'staged' | 'released'; uploadId?: string; pageSessionId?: string; releaseId?: string };
          const stagedEntries: AssetEntry[] = [];
          if (wantStaged) {
            if (deps.uploads === undefined) throw new ArtifactProfileInputError(true);
            const rows = await deps.uploads.sessions.listStagedFiles(artifactId);
            for (const record of rows
              .filter((entry) => pageSessionId === undefined || entry.pageSessionId === pageSessionId)
              .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))) {
              stagedEntries.push({ path: record.path, mimeType: record.mimeType, size: record.size,
                digest: record.digest, state: 'staged', uploadId: record.uploadId,
                ...(record.pageSessionId === undefined ? {} : { pageSessionId: record.pageSessionId }) });
            }
          }
          const releasedEntries: AssetEntry[] = [];
          let listedReleaseId: string | undefined;
          if (wantReleased) {
            const artifactState = await deps.lifecycle.stateOf(artifactId);
            if (!deps.lifecycle.canRead({ artifactId, state: artifactState }, acl, invocation.actorId, 'source',
              deps.isApprovedAccount, await sharingPolicyContext(invocation.storageScopeId))) {
              throw new ArtifactOperationError('access_denied');
            }
            const current = releaseId === undefined ? await deps.publication.getCurrent(artifactId)
              : deps.publication.getRelease === undefined ? undefined
                : await deps.publication.getRelease(releaseId);
            // A release of another artifact reads as empty (no cross-artifact oracle).
            if (current !== undefined && (releaseId === undefined || current.artifactId === artifactId)) {
              listedReleaseId = current.releaseId;
              const manifest = parseManifest(current.manifest);
              for (const file of (manifest.files as { path: string; mimeType: string;
                size: number; digest: string }[] | undefined) ?? []) {
                releasedEntries.push({ path: file.path, mimeType: file.mimeType, size: file.size,
                  digest: file.digest, state: 'released', releaseId: current.releaseId });
              }
            }
          }
          const stagedPaths = new Set(stagedEntries.map((entry) => entry.path));
          const entries = [...stagedEntries,
            ...releasedEntries.filter((entry) => !stagedPaths.has(entry.path))];
          let offset = 0;
          if (cursor !== undefined) {
            const decoded = Buffer.from(cursor, 'base64url').toString('utf8');
            const match = /^lot2-assets:(\d+)$/.exec(decoded);
            if (match?.[1] === undefined || !Number.isSafeInteger(Number(match[1]))) {
              throw new ArtifactProfileInputError();
            }
            offset = Math.min(Number(match[1]), entries.length);
          }
          const page = entries.slice(offset, offset + limit);
          const nextCursor = offset + limit < entries.length
            ? Buffer.from(`lot2-assets:${offset + limit}`, 'utf8').toString('base64url') : undefined;
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 200, body: { artifactId,
              ...(listedReleaseId === undefined ? {} : { releaseId: listedReleaseId }), assets: page,
              total: entries.length, ...(nextCursor === undefined ? {} : { nextCursor }) } } };
        }
        if (capability === 'artifacts_set_access' || capability === 'artifacts_delete') {
          const artifactId = normalized.artifactId as string;
          const acl = capability === 'artifacts_set_access'
            ? await visibleForManagement(artifactId, invocation)
            : await visible(artifactId, invocation, true);
          if (capability === 'artifacts_delete' && acl.ownerId !== invocation.actorId) {
            throw new ArtifactOperationError('access_denied');
          }
          const outcome = await manageArtifact({ coordinator: deps.coordinator,
            createUnit: deps.management?.createUnit ?? createPostgresManagementUnit,
            confirmation: deps.management?.confirmation, readPolicyRevision: () => deps.ensureHost.readPolicyRevision(),
            isApprovedPrincipal: deps.isApprovedAccount ?? (() => false),
            sharingPolicy: deps.sharingPolicy,
            profileAllowPublicSharing: profile.rules.allowPublicSharing,
            actorIsAdmin: deps.actorIsAdmin,
            directory: deps.directory,
            validateNewCommand: () => { profile.validate(capability, args, request.idempotencyKey); },
          }, invocation, command!, normalized.confirmationRef as string | undefined);
          return outcome.ok ? { ...outcome, result: { status: 200, body: outcome.result } } : outcome;
        }
        if (capability === 'artifacts_revoke_reader_consent') {
          // Self-revocation only: the reader is the invocation principal
          // (mcp-core.ts:225); no principalId argument exists, so the model
          // can never target another person. Error order: syntax (validated
          // above) → visibility (not_found, no existence oracle) → store
          // gate (capability_unavailable when no port is wired).
          const artifactId = normalized.artifactId as string;
          await visible(artifactId, invocation);
          const store = deps.readerConsent;
          if (!store) throw new ArtifactProfileInputError(true);
          const scope = normalized.scope as string | undefined;
          if (scope !== undefined) assertConsentScopeId(scope);
          const at = new Date().toISOString();
          // The route serves the MCP revocation tool; the api binding records
          // first-party screen/api surfaces through the service layer instead.
          const audit = { actor: invocation.actorId, surface: 'mcp' as const };
          const result = await store.revokeAllConsents({ storageScopeId: invocation.storageScopeId,
            readerAccountId: invocation.actorId, artifactId, ...(scope === undefined ? {} : { scopeId: scope }) },
            'self', at, audit);
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed' as const,
            replayed: false, result: { status: 200, body: scope === undefined
              ? { artifactId, scopeId: null, changed: result.changed, revoked: result.revoked }
              : { artifactId, scopeId: scope, changed: result.changed,
                revokedAt: result.changed ? at : null } } };
        }
        if (capability === 'artifacts_publish' || capability === 'artifacts_revert') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          const limits = profile.operations.find((entry) => entry.operation === 'publish')!.limits;
          const publication = createGuardedPublicationService({ ...deps.publication, coordinator: deps.coordinator,
            limits: { maxFiles: limits.publishFilesMax, maxFileBytes: limits.maxDecodedFileBytes,
              maxTotalBytes: limits.maxDecodedTotalBytes } });
          const meta = metadataOf(normalized);
          const input = { ownerId: acl.ownerId, storageScopeId: invocation.storageScopeId, artifactId,
            identity: command!.identity, actorId: invocation.actorId, invocationId: invocation.invocationId,
            attemptId: invocation.invocationId, policyRevision: await deps.ensureHost.readPolicyRevision(),
            authorizeCommit: invocation.authorizeCommit, metadata: meta,
            operation: capability === 'artifacts_revert' ? 'revert' as const : 'publish' as const,
            expectedCurrentReleaseId: normalized.expectedCurrentReleaseId as string | null | undefined };
          const replay = await publication.replayFinalized(input);
          if (replay !== undefined) return commitOutcome(replay, artifactId, meta, state => { commitState = state; }, invocation.storageScopeId);
          profile.validate(capability, args, request.idempotencyKey);
          let files: { path: string; mimeType: string; bytes: Uint8Array }[];
          let source: { kind: 'inline-original' } | { kind: 'base-commit'; commit: string };
          let releaseProfile: Record<string, JsonValue>;
          if (capability === 'artifacts_publish') {
            files = normalized.edits !== undefined
              ? await editedFiles(artifactId, invocation, normalized.edits as unknown as EditOperation[], input.expectedCurrentReleaseId)
              : (normalized.files as Record<string, JsonValue>[]).map((file) => ({
                path: file.path as string, mimeType: file.mimeType as string, bytes: Uint8Array.from(file.bytes as number[]),
              }));
            if (normalized.edits !== undefined) {
              const { edits: _edits, ...snapshot } = normalized;
              profile.validate(capability, { ...snapshot, files: files.map(file => ({ ...file, bytes: Array.from(file.bytes) })) });
            }
            source = { kind: 'inline-original' };
            releaseProfile = normalized.profile as Record<string, JsonValue>;
          } else {
            const releaseId = normalized[profile.resultEnvelopeVersion === 2 ? 'targetReleaseId' : 'releaseId'] as string;
            const target = await deps.publication.getRelease(releaseId);
            const targetManifest = target === undefined ? undefined : parseManifest(target.manifest);
            if (target === undefined || targetManifest?.artifactId !== artifactId) {
              throw new ArtifactOperationError('not_found');
            }
            if (await deps.lifecycle.getReleaseState(releaseId) === 'purged') {
              throw new ArtifactOperationError('release_unavailable', { release: { reason: 'purged' } });
            }
            files = (await readManifestFiles(target.manifest, invocation.storageScopeId))
              .map((file) => ({ path: file.path, mimeType: file.mimeType, bytes: file.bytes }));
            source = { kind: 'base-commit', commit: releaseId };
            releaseProfile = (targetManifest.profile ?? {}) as Record<string, JsonValue>;
          }
          if (capability === 'artifacts_publish') {
            // B.2 MIME ceiling: magic-byte / strict-UTF-8 / SVG validation on every
            // newly published file (revert re-releases already-verified blobs).
            for (const file of files) validateFileBytes(file.mimeType, file.bytes);
          }
          const outcome = await publication.publishFinalized({
            ...input, source, profile: releaseProfile, files,
          });
          const committed = await commitOutcome(outcome, artifactId, meta, (state) => { commitState = state; }, invocation.storageScopeId);
          return await conflictSource(committed, normalized, invocation);
        }
        if (capability === 'artifacts_create_upload') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          let created;
          try {
            created = await uploadService!.create({
              artifactId, storageScopeId: invocation.storageScopeId, ownerId: acl.ownerId,
              mimeType: normalized.mimeType as string,
              ...(normalized.maxSize === undefined ? {} : { maxSize: normalized.maxSize as number }),
            });
          } catch (cause) {
            if (cause instanceof Error && /open upload session quota/.test(cause.message)) {
              throw new ArtifactOperationError('limit_exceeded', { cause,
                publicDetails: { upload: { reason: 'open_session_quota' } } });
            }
            if (cause instanceof Error && /scope staging quota/.test(cause.message)) {
              throw new ArtifactOperationError('limit_exceeded', { cause,
                publicDetails: { upload: { reason: 'scope_staging_quota' } } });
            }
            if (cause instanceof Error && /invalid/.test(cause.message)) throw new ArtifactProfileInputError();
            throw cause;
          }
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 201, body: { uploadId: created.uploadId, uploadUrl: created.uploadUrl,
              method: created.method, expiresAt: created.expiresAt, maxSize: created.maxSize,
              requiredHeaders: created.requiredHeaders } } };
        }
        if (capability === 'artifacts_commit_upload') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          const uploadId = normalized.uploadId as string;
          const digest = normalized.digest as string;
          const size = normalized.size as number;
          const mimeType = normalized.mimeType as string;
          const path = normalized.path as string;
          const commitInput = { uploadId, artifactId, storageScopeId: invocation.storageScopeId,
            ownerId: acl.ownerId, path, mimeType, digest, size };
          // LOT 2: the shared commit core — same code as the browser page channel.
          const commitDeps: CommitStagedUploadDeps = { sessions: deps.uploads!.sessions,
            staging: deps.uploads!.staging, blobs: deps.publication.blobs, refs: deps.publication.refs,
            budget: { filesMax: budget.filesMax, totalBytesMax: budget.totalBytesMax },
            ...(deps.uploads!.metrics === undefined ? {} : { metrics: deps.uploads!.metrics }) };
          const work = async (): Promise<Record<string, unknown>> => {
            let staged: StagedFileRecord;
            try {
              staged = await commitStagedUpload(uploadService!, commitDeps, commitInput);
            } catch (cause) {
              if (cause instanceof Error && /budget exceeded/.test(cause.message)) {
                throw new ArtifactOperationError('limit_exceeded', { cause,
                  publicDetails: { upload: { reason: 'staged_budget' } } });
              }
              if (cause instanceof UploadVerificationError) {
                const sessionReasons: UploadVerificationReason[] =
                  ['unknown_upload', 'session_not_open', 'session_expired'];
                if (sessionReasons.includes(cause.reason)) {
                  // One response for unknown, foreign-bound, closed or expired sessions (no oracle).
                  throw new ArtifactOperationError('verification_failed', { cause,
                    publicDetails: { upload: { reason: 'session unknown, bound elsewhere, closed or expired' } } });
                }
                if (cause.reason === 'staged_missing') {
                  throw new ArtifactOperationError('verification_failed',
                    { publicDetails: { upload: { reason: 'staged object missing' } } });
                }
                throw new ArtifactOperationError('verification_failed', { cause,
                  publicDetails: { upload: { reason: 'size/digest/MIME mismatch' } } });
              }
              // Legacy plain-error fallback (e.g. a session store racing a
              // delete between commit steps): same public reasons as before.
              if (cause instanceof Error && (/unknown upload/.test(cause.message) || /closed/.test(cause.message))) {
                throw new ArtifactOperationError('verification_failed', { cause,
                  publicDetails: { upload: { reason: 'session unknown, bound elsewhere, closed or expired' } } });
              }
              if (cause instanceof Error && /staged object missing/.test(cause.message)) {
                throw new ArtifactOperationError('verification_failed',
                  { publicDetails: { upload: { reason: 'staged object missing' } } });
              }
              throw new ArtifactOperationError('verification_failed', { cause,
                publicDetails: { upload: { reason: 'size/digest/MIME mismatch' } } });
            }
            return { artifactId, uploadId, path, mimeType, digest, size,
              state: 'staged', stagedAt: staged.createdAt };
          };
          let body: Record<string, unknown>;
          if (deps.uploads!.idempotency !== undefined && command !== undefined) {
            // Same key + same digest replays; same key + different payload is command_conflict.
            const storeKey = JSON.stringify(['commit_upload', acl.ownerId, normalized.idempotencyKey]);
            try {
              const { result } = await deps.uploads!.idempotency.execute(storeKey, command.identity.commandHash, work);
              body = result as Record<string, unknown>;
            } catch (cause) {
              if (cause instanceof Error && /idempotency conflict/.test(cause.message)) {
                throw new ArtifactOperationError('command_conflict', { cause });
              }
              throw cause;
            }
          } else {
            body = await work();
          }
          return { ok: true, invocationId: invocation.invocationId, commitState: 'committed', replayed: false,
            result: { status: 201, body } };
        }
        if (capability === 'artifacts_create_upload_page') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          let minted;
          try {
            minted = await pageService!.mint({ artifactId, storageScopeId: invocation.storageScopeId,
              ownerId: acl.ownerId,
              ...(normalized.maxFiles === undefined ? {} : { maxFiles: normalized.maxFiles as number }) });
          } catch (cause) {
            if (cause instanceof Error && /quota exceeded/.test(cause.message)) {
              throw new ArtifactOperationError('limit_exceeded', { cause,
                publicDetails: { upload: { reason: 'open_page_quota' } } });
            }
            if (cause instanceof Error && /invalid/.test(cause.message)) throw new ArtifactProfileInputError();
            throw cause;
          }
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 201, body: { pageSessionId: minted.pageSessionId,
              uploadPageUrl: minted.uploadPageUrl, expiresAt: minted.expiresAt, maxFiles: minted.maxFiles,
              maxFileBytes: minted.maxFileBytes, maxTotalBytes: minted.maxTotalBytes,
              allowedMimeTypes: minted.allowedMimeTypes } } };
        }
        if (capability === 'artifacts_publish_bundle') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          const publication = createGuardedPublicationService({ ...deps.publication, coordinator: deps.coordinator,
            limits: { maxFiles: budget.filesMax, maxFileBytes: budget.fileBytesMax, maxTotalBytes: budget.totalBytesMax } });
          const meta = metadataOf(normalized);
          const input = { ownerId: acl.ownerId, storageScopeId: invocation.storageScopeId, artifactId,
            identity: command!.identity, actorId: invocation.actorId, invocationId: invocation.invocationId,
            attemptId: invocation.invocationId, policyRevision: await deps.ensureHost.readPolicyRevision(),
            authorizeCommit: invocation.authorizeCommit, metadata: meta, operation: 'publish' as const,
            expectedCurrentReleaseId: normalized.expectedCurrentReleaseId as string | null };
          const replay = await publication.replayFinalized(input);
          if (replay !== undefined) return commitOutcome(replay, artifactId, meta, state => { commitState = state; }, invocation.storageScopeId);
          profile.validate(capability, args, request.idempotencyKey);
          // Resolve the files/assets union BEFORE any commit step: one missing,
          // expired or digest-mismatched asset fails the whole publish and commits nothing.
          const { files, origins, uploadPins } = await resolveBundleAssets(invocation, artifactId, {
            files: (normalized.files ?? []) as Record<string, JsonValue>[],
            assets: (normalized.assets ?? []) as Record<string, JsonValue>[],
          }, { allowExtendedForms: false, keepUnmodifiedPaths: false, expectedCurrentReleaseId: null });
          const outcome = await publication.publishFinalized({
            ...input, source: { kind: 'inline-original' },
            profile: normalized.profile as Record<string, JsonValue>, files,
          });
          const committed = await commitOutcome(outcome, artifactId, meta, (state) => { commitState = state; }, invocation.storageScopeId);
          if (committed.ok) {
            const parsedBundleManifest = parseManifest((committed.result.body as { manifest: string }).manifest);
            const entries = (parsedBundleManifest.files as ManifestFileEntry[] | undefined) ?? [];
            (committed.result.body as Record<string, unknown>).files = entries.map((entry) => ({
              path: entry.path, mimeType: entry.mimeType, size: entry.size, digest: entry.digest,
              origin: origins[entry.path] ?? 'inline',
            }));
            // LOT 2 §D.1/D.3: unpin consumed upload pins (sweeper is the
            // backstop) and meter every bundled asset by coarse origin.
            await releasePublicationPins(uploadPins, { refs: deps.publication.refs,
              intents: deps.publication.intents }).catch(() => undefined);
            if (deps.uploads?.metrics !== undefined) {
              for (const file of files) {
                const origin = origins[file.path] ?? 'inline';
                deps.uploads.metrics.emit({ name: 'bundle_assets',
                  labels: { origin: origin.startsWith('upload:') ? 'upload' : origin } });
              }
            }
          }
          return committed;
        }
        if (capability === 'artifacts_publish_bundle_v2') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          if (acl.ownerId !== invocation.actorId) throw new ArtifactOperationError('access_denied');
          const publication = createGuardedPublicationService({ ...deps.publication, coordinator: deps.coordinator,
            limits: { maxFiles: budget.filesMax, maxFileBytes: budget.fileBytesMax, maxTotalBytes: budget.totalBytesMax } });
          const meta = metadataOf(normalized);
          const input = { ownerId: acl.ownerId, storageScopeId: invocation.storageScopeId, artifactId,
            identity: command!.identity, actorId: invocation.actorId, invocationId: invocation.invocationId,
            attemptId: invocation.invocationId, policyRevision: await deps.ensureHost.readPolicyRevision(),
            authorizeCommit: invocation.authorizeCommit, metadata: meta, operation: 'publish' as const,
            expectedCurrentReleaseId: normalized.expectedCurrentReleaseId as string | null };
          const replay = await publication.replayFinalized(input);
          if (replay !== undefined) return commitOutcome(replay, artifactId, meta, state => { commitState = state; }, invocation.storageScopeId);
          profile.validate(capability, args, request.idempotencyKey);
          const resolved = await resolveBundleAssets(invocation, artifactId, {
            files: (normalized.files ?? []) as Record<string, JsonValue>[],
            assets: (normalized.assets ?? []) as Record<string, JsonValue>[],
          }, { allowExtendedForms: true,
            keepUnmodifiedPaths: normalized.keepUnmodifiedPaths === true,
            expectedCurrentReleaseId: normalized.expectedCurrentReleaseId as string | null });
          const outcome = await publication.publishFinalized({
            ...input, source: { kind: 'inline-original' },
            profile: normalized.profile as Record<string, JsonValue>, files: resolved.files,
          });
          const committed = await commitOutcome(outcome, artifactId, meta, (state) => { commitState = state; }, invocation.storageScopeId);
          if (committed.ok) {
            const parsedBundleManifest = parseManifest((committed.result.body as { manifest: string }).manifest);
            const entries = (parsedBundleManifest.files as ManifestFileEntry[] | undefined) ?? [];
            (committed.result.body as Record<string, unknown>).files = entries.map((entry) => ({
              path: entry.path, mimeType: entry.mimeType, size: entry.size, digest: entry.digest,
              origin: resolved.origins[entry.path] ?? 'inline',
            }));
            // LOT 2 §D.1: consumed upload pins leave with the bundle; the
            // release ref keeps the blob alive. Best-effort: the sweeper is
            // the backstop and reports what it unpins.
            await releasePublicationPins(resolved.uploadPins, { refs: deps.publication.refs,
              intents: deps.publication.intents }).catch(() => undefined);
            if (deps.uploads?.metrics !== undefined) {
              for (const file of resolved.files) {
                const origin = resolved.origins[file.path] ?? 'inline';
                const coarse = origin.startsWith('copy:') ? 'copy' : origin.startsWith('carry:') ? 'carry'
                  : origin.startsWith('upload:') ? 'upload' : origin;
                deps.uploads.metrics.emit({ name: 'bundle_assets', labels: { origin: coarse } });
              }
            }
          }
          return committed;
        }
        if (capability === 'artifacts_get') {
          const artifactId = normalized.artifactId as string;
          const acl = await visible(artifactId, invocation);
          const state = await deps.lifecycle.stateOf(artifactId);
          const current = await deps.publication.getCurrent(artifactId);
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 200, body: { ...await projectSummary(artifactSummary({ artifactId, acl, state, current,
              actorId: invocation.actorId, urls: deps.publicationUrls, approved: deps.isApprovedAccount,
              policy: await sharingPolicyContext(invocation.storageScopeId) }), invocation.storageScopeId),
              ...await projectGitBinding(deps.git, { artifactId, storageScopeId: invocation.storageScopeId,
                actorId: invocation.actorId, ownerId: acl.ownerId }),
              ...(acl.metadata !== undefined ? { metadata: acl.metadata } : {}),
              ...(acl.ownerId === invocation.actorId
                ? { grants: await projectGrants(acl.grants, invocation.storageScopeId) } : {}) } } };
        }
        if (capability === 'artifacts_list_versions') {
          const artifactId = normalized.artifactId as string;
          await visible(artifactId, invocation);
          const current = await deps.publication.getCurrent(artifactId);
          if (profile.resultEnvelopeVersion === 2) {
            const body = await artifactVersions({ artifactId, storageScopeId: invocation.storageScopeId,
              currentReleaseId: current?.releaseId ?? null, releases: await deps.publication.listReleases(artifactId),
              limit: normalized.limit as number | undefined, cursor: normalized.cursor as string | undefined,
              state: id => deps.lifecycle.getReleaseState(id), urls: deps.publicationUrls });
            await visible(artifactId, invocation);
            if (deps.directory) {
              for (const version of body.versions as { authorPrincipalId: string | null }[]) {
                if (typeof version.authorPrincipalId === 'string') {
                  version.authorPrincipalId = (await deps.directory.describePrincipal(
                    invocation.storageScopeId, version.authorPrincipalId))?.userRef ?? UNKNOWN_USER_REF;
                }
              }
            }
            return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
              result: { status: 200, body } };
          }
          const releases = [];
          for (const release of await deps.publication.listReleases(artifactId)) {
            const manifest = parseManifest(release.manifest);
            const rawAuthor = typeof manifest.ownerId === 'string' ? manifest.ownerId : null;
            const author = rawAuthor === null || !deps.directory ? rawAuthor
              : (await deps.directory.describePrincipal(invocation.storageScopeId, rawAuthor))?.userRef
                ?? UNKNOWN_USER_REF;
            releases.push({ releaseId: release.releaseId, createdAt: release.createdAt,
              author,
              state: await deps.lifecycle.getReleaseState(release.releaseId),
              isCurrent: current?.releaseId === release.releaseId,
              digest: release.manifestDigest });
          }
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 200, body: { artifactId, total: releases.length, releases } } };
        }
        if (capability === 'artifacts_lookup_people') {
          // G2 approved-caller guard: the tool has no artifactId, so no visible()
          // carries this check — a pending/disabled account gets access_denied
          // before any directory enumeration.
          if (deps.isApprovedAccount?.(invocation.actorId) !== true) throw new ArtifactOperationError('access_denied');
          if (!deps.directory) throw new ArtifactProfileInputError(true);
          const matches = await deps.directory.searchPeople(invocation.storageScopeId,
            normalized.query as string, normalized.limit as number);
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 200, body: { matches: matches.map((person) => ({ userRef: person.userRef,
              displayName: person.displayName, emailHint: maskEmailHint(person.email) })) } } };
        }
        if (capability === 'artifacts_list_access') {
          const artifactId = normalized.artifactId as string;
          const acl = await visibleForAccessList(artifactId, invocation);
          if (!deps.directory) throw new ArtifactProfileInputError(true);
          const admin = await deps.actorIsAdmin?.(invocation.actorId, invocation.storageScopeId) === true &&
            deps.isApprovedAccount?.(invocation.actorId) === true;
          const canManage = acl.ownerId === invocation.actorId || admin;
          // Owner and admin see the full list; a simple reader sees the mode and its own entry only.
          const visibleGrants = canManage ? acl.grants
            : acl.grants.filter((grant) => grant.principalId === invocation.actorId);
          const grants = await Promise.all(visibleGrants.map(async (grant) => {
            const person = await deps.directory!.describePrincipal(invocation.storageScopeId, grant.principalId);
            const userRef = person?.userRef ?? UNKNOWN_USER_REF;
            const { effective, blockedBy } = evaluateGrant(acl, grant.principalId, deps.isApprovedAccount ?? (() => false));
            return { userRef, displayName: person?.displayName ?? userRef,
              ...(person === undefined ? {} : { emailHint: maskEmailHint(person.email) }),
              grant: grant.grant, createdAt: grant.createdAt ?? null, effective,
              ...(blockedBy === undefined ? {} : { blockedBy }) };
          }));
          const owner = await deps.directory.describePrincipal(invocation.storageScopeId, acl.ownerId);
          return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
            result: { status: 200, body: { artifactId, accessMode: accessModeOf(acl),
              owner: { userRef: owner?.userRef ?? UNKNOWN_USER_REF,
                displayName: owner?.displayName ?? UNKNOWN_USER_REF },
              canManage, grants } } };
        }
        const visibleArtifacts: unknown[] = [];
        const listPolicy = await sharingPolicyContext(invocation.storageScopeId);
        for (const artifactId of await deps.acls.listArtifactIds()) {
          const acl = await deps.acls.getArtifactAcl(artifactId);
          if (!acl || acl.storageScopeId !== invocation.storageScopeId) continue;
          const state = await deps.lifecycle.stateOf(artifactId);
          if (deps.lifecycle.canRead({ artifactId, state }, acl, invocation.actorId, 'read', deps.isApprovedAccount, listPolicy)) {
            visibleArtifacts.push(await projectSummary(artifactSummary({ artifactId, acl, state, actorId: invocation.actorId,
              current: await deps.publication.getCurrent(artifactId), urls: deps.publicationUrls,
              approved: deps.isApprovedAccount, policy: listPolicy }), invocation.storageScopeId));
          }
        }
        const offset = normalized.offset as number;
        return { ok: true, invocationId: invocation.invocationId, commitState: 'not_committed', replayed: false,
          result: { status: 200, body: { total: visibleArtifacts.length,
            artifacts: visibleArtifacts.slice(offset, offset + (normalized.limit as number)) } } };
      } catch (cause) {
        if (cause instanceof LiveCommitUnknownError) commitState = 'unknown';
        const failure = classifyArtifactFailure(cause, { invocationId: invocation?.invocationId ?? '',
          operation, phase, commitState }, (error) => error instanceof ArtifactProfileInputError
            ? new ArtifactOperationError(error.category, { publicDetails: error.details }) : deps.mapHostError?.(error));
        if (cause instanceof CommitQuarantineError) {
          const migration = { ...failure, kind: 'operational' as const, category: 'provider_unavailable' as const,
            variant: 'legacy_quarantine', httpStatus: 503, publicCode: 'capability_unavailable', retriable: false };
          Object.defineProperty(migration, 'cause', { value: cause, enumerable: false });
          return { ok: false, failure: Object.freeze(migration) };
        }
        return { ok: false, failure };
      }
    },
    async handle(request, invocation) {
      return projectArtifactHttpOutcome(await app.execute(request, invocation), profile.resultEnvelopeVersion === 2);
    },
  };
  return Object.freeze(app);
}
