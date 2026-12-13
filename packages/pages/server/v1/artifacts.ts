import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import {
  createPostgresArtifactStore, createPostgresLegacyArtifactRecords,
} from '@sentropic/artifacts/adapters/postgres';
import { createPostgresCommitExecutor } from '@sentropic/artifacts/adapters/postgres-commit';
import { createPostgresReaderConsentStore } from '@sentropic/artifacts/adapters/postgres-reader-consent';
import { createPostgresUploadPageStore, createPostgresUploadSessionStore } from '@sentropic/artifacts/adapters/postgres-uploads';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import { createS3VersionedBlobStore, createS3VersionedReferences } from '@sentropic/artifacts/adapters/s3-versioned';
import { createS3StagingStore, createS3UploadSigner } from '@sentropic/artifacts/adapters/s3-uploads';
import { isArtifactId, type JsonValue } from '@sentropic/artifacts/contracts';
import { projectArtifactHttpOutcome, releasePublicationPins, type ArtifactApp,
  type HttpRequest } from '@sentropic/artifacts/http';
import {
  ARTIFACTS_TOOL_DEFINITIONS, compileArtifactsProfile, createRadarKeyDerivation, RADAR_ARTIFACTS_PROFILE,
  type ArtifactsToolName,
} from '@sentropic/artifacts/mcp-core';
import { createArtifactCommitCoordinator, type AuthorizeCommit, type FinalizeRequest, type FinalizeResult,
  type FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { createPostgresClaimGuardedRefs, createPostgresExecutorDeletionClaimStore,
  createUploadSweeper } from '@sentropic/artifacts/server/gc';
import { createLifecycleService } from '@sentropic/artifacts/server/lifecycle';
import { ArtifactOperationError, classifyArtifactFailure } from '@sentropic/artifacts/server/outcome-contract';
import { UNKNOWN_USER_REF, type PrincipalDirectoryPort } from '@sentropic/artifacts/server/ports';
import { canonicalManifest, manifestDigest, parseManifest } from '@sentropic/artifacts/codecs';
import { createGuardedPublicationService, createPostgresPublicationUnitWriter, createPublicationService,
  type GuardedPublishInput } from '@sentropic/artifacts/server/publication';
import pg from 'pg';
import { normalizeEmail } from '../../core/src/email.ts';
import { assetMime, maxFileBytes, maxFiles, maxReleaseBytes, reservedFirstSegments } from '../../core/src/ports/profile.ts';
import { userKeyFor } from '../adapters/s3.ts';
import { createS3StagingPort } from '../adapters/staging-s3.ts';
import { ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE, type ArtifactActor, type SiteSession, type StagedReleaseFile } from '../ports.ts';
import { RequestError } from '../router.ts';
import { createPagesArtifactApplication } from './artifact-application.ts';
import { approvedImportQuery, approvedV0Import } from './cutover.ts';
import type { PagesModerationOptions } from './moderation.ts';
import type { PagesReaderOptions } from './reader.ts';
import { createPagesManagementUnit, finalizeClient, principalOf, transaction } from './sharing.ts';
import { canonicalSubmissionIdentity, stagedCommandIdentity } from './staged-command.ts';

export type PagesArtifactsReaderHost = PagesReaderOptions & PagesModerationOptions & {
  recordSignIn(session: SiteSession): Promise<void>;
};

/**
 * M4 wiring — internal staged publication input for the MCP seam. Produced
 * only by the streaming seam from a walked request; never accepted from
 * caller-supplied parameters (a caller cannot name a staging reference).
 */
export type StagedPublishInput = {
  tool: 'artifacts_publish' | 'artifacts_publish_bundle' | 'artifacts_publish_bundle_v2';
  artifactId: string;
  idempotencyKey: string;
  expectedCurrentReleaseId: string | null;
  profile?: Record<string, unknown>;
  metadata?: { title?: string; description?: string; icon?: string | null };
  /** Inline files the transport streamed into staging, in declaration order. */
  files: readonly StagedReleaseFile[];
  /** B1 — small old/new edits applied to the pinned release (no inline files). */
  edits?: readonly { path: string; oldStr: string; newStr: string }[];
  /** B1 — assets resolved from storage: a staged upload, a CAS digest, a copy, a carry. */
  assets?: readonly Record<string, JsonValue>[];
  /** B1 — carry every path of the expected release the request did not supply. */
  keepUnmodifiedPaths?: boolean;
};

const baseProfile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE,
  profileRevisionId: 'pages-artifacts.v2',
  requireExpectedCurrentReleaseId: true,
  resultEnvelopeVersion: 2,
  rules: {
    ...RADAR_ARTIFACTS_PROFILE.rules, allowPublicSharing: false, reservedFirstSegments,
    mimeTypes: ['html', 'css', 'js', 'json', 'svg', 'ico', 'png', 'woff2'].map((ext) => assetMime(`asset.${ext}`)),
  },
  // Delete requires the first-party confirmation port. Upload pages require their own renderer and routes.
  selectedCapabilities: [
    'artifacts_ensure', 'artifacts_publish', 'artifacts_list', 'artifacts_get', 'artifacts_get_source',
    'artifacts_list_versions', 'artifacts_revert', 'artifacts_lookup_people', 'artifacts_list_access',
    'artifacts_set_access', 'artifacts_create_upload', 'artifacts_commit_upload', 'artifacts_list_assets',
    'artifacts_publish_bundle', 'artifacts_publish_bundle_v2', 'artifacts_revoke_reader_consent',
  ],
  operations: [
    ...RADAR_ARTIFACTS_PROFILE.operations.map((entry) => entry.operation === 'publish' ? {
      ...entry, limits: { ...entry.limits, publishFilesMax: maxFiles,
        maxDecodedFileBytes: maxFileBytes, maxDecodedTotalBytes: maxReleaseBytes,
        releaseFilesMax: maxFiles, releaseFileBytesMax: maxFileBytes, releaseTotalBytesMax: maxReleaseBytes },
    } : entry),
    { operation: 'create_upload', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
    { operation: 'commit_upload', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'publish_bundle_v2', limits: { idempotencyKeyMaxUnits: 256 }, defaults: { profile: {} } },
    { operation: 'revoke_reader_consent', limits: { idempotencyKeyMaxUnits: 256 }, defaults: {} },
    { operation: 'list_assets', limits: { listAssetsLimitMin: 1, listAssetsLimitMax: 100 }, defaults: { limit: 20 } },
  ],
});

export const policyRevision = baseProfile.profile.profileRevisionId!;
const commitOperations = new Set(['ensure', 'publish', 'revert', 'set_access', 'delete', 'commit_upload', 'publish_bundle', 'publish_bundle_v2']);
const refusal = { allowed: false, reason: 'denied',
  publicCode: 'access_denied', status: 403, retriable: false } as const;

export function pagesArtifactsMode(value = 'legacy') {
  if (value === 'legacy' || value === 'off' || value === 'readonly' || value === 'on') return value;
  throw new Error('PAGES_ARTIFACTS must be legacy, off, readonly or on');
}

export const artifactStorageEnv = {
  endpoint: 'PAGES_V1_S3_ENDPOINT', region: 'PAGES_V1_S3_REGION', bucket: 'PAGES_V1_S3_BUCKET',
  writerKey: 'PAGES_V1_S3_WRITER_ACCESS_KEY', writerSecret: 'PAGES_V1_S3_WRITER_SECRET_KEY',
  readerKey: 'PAGES_V1_S3_READER_ACCESS_KEY', readerSecret: 'PAGES_V1_S3_READER_SECRET_KEY',
} as const;

export function pagesBrowserUploadEnabled(value: string | undefined) {
  return value === 'on';
}

/**
 * M4 wiring — the ports one staged publication needs: the content resolver, the
 * artifact ACL, the preparation pins, the principal directory, the guarded
 * commit service and the URL projection of the host. Kept apart from the
 * database wiring so the publication composition can be exercised on its own.
 */
export type StagedPublisherPorts = {
  app: Pick<ArtifactApp, 'preparePublicationContent'>;
  store: { getArtifactAcl(artifactId: string):
    Promise<{ ownerId: string; storageScopeId?: string } | undefined> };
  refs: { unpin(digest: string, owner: string): Promise<void> };
  /** E2 — completes the stage-blob intents a resolved edit set hands over. */
  intents: { complete(intentId: string): Promise<void> };
  directory: { describePrincipal(storageScopeId: string, actorId: string):
    Promise<{ userRef: string } | undefined> };
  filePublication: {
    publishFinalized(input: GuardedPublishInput): Promise<FinalizeResult>;
    /** R3 — recorded-outcome lookup by command identity, before resolution. */
    replayFinalized(input: Omit<GuardedPublishInput, 'files' | 'source' | 'profile'>):
      Promise<FinalizeResult | undefined>;
  };
  urls(artifactId: string, releaseId: string): { stableUrl: string; versionUrl: string };
  storageScopeId: string;
  policyRevision: string;
};

/**
 * M4 wiring — publishes one publication through the same guarded commit
 * service and DB transaction as every other mechanism, with the receipt body
 * the artifacts http publish path returns (manifest projected to the caller's
 * userRef, digest, stable/version URLs, metadata). The replay lookup runs
 * before resolution (R3); a first submission then resolves its content as
 * references only (R1) under the cumulative release budget (R2).
 */
export async function publishStagedPublication(ports: StagedPublisherPorts,
  input: StagedPublishInput,
  ctx: Parameters<ArtifactApp['execute']>[1]): Promise<Awaited<ReturnType<ArtifactApp['execute']>>> {
  const acl = await ports.store.getArtifactAcl(input.artifactId);
  if (acl?.ownerId !== ctx.actorId || acl.storageScopeId !== ports.storageScopeId) {
    throw new RequestError(403, 'forbidden');
  }
  // R3 — identity over the canonical submission, and the replay lookup runs
  // FIRST, before any source is resolved: a recorded outcome is returned
  // without touching sources that may have retired since, and the same key
  // with a different submission is refused as a command conflict. Only a
  // first submission resolves content.
  const identity = canonicalSubmissionIdentity({
    storageScopeId: ports.storageScopeId, actorId: ctx.actorId,
    operation: input.tool.slice('artifacts_'.length), artifactId: input.artifactId,
    idempotencyKey: input.idempotencyKey, expectedCurrentReleaseId: input.expectedCurrentReleaseId,
    profile: input.profile ?? {}, metadata: input.metadata,
    files: input.files.map(({ path, mime, staged }) => ({ path, mimeType: mime,
      digest: staged.sha256, byteLength: staged.byteLength })),
    assets: input.assets ?? [],
    ...(input.edits === undefined ? {} : { edits: input.edits }),
    keepUnmodifiedPaths: input.keepUnmodifiedPaths === true,
  });
  const base = {
    ...ctx, ownerId: ctx.actorId, artifactId: input.artifactId,
    expectedCurrentReleaseId: input.expectedCurrentReleaseId, policyRevision: ports.policyRevision,
    ...(input.metadata && { metadata: input.metadata }),
    identity: { ...identity, internalKey: identity.internalKey as FinalizeRequest['internalKey'] },
  };
  const project = async (result: FinalizeResult):
    Promise<Awaited<ReturnType<ArtifactApp['execute']>>> => {
    if (!result.ok) return { ok: false as const, failure: { ...result.failure, kind: 'operational' as const } };
    const receipt = (result.result as { receipt: {
      releaseId: string; manifest: string; previousReleaseId?: string | null;
      updatedAt?: string | null; revertedFromReleaseId?: string | null;
      metadata?: Record<string, unknown>;
    } }).receipt;
    let manifest = receipt.manifest;
    const parsed = parseManifest(manifest);
    const rawOwner = parsed.ownerId;
    if (typeof rawOwner === 'string') {
      const projected = (await ports.directory.describePrincipal(ports.storageScopeId, rawOwner))?.userRef ?? UNKNOWN_USER_REF;
      if (projected !== rawOwner) {
        const { digest: _drop, ...body } = parsed;
        manifest = canonicalManifest({ ...body, ownerId: projected,
          digest: manifestDigest({ ...body, ownerId: projected }) });
      }
    }
    return { ...result, result: { status: 201, body: {
      artifactId: input.artifactId, releaseId: receipt.releaseId, manifest,
      previousReleaseId: receipt.previousReleaseId ?? null, updatedAt: receipt.updatedAt ?? null,
      ...(receipt.revertedFromReleaseId ? { revertedFromReleaseId: receipt.revertedFromReleaseId } : {}),
      digest: parseManifest(manifest).digest,
      ...ports.urls(input.artifactId, receipt.releaseId), ...(receipt.metadata ?? {}),
    } } };
  };
  const recorded = await ports.filePublication.replayFinalized(base);
  if (recorded !== undefined) return project(recorded);
  const content = await ports.app.preparePublicationContent({
    artifactId: input.artifactId,
    operation: input.tool.slice('artifacts_'.length) as 'publish' | 'publish_bundle' | 'publish_bundle_v2',
    staged: input.files.map(({ path, mime, staged }) => ({ path, mimeType: mime, staged: { ...staged } })),
    assets: input.assets ?? [],
    ...(input.edits === undefined ? {} : { edits: input.edits }),
    keepUnmodifiedPaths: input.keepUnmodifiedPaths === true,
    expectedCurrentReleaseId: input.expectedCurrentReleaseId,
  }, ctx);
  const result = await ports.filePublication.publishFinalized({
    ...base, profile: (input.profile ?? {}) as never, source: { kind: 'inline-original' },
    files: content.files,
  });
  // M2/E2 — the publication has now pinned every digest it writes, so the
  // source pins it consumed leave: an upload's, and the staged edit
  // preparation pins handed over by the resolver (unpin before complete).
  // The release ref keeps the blob alive (the sweeper is the backstop).
  if (result.ok) {
    await releasePublicationPins(content.uploadPins, { refs: ports.refs,
      intents: ports.intents }).catch(() => undefined);
  }
  return project(result);
}

export function openPagesArtifacts(env: Record<string, string | undefined>, log: (message: string) => void = console.error) {
  const mode = pagesArtifactsMode(env.PAGES_ARTIFACTS);
  if (mode === 'off' || mode === 'legacy') return;
  const browserUpload = pagesBrowserUploadEnabled(env.PAGES_ARTIFACTS_BROWSER_UPLOAD);
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required for Pages Artifacts`);
    return value;
  };
  const limit = (name: string, fallback: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
    return value;
  };
  const site = required('PUBLIC_URL');
  if (site !== 'https://pages.sent-tech.ca' && site !== 'https://preprod.pages.sent-tech.ca') {
    throw new Error('Invalid Pages Artifacts tier');
  }
  const storageScopeId = site === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';
  const rawBase = new URL(site).hostname;
  const issuer = required('OIDC_ISSUER').replace(/\/$/, '');
  const maxPages = limit('PAGES_MAX_PAGES_PER_USER', 50);
  const uploadAttempts = limit('PAGES_UPLOAD_ATTEMPTS_PER_HOUR', 20);
  const lookups = limit('PAGES_LOOKUP_ATTEMPTS_PER_HOUR', 30);
  const connectionString = required('DATABASE_URL');
  const importApproval = approvedV0Import(env);
  if (!importApproval) throw new Error('Valid PAGES_V0_IMPORT_DIGEST and PAGES_V0_IMPORT_COMPLETION_ID are required');
  const approvalParams = [storageScopeId, policyRevision, importApproval.digest, importApproval.completionId];
  const endpoint = required(artifactStorageEnv.endpoint);
  const cookieSecret = createHmac('sha256', required('READER_TICKET_HMAC_KEY')).update('pages-artifact-upload/v1').digest();
  const region = required(artifactStorageEnv.region);
  const bucket = required(artifactStorageEnv.bucket);
  const writerCredentials = { accessKeyId: required(artifactStorageEnv.writerKey), secretAccessKey: required(artifactStorageEnv.writerSecret) };
  const readerCredentials = { accessKeyId: required(artifactStorageEnv.readerKey), secretAccessKey: required(artifactStorageEnv.readerSecret) };
  const s3Config = { endpoint, region, forcePathStyle: true,
    requestHandler: { connectionTimeout: 3000, requestTimeout: 5000, throwOnRequestTimeout: true },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' } as const;
  const writer = new S3Client({ ...s3Config, credentials: writerCredentials });
  const reader = new S3Client({ ...s3Config, credentials: readerCredentials });
  const blobs = createS3BlobStore({ client: writer, bucket });
  const rawBlobs = createS3BlobStore({ client: reader, bucket });
  const writeVersions = createS3VersionedBlobStore({ client: writer, bucket });
  const readVersions = createS3VersionedBlobStore({ client: reader, bucket });
  const writeReferences = createS3VersionedReferences({ client: writer, bucket, scopeId: storageScopeId });
  const readReferences = createS3VersionedReferences({ client: reader, bucket, scopeId: storageScopeId });
  const staging = createS3StagingStore({ client: writer, bucket });
  // M4 wiring — the Pages staged-content port for browser and MCP-seam
  // publication, over the same writer client and bucket.
  const stagingPort = createS3StagingPort({ client: writer, bucket });
  const signer = createS3UploadSigner({ client: writer, bucket });
  const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 2000 });
  pool.on('error', () => log('Pages Artifacts database connection failed'));
  const db = finalizeClient(pool);
  const store = createPostgresArtifactStore(pool);
  const executor = createPostgresCommitExecutor(pool);
  const refs = createPostgresClaimGuardedRefs(store, executor);
  const sessions = createPostgresUploadSessionStore(pool);
  const readerConsent = createPostgresReaderConsentStore(pool);
  const uploadPages = createPostgresUploadPageStore(pool);
  const scopes = { scopes: [storageScopeId] };
  const sweeper = createUploadSweeper({ sessions, staging, refs, pages: uploadPages });
  let sweep: Promise<unknown> | undefined;
  async function ready() {
    const { rowCount } = await pool.query(approvedImportQuery, approvalParams);
    if (!rowCount) throw new Error('Pages Artifacts import is not ready');
  }
  const timer = mode === 'on' ? setInterval(() => {
    sweep ??= ready().then(() => sweeper.sweep(undefined, scopes)).catch(() => log('Pages Artifacts upload sweep failed'))
      .finally(() => { sweep = undefined; });
  }, 60_000) : undefined;
  timer?.unref();

  const invocation = new AsyncLocalStorage<{
    approved: ReadonlySet<string>; actorId: string; admin: boolean; artifactId?: string; createdBinding: boolean;
  }>();
  const directory: PrincipalDirectoryPort = {
    async searchPeople(scope, query, limit) {
      if (scope !== storageScopeId) return [];
      const exactEmail = normalizeEmail(query) ?? null;
      const folded = query.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase();
      const { rows } = await pool.query(`SELECT user_ref AS "userRef", display_name AS "displayName", email
        FROM pages_app.artifact_principals WHERE storage_scope_id = $1 AND approved
        AND (($4::text IS NULL AND (strpos(lower(regexp_replace(normalize(display_name, NFD), '[\u0300-\u036f]', '', 'g')), $2) > 0
          OR strpos(lower(regexp_replace(normalize(email, NFD), '[\u0300-\u036f]', '', 'g')), $2) > 0))
          OR (email = $4 AND verified_email_at <= statement_timestamp() AND
            verified_email_at > statement_timestamp() - interval '720 hours'))
        ORDER BY display_name, user_ref LIMIT $3`, [scope, folded, limit, exactEmail]);
      return rows;
    },
    async resolvePrincipal(scope, userRef) {
      if (scope !== storageScopeId || !isArtifactId(userRef)) return;
      const { rows } = await pool.query<{ actor_id: string }>(`SELECT actor_id FROM pages_app.artifact_principals
        WHERE storage_scope_id = $1 AND user_ref = $2`, [scope, userRef]);
      return rows[0]?.actor_id;
    },
    async describePrincipal(scope, actorId) {
      if (scope !== storageScopeId) return;
      const { rows } = await pool.query(`SELECT user_ref AS "userRef", display_name AS "displayName", email
        FROM pages_app.artifact_principals WHERE storage_scope_id = $1 AND actor_id = $2 AND approved`, [scope, actorId]);
      return rows[0];
    },
  };
  const coordinator = createArtifactCommitCoordinator({
    executor,
    policy: {
      createParticipant(client, token) {
        return {
          async readRevision() {
            const { rows } = await client.query<{ revision: string }>(`SELECT revision FROM pages_app.artifact_policy
              WHERE storage_scope_id = $1 FOR SHARE`, [storageScopeId]);
            return rows[0]?.revision ?? '';
          },
          async checkApproval({ actorId, operation }) {
            const { rows } = await client.query<{ approved: boolean }>(`SELECT approved FROM pages_app.artifact_principals
              WHERE storage_scope_id = $1 AND actor_id = $2 FOR SHARE`, [storageScopeId, actorId]);
            return { approved: rows[0]?.approved === true && commitOperations.has(operation) };
          },
          async reserveQuota({ actorId, operation, storageScopeId: scope }) {
            if (scope !== storageScopeId) return { reserved: false };
            if (operation !== 'ensure' || !invocation.getStore()?.createdBinding) return { reserved: true };
            // Count again after the per-owner lock. Another transaction may have
            // committed a different binding while this transaction waited.
            await client.query(`SELECT actor_id FROM pages_app.artifact_principals
              WHERE storage_scope_id = $1 AND actor_id = $2 FOR UPDATE`, [scope, actorId]);
            const { rows } = await client.query<{ count: number }>(`SELECT count(*)::integer AS count FROM artifacts.artifacts
              WHERE storage_scope_id = $1 AND owner_id = $2 AND terminal_deleted_at IS NULL
                AND lifecycle_state NOT IN ('deleted', 'purged')`, [scope, actorId]);
            return { reserved: rows[0].count <= maxPages };
          },
          mintFence(revision, invocationId) {
            return { fenceId: token, transactionId: token, invocationId, policyRevision: revision };
          },
        };
      },
    },
  });
  const publication = createPublicationService({ state: store, intents: store, blobs,
    versions: writeVersions, references: writeReferences });
  const lifecycle = createLifecycleService(store, undefined, store);
  const lock = (table: string, column: string) => async (client: FinalizeTxClient) => {
    await client.query(`SELECT ${column} FROM artifacts.${table} WHERE ${column} = $1 FOR UPDATE`, [invocation.getStore()?.artifactId]);
  };
  const publicationPorts = {
    blobs, intents: store, refs,
    // E3 — the withdrawal's reference checks and unpin run on the transaction
    // that holds the digest claim, never on a second pooled connection.
    claims: createPostgresExecutorDeletionClaimStore(executor,
      (client) => createPostgresArtifactStore(client as unknown as pg.Pool)),
    createUnitWriter: createPostgresPublicationUnitWriter,
    versions: writeVersions, references: writeReferences,
    getCurrent: publication.getCurrent, getRelease: publication.getRelease, listReleases: publication.listReleases,
    locks: { 'artifact-lifecycle': [lock('artifacts', 'id')], acl: [lock('artifact_access', 'artifact_id')],
      'current-pointer': [lock('artifact_current', 'artifact_id')] },
  };
  const filePublication = createGuardedPublicationService({ ...publicationPorts, coordinator,
    limits: { maxFiles, maxFileBytes, maxTotalBytes: maxReleaseBytes } });
  const publicationUrls = (artifactId: string, releaseId: string) => ({
    stableUrl: `https://${artifactId}.${rawBase}/`, versionUrl: `https://${releaseId}.${rawBase}/`,
  });
  const { app, executor: tools, profile, confirmation, upload } = createPagesArtifactApplication({
    profile: baseProfile, coordinator,
    derivation: { algorithm: 'radar-derive-idempotency-v1', derive(input) {
      return createRadarKeyDerivation({ storageScopeId, actorIds: [input.actorId] }).derive(input);
    } },
    legacyRecords: createPostgresLegacyArtifactRecords(pool),
    ensureHost: {
      async readPolicyRevision() { return policyRevision; },
      async lockBinding(client, { storageScopeId: scope, ownerId, bindingName }) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([scope, ownerId, bindingName])]);
      },
      async resolveBinding(client, binding) {
        const result = await createPostgresArtifactStore(client as unknown as pg.Pool).ensureArtifact({ ...binding, profile: {} });
        const current = invocation.getStore();
        if (current) current.createdBinding = result.created;
        return result;
      },
      async abandonAttempt() { /* Ensure stages no external objects. */ },
    },
    acls: store, lifecycle, sources: store,
    management: { createUnit: createPagesManagementUnit },
    directory, readerConsent,
    sharingPolicy: { async getSharingPolicy() { return { allowPublicSharing: false, policyRevision }; } },
    isApprovedAccount: (actorId) => invocation.getStore()?.approved.has(actorId) === true,
    actorIsAdmin: (actorId, scope) => {
      const principal = invocation.getStore();
      return scope === storageScopeId && principal?.actorId === actorId && principal.admin;
    },
    uploads: { sessions, staging, signer, idempotency: store },
    publication: publicationPorts,
    publicationUrls,
  }, {
    scope: storageScopeId, site, uploadPages, cookieSecret, s3Origin: new URL(endpoint).origin,
    db,
  });

  // An exact match can find no row to lock. Serialize it with inserts and email
  // changes, including moves between addresses, within the tier's directory.
  const lockDirectory = (tx: FinalizeTxClient) =>
    tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`pages-principal-directory/${storageScopeId}`]);

  async function recordSignIn(session: SiteSession) {
    if (session.iss !== issuer) return;
    const email = (session.emailVerified && normalizeEmail(session.email)) || '';
    const name = session.name.trim();
    const displayName = name && !name.includes('@') && name !== session.sub ? name : 'Membre';
    await ready();
    await transaction(pool, async (client) => {
      await lockDirectory(finalizeClient(client));
      if (!email) {
        await client.query(`UPDATE pages_app.artifact_principals SET email='', verified_email_at=NULL
          WHERE storage_scope_id=$1 AND actor_id=$2`, [storageScopeId, principalOf(session)]);
        return;
      }
      await client.query(`INSERT INTO pages_app.artifact_principals (storage_scope_id, actor_id, display_name, email, verified_email_at)
        VALUES ($1, $2, $3, $4, statement_timestamp())
        ON CONFLICT (storage_scope_id, actor_id) DO UPDATE
        SET display_name = excluded.display_name, email = excluded.email, verified_email_at = excluded.verified_email_at`,
      [storageScopeId, principalOf(session), displayName, email]);
    });
  }

  async function countAttempt(actorId: string, key: 'lookup' | 'upload', limit: number) {
    const { rowCount } = await pool.query(`INSERT INTO pages_app.artifact_attempts AS attempts
      (storage_scope_id, actor_id, operation) VALUES ($1, $2, $3) ON CONFLICT (storage_scope_id, actor_id, operation)
      DO UPDATE SET attempts = CASE WHEN attempts.window_start <= statement_timestamp() - interval '1 hour'
          THEN 1 ELSE attempts.attempts + 1 END,
        window_start = CASE WHEN attempts.window_start <= statement_timestamp() - interval '1 hour'
          THEN statement_timestamp() ELSE attempts.window_start END
      WHERE attempts.window_start <= statement_timestamp() - interval '1 hour' OR attempts.attempts < $4`,
    [storageScopeId, actorId, key, limit]);
    return rowCount === 1;
  }

  function commitAuthorizer(actor: ArtifactActor): AuthorizeCommit {
    return async (context, { participant }) => {
      if (actor.iss !== issuer || context.actorId !== principalOf(actor) || context.storageScopeId !== storageScopeId ||
          !commitOperations.has(context.operation) || !actor.scopes.includes(ARTIFACT_WRITE_SCOPE) ||
          actor.exp <= Date.now() / 1000) return refusal;
      const revision = await participant.readRevision();
      if (revision !== context.policyRevision) return refusal;
      const admission = await participant.readAdmission({ ...context, policyRevision: revision });
      return admission.allowed ? { allowed: true, fence: participant.mintFence(revision, context.invocationId) } : refusal;
    };
  }

  const rawReader = {
    getBlob: async (key: string) => key.startsWith(`artifacts/${storageScopeId}/blobs/sha256/`) ? rawBlobs.getBlob(key) : undefined,
    getBlobRange: async (key: string, start: number, end: number) => key.startsWith(`artifacts/${storageScopeId}/blobs/sha256/`)
      ? rawBlobs.getBlobRange?.(key, start, end) : undefined,
    // N4: historical releases stay readable, but only through this bounded
    // streaming read and only inside the Pages storage scope.
    openBlobBody: async (key: string, range?: { start: number; endInclusive: number }) => {
      if (!key.startsWith(`artifacts/${storageScopeId}/blobs/sha256/`)) {
        throw new Error('blob key is outside the Pages storage scope');
      }
      return rawBlobs.openBlobBody(key, range);
    },
  };
  const readerHost: PagesArtifactsReaderHost = {
    pool, storageScopeId, directory, coordinator, profileDigest: profile.profileDigest,
    content: { acls: store, lifecycle, publication, blobs: rawReader, versions: readVersions, references: readReferences,
      allowLegacyReads: (env.PAGES_V1_REQUIRE_RELEASE_PINS ?? 'off') === 'off' }, recordSignIn,
    async approved(principalId, tx) {
      const { rows } = await (tx ?? db).query<{ approved: boolean }>(`SELECT approved FROM pages_app.artifact_principals
        WHERE storage_scope_id = $1 AND actor_id = $2 ${tx ? 'FOR SHARE' : ''}`, [storageScopeId, principalId]);
      return rows[0]?.approved === true;
    },
    async verifiedEmailMatches(email, tx) {
      await lockDirectory(tx);
      const { rows } = await tx.query<{ actor_id: string }>(`SELECT actor_id FROM pages_app.artifact_principals
        WHERE storage_scope_id = $1 AND email = $2 AND approved
          AND verified_email_at <= statement_timestamp()
          AND verified_email_at > statement_timestamp() - interval '720 hours'
        ORDER BY actor_id LIMIT 2 FOR SHARE`, [storageScopeId, email]);
      return rows.map(({ actor_id }) => actor_id);
    },
    async countLookup(actorId) {
      if (!await countAttempt(actorId, 'lookup', lookups)) throw new RequestError(429, 'rate_limited');
    },
    async policyRevision(tx) {
      const { rows } = await (tx ?? db).query<{ revision: string }>(`SELECT revision FROM pages_app.artifact_policy
        WHERE storage_scope_id = $1 ${tx ? 'FOR SHARE' : ''}`, [storageScopeId]);
      return rows[0]?.revision ?? '';
    },
    authorizeCommit: (actor) => commitAuthorizer({ ...actor, scopes: [ARTIFACT_WRITE_SCOPE] }),
  };

  async function dispatch(capability: ArtifactsToolName | undefined, args: unknown, actor: ArtifactActor | null,
    execute: (ctx: Parameters<ArtifactApp['execute']>[1]) => ReturnType<ArtifactApp['execute']>) {
    const operation = capability?.slice('artifacts_'.length) ?? 'unsupported';
    const invocationId = randomUUID();
    const failure = (code: ConstructorParameters<typeof ArtifactOperationError>[0]): Awaited<ReturnType<ArtifactApp['execute']>> =>
      ({ ok: false, failure: classifyArtifactFailure(new ArtifactOperationError(code),
        { invocationId, operation, phase: 'admit', commitState: 'not_committed' }) });
    if (!actor || actor.iss !== issuer || actor.exp <= Date.now() / 1000) return failure('anonymous');
    if (!capability) return failure('capability_unselected');
    const scope = ARTIFACTS_TOOL_DEFINITIONS[capability].mutability === 'read-only' ? ARTIFACT_READ_SCOPE : ARTIFACT_WRITE_SCOPE;
    if (!actor.scopes.includes(scope)) return failure('access_denied');
    const body = (args ?? {}) as { artifactId?: string; principalId?: string };
    if (capability === 'artifacts_set_access' && !isArtifactId(body.principalId)) return failure('access_denied');
    const actorId = userKeyFor(actor.iss, actor.sub);
    try {
      await ready();
      const { rows } = await pool.query<{ actor_id: string }>(`SELECT actor_id FROM pages_app.artifact_principals
        WHERE storage_scope_id = $1 AND approved`, [storageScopeId]);
      const approved = new Set(rows.map((row) => row.actor_id));
      if (!approved.has(actorId)) return failure('access_denied');
      if (operation === 'lookup_people' || operation === 'create_upload' || operation === 'create_upload_page') {
        const lookup = operation === 'lookup_people';
        if (!await countAttempt(actorId, lookup ? 'lookup' : 'upload', lookup ? lookups : uploadAttempts)) return failure('limit_exceeded');
      }
      return await invocation.run({ approved, actorId, admin: actor.admin, artifactId: body.artifactId, createdBinding: false }, () =>
        execute({ invocationId, actorId, storageScopeId, authorizeCommit: commitAuthorizer(actor) }));
    } catch {
      return failure('provider_unavailable');
    }
  }

  function execute(request: Omit<HttpRequest, 'actorId' | 'storageScopeId'>, actor: ArtifactActor | null) {
    return dispatch(profile.capabilityForRoute(request.method, request.path), request.body, actor,
      (ctx) => app.execute({ ...request, actorId: ctx.actorId, storageScopeId }, ctx));
  }

  function invoke(tool: ArtifactsToolName, args: unknown, actor: ArtifactActor) {
    return dispatch(profile.selectedCapabilities.includes(tool) ? tool : undefined, args, actor,
      (ctx) => tools.execute({ tool, args, invocation: ctx }));
  }

  function publishUploadedFiles(artifactId: string, key: string, files: readonly StagedReleaseFile[], actor: ArtifactActor,
    expectedCurrentReleaseId: string | null, title?: string) {
    // M4 wiring — the browser form arrives staged and verified; the commit
    // service copies each exact staged version to its CAS key. It carries the
    // same M4 command identity as the MCP seam (see stagedCommandIdentity), so
    // one publication is one command whichever surface carried it.
    return dispatch('artifacts_publish_bundle_v2', { artifactId }, actor, async (ctx) => {
      const acl = await store.getArtifactAcl(artifactId);
      if (acl?.ownerId !== ctx.actorId || acl.storageScopeId !== storageScopeId) {
        throw new RequestError(403, 'forbidden');
      }
      const identity = stagedCommandIdentity({ storageScopeId, actorId: ctx.actorId,
        operation: 'publish_bundle_v2', artifactId, idempotencyKey: key, expectedCurrentReleaseId,
        profile: {}, metadata: title === undefined ? undefined : { title },
        files: files.map(({ path, mime, staged }) => ({ path, mimeType: mime,
          digest: staged.sha256, byteLength: staged.byteLength })) });
      const result = await filePublication.publishFinalized({
        ...ctx, ownerId: ctx.actorId, artifactId, expectedCurrentReleaseId, policyRevision,
        ...(title && { metadata: { title } }),
        identity: { ...identity, internalKey: identity.internalKey as FinalizeRequest['internalKey'] },
        profile: {}, source: { kind: 'inline-original' },
        files: files.map(({ path, mime, staged }) => ({ path, mimeType: mime, staged: { ...staged } })),
      });
      if (!result.ok) return { ok: false, failure: { ...result.failure, kind: 'operational' } };
      return { ...result, result: { status: 201, body: { artifactId } } };
    });
  }

  /** The staged publication of this host, dispatched under its own tool. */
  function publishStaged(input: StagedPublishInput, actor: ArtifactActor) {
    return dispatch(input.tool, { artifactId: input.artifactId }, actor, (ctx) =>
      publishStagedPublication({ app, store, refs, intents: store, directory, filePublication, urls: publicationUrls,
        storageScopeId, policyRevision }, input, ctx));
  }
  return {
    ready, storageScopeId, profile, recordSignIn, execute, invoke, directory, readerConsent, uploadPages,
    publishUploadedFiles, publishStaged, stagingPort, browserUpload,
    async countUpload(actor: SiteSession) {
      const principal = principalOf(actor);
      if (!await readerHost.approved(principal)) throw new RequestError(403, 'forbidden');
      if (!await countAttempt(principal, 'upload', uploadAttempts)) throw new RequestError(429, 'rate_limited');
    },
    confirmation, upload, readerHost, rawBlobs: rawReader,
    handle: async (...args: Parameters<typeof execute>) => projectArtifactHttpOutcome(await execute(...args), true),
    async close() {
      clearInterval(timer);
      await sweep;
      reader.destroy();
      writer.destroy();
      await pool.end();
    },
  };
}
