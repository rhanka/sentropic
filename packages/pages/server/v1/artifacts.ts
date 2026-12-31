import { constructPages, pagesOrigin, type OnClose, type PagesConfig, type PagesLifecycle } from '../handler.ts';
import { databaseUrl, endpoint as validateEndpoint, limit } from '../validation.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { S3Client } from '@aws-sdk/client-s3';
import {
  createPostgresArtifactStore, createPostgresLegacyArtifactRecords,
} from '@sentropic/artifacts/adapters/postgres';
import { createPostgresCommitExecutor } from '@sentropic/artifacts/adapters/postgres-commit';
import { createPostgresReaderConsentStore } from '@sentropic/artifacts/adapters/postgres-reader-consent';
import { createPostgresUploadPageStore, createPostgresUploadSessionStore } from '@sentropic/artifacts/adapters/postgres-uploads';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import { createS3DownloadSigner } from '@sentropic/artifacts/adapters/s3-downloads';
import { createS3StagingStore, createS3UploadSigner } from '@sentropic/artifacts/adapters/s3-uploads';
import { isArtifactId } from '@sentropic/artifacts/contracts';
import { projectArtifactHttpOutcome, type ArtifactApp, type HttpRequest } from '@sentropic/artifacts/http';
import {
  ARTIFACTS_TOOL_DEFINITIONS, compileArtifactsProfile, createRadarKeyDerivation, RADAR_ARTIFACTS_PROFILE,
  type ArtifactsToolName,
} from '@sentropic/artifacts/mcp-core';
import { createArtifactCommitCoordinator, type AuthorizeCommit, type FinalizeRequest, type FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { createPostgresClaimGuardedRefs, createUploadSweeper } from '@sentropic/artifacts/server/gc';
import { createLifecycleService } from '@sentropic/artifacts/server/lifecycle';
import { ArtifactOperationError, classifyArtifactFailure } from '@sentropic/artifacts/server/outcome-contract';
import type { PrincipalDirectoryPort } from '@sentropic/artifacts/server/ports';
import { DEFAULT_PUBLICATION_LIMITS, createGuardedPublicationService, createPostgresPublicationUnitWriter, createPublicationService } from '@sentropic/artifacts/server/publication';
import pg from 'pg';
import { normalizeEmail } from '../../core/src/email.ts';
import type { ShareRole } from '../../core/src/ports/pages.ts';
import { assetMime, maxFileBytes, maxFiles, maxReleaseBytes, reservedFirstSegments } from '../../core/src/ports/profile.ts';
import { userKeyFor } from '../adapters/s3.ts';
import { ARTIFACT_READ_SCOPE, ARTIFACT_WRITE_SCOPE, type ArtifactActor, type ReleaseFile, type SiteSession } from '../ports.ts';
import { RequestError } from '../request-error.ts';
import { splitAccess } from './access-tool.ts';
import { readBody } from '../stream.ts';
import type { FilesReport } from '../app.ts';
import { createPagesArtifactApplication } from './artifact-application.ts';
import { approvedImportQuery, approvedV0Import } from './cutover.ts';
import type { PagesModerationOptions } from './moderation.ts';
import { listedVisibility, pageCheckColumns, pageCheckJoins, type PageCheckRow } from './public-pages.ts';
import { rulesRevision } from './public-rules.ts';
import { MissingBlobError, type PagesReaderOptions } from './reader.ts';
import { createPageSurvey, surveyHeaderName, type SurveyEntry } from './page-survey.ts';
import { createPagesManagementUnit, finalizeClient, pendingInvitations, principalOf, transaction } from './sharing.ts';

export type PublicationHooks = {
  /** Before each publication of an account. */
  before?(actorId: string): Promise<void>;
  /** After a page has another present version. Its failure never fails the publication. */
  after(artifactId: string): Promise<void>;
  /** One run at a time, while Pages accepts publications. */
  everyMinute(): Promise<void>;
  /** Ends the work in progress. */
  stop(): Promise<void>;
};

export type PagesArtifactsReaderHost = PagesReaderOptions & PagesModerationOptions & {
  recordSignIn(session: SiteSession): Promise<void>;
  /** Tells the publications and the minutes to the pages open to everyone. */
  publications(hooks: PublicationHooks): void;
};

const baseProfile = compileArtifactsProfile({
  ...RADAR_ARTIFACTS_PROFILE,
  profileRevisionId: 'pages-artifacts.v2',
  requireExpectedCurrentReleaseId: true,
  resultEnvelopeVersion: 2,
  rules: {
    ...RADAR_ARTIFACTS_PROFILE.rules, allowPublicSharing: false, reservedFirstSegments,
    mimeTypes: ['html', 'css', 'js', 'json', 'svg', 'ico', 'png', 'woff2', 'mp4', 'webm'].map((ext) => assetMime(`asset.${ext}`)),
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
/** The operations that change the present version of a page. */
const publications = new Set(['publish', 'publish_bundle', 'publish_bundle_v2', 'revert']);
const refusal = { allowed: false, reason: 'denied',
  publicCode: 'access_denied', status: 403, retriable: false } as const;

export function pagesArtifactsMode(value = 'legacy') {
  if (value === 'legacy' || value === 'off' || value === 'readonly' || value === 'on') return value;
  throw new Error('PAGES_ARTIFACTS');
}

export const artifactStorageEnv = {
  endpoint: 'PAGES_V1_S3_ENDPOINT', region: 'PAGES_V1_S3_REGION', bucket: 'PAGES_V1_S3_BUCKET',
  writerKey: 'PAGES_V1_S3_WRITER_ACCESS_KEY', writerSecret: 'PAGES_V1_S3_WRITER_SECRET_KEY',
  readerKey: 'PAGES_V1_S3_READER_ACCESS_KEY', readerSecret: 'PAGES_V1_S3_READER_SECRET_KEY',
} as const;

/**
 * Capability check, not a version string: browser upload needs the installed
 * artifacts package to admit the per-file, per-release byte and file-count
 * budgets Pages advertises to the browser (120 files, 32 MiB per file within
 * 64 MiB). The limits are read from the package itself, so a compatible later
 * release keeps the feature on.
 */
export function pagesBrowserUploadCapable(limits: { maxFiles?: unknown; maxFileBytes?: unknown; maxTotalBytes?: unknown } = DEFAULT_PUBLICATION_LIMITS) {
  return typeof limits.maxFiles === 'number' && Number.isFinite(limits.maxFiles) && limits.maxFiles >= maxFiles
    && typeof limits.maxFileBytes === 'number' && Number.isFinite(limits.maxFileBytes) && limits.maxFileBytes >= maxFileBytes
    && typeof limits.maxTotalBytes === 'number' && Number.isFinite(limits.maxTotalBytes) && limits.maxTotalBytes >= maxReleaseBytes;
}

export function pagesBrowserUploadEnabled(value: string | undefined, limits?: Parameters<typeof pagesBrowserUploadCapable>[0]) {
  return value === 'on' && pagesBrowserUploadCapable(limits);
}

/**
 * The connections of the S3 client that serves published files. `requestTimeout` ends when S3 answers with
 * its headers (@smithy/node-http-handler 4.14.2), so it never cuts a body that waits for a slow reader. A
 * `socketTimeout` would: it stays off, and the inactivity guard of the download (stream.ts) closes the
 * connection. 70 connections: the 40 places of signed-in readers (stream.ts), the 20 places of visitors without
 * an account (reader.ts), and ten more for the connections that are closing.
 */
export const readerRequestHandler = (requestTimeout = 5000) => ({
  connectionTimeout: 3000, requestTimeout, throwOnRequestTimeout: true, socketTimeout: 0,
  httpAgent: { maxSockets: 70 }, httpsAgent: { maxSockets: 70 },
});

export function openPagesArtifacts(env: Record<string, string | undefined>, log: (message: string) => void = console.error,
  report?: (event: FilesReport) => void) {
  const options = parseArtifactOptions(env);
  return options && createPagesArtifacts(options, log, report);
}

export function parseArtifactOptions(env: Record<string, string | undefined>, mode = pagesArtifactsMode(env.PAGES_ARTIFACTS),
  config?: PagesConfig) {
  if (mode === 'off' || mode === 'legacy') return;
  const browserUpload = pagesBrowserUploadEnabled(env.PAGES_ARTIFACTS_BROWSER_UPLOAD);
  const required = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(name);
    return value;
  };
  const site = config?.origin ?? pagesOrigin(env.PUBLIC_URL);
  const storageScopeId = site === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';
  const rawBase = config?.host ?? new URL(site).hostname;
  const issuer = (config?.oidcIssuer ?? required('OIDC_ISSUER')).replace(/\/$/, '');
  const maxPages = limit('PAGES_MAX_PAGES_PER_USER', env.PAGES_MAX_PAGES_PER_USER, 50);
  const uploadAttempts = limit('PAGES_UPLOAD_ATTEMPTS_PER_HOUR', env.PAGES_UPLOAD_ATTEMPTS_PER_HOUR, 20);
  const lookups = limit('PAGES_LOOKUP_ATTEMPTS_PER_HOUR', env.PAGES_LOOKUP_ATTEMPTS_PER_HOUR, 30);
  const connectionString = databaseUrl('DATABASE_URL', required('DATABASE_URL'));
  const importApproval = approvedV0Import(env, true)!;
  const approvalParams = [storageScopeId, policyRevision, importApproval.digest, importApproval.completionId];
  const endpoint = required(artifactStorageEnv.endpoint);
  const cookieSecret = createHmac('sha256', required('READER_TICKET_HMAC_KEY')).update('pages-artifact-upload/v1').digest();
  const region = required(artifactStorageEnv.region);
  const bucket = required(artifactStorageEnv.bucket);
  const writerCredentials = { accessKeyId: required(artifactStorageEnv.writerKey), secretAccessKey: required(artifactStorageEnv.writerSecret) };
  const readerCredentials = { accessKeyId: required(artifactStorageEnv.readerKey), secretAccessKey: required(artifactStorageEnv.readerSecret) };
  validateEndpoint(artifactStorageEnv.endpoint, endpoint, 's3');
  return { mode, browserUpload, site, storageScopeId, rawBase, issuer, maxPages, uploadAttempts, lookups,
    connectionString, importApproval, approvalParams, endpoint, cookieSecret, region, bucket, writerCredentials, readerCredentials } as const;
}

type ArtifactOptions = NonNullable<ReturnType<typeof parseArtifactOptions>>;

export function createPagesArtifacts(options: ArtifactOptions, log: (line: string) => void,
  report: (event: FilesReport) => void = () => undefined) {
  return constructPages((onClose, shutdown) => buildArtifacts(options, log, report, onClose, shutdown));
}

function buildArtifacts(options: ArtifactOptions, log: (line: string) => void,
  report: (event: FilesReport) => void, onClose: OnClose, shutdown: PagesLifecycle) {
  const { mode, browserUpload, site, storageScopeId, rawBase, issuer, maxPages, uploadAttempts, lookups,
    connectionString, approvalParams, endpoint, cookieSecret, region, bucket, writerCredentials, readerCredentials } = options;
  const s3Config = { endpoint, region, forcePathStyle: true,
    requestHandler: { connectionTimeout: 3000, requestTimeout: 5000, throwOnRequestTimeout: true },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' } as const;
  const pool = new pg.Pool({ connectionString, max: 8, connectionTimeoutMillis: 2000 });
  onClose(() => pool.end());
  pool.on('error', () => log('Pages Artifacts database connection failed'));
  // The pool only listens to idle connections. One lost while checked out fails its next
  // query; without its own listener, its 'error' event would also stop the process.
  pool.on('connect', (client) => client.on('error', () => undefined));
  const writer = new S3Client({ ...s3Config, credentials: writerCredentials });
  onClose(() => writer.destroy());
  const reader = new S3Client({ ...s3Config, requestHandler: readerRequestHandler(), credentials: readerCredentials });
  onClose(() => reader.destroy());
  // Store header names only (DESIGN section 12): never a value. The SDK types this stack for its generated
  // commands, so the registration goes through unknown; only the names of each response are read.
  const storeHeaderNames = new Set<string>();
  const reportedHeaderNames = new Set<string>();
  let surveyedNames: ReadonlySet<string> | undefined;
  function reportFiles(event: FilesReport) {
    if (event.kind === 'survey') surveyedNames = new Set(event.names);
    report(event);
  }
  function noteStoreHeaders(names: Iterable<string>) {
    for (const raw of names) {
      const name = surveyHeaderName(raw);
      storeHeaderNames.add(name);
      if (surveyedNames && !surveyedNames.has(name) && !reportedHeaderNames.has(name)) {
        reportedHeaderNames.add(name);
        reportFiles({ kind: 'store-header', name });
      }
    }
  }
  (reader.middlewareStack as unknown as { add(middleware: unknown, options: { step: string; name: string }): void })
    .add((next: (args: { input: unknown }) => Promise<{ response: { headers?: Record<string, string> } }>) =>
      async (args: { input: unknown }) => {
        const result = await next(args);
        if (result.response?.headers) noteStoreHeaders(Object.keys(result.response.headers));
        return result;
      }, { step: 'deserialize', name: 'pages-store-header-names' });
  const blobs = createS3BlobStore({ client: writer, bucket });
  const rawBlobs = createS3BlobStore({ client: reader, bucket });
  const staging = createS3StagingStore({ client: writer, bucket });
  const signer = createS3UploadSigner({ client: writer, bucket });
  // Not in readerHost: app.ts gives it to the door of nginx alone.
  const { signGet } = createS3DownloadSigner({ client: reader, bucket, storageScopeId, storeHost: new URL(endpoint).host });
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
  let hooks: PublicationHooks | undefined;
  let minute: Promise<unknown> | undefined;
  // pg applies this read deadline to the approval query alone. Pool.query
  // releases the client with the timeout error, which removes the connection.
  const approvalQuery = { text: approvedImportQuery, values: approvalParams, query_timeout: 5000 };
  async function ready() {
    const { rowCount } = await pool.query(approvalQuery);
    if (!rowCount) throw new Error('Pages Artifacts import is not ready');
  }
  const invocation = new AsyncLocalStorage<{
    approved: ReadonlySet<string>; actorId: string; admin: boolean; artifactId?: string; createdBinding: boolean;
    role?: ShareRole;
  }>();
  const directory: PrincipalDirectoryPort = {
    async searchPeople(scope, query, limit) {
      if (scope !== storageScopeId) return [];
      const exactEmail = normalizeEmail(query) ?? null;
      const folded = query.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLowerCase();
      const { rows } = await pool.query(`SELECT user_ref AS "userRef", display_name AS "displayName", email
        FROM pages_app.artifact_principals WHERE storage_scope_id = $1 AND approved
        AND (($4::text IS NULL AND strpos(lower(regexp_replace(normalize(display_name, NFD), '[\u0300-\u036f]', '', 'g')), $2) > 0)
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
  const publication = createPublicationService({ state: store, intents: store, blobs });
  const lifecycle = createLifecycleService(store, undefined, store);
  const lock = (table: string, column: string) => async (client: FinalizeTxClient) => {
    await client.query(`SELECT ${column} FROM artifacts.${table} WHERE ${column} = $1 FOR UPDATE`, [invocation.getStore()?.artifactId]);
  };
  const publicationPorts = {
    blobs, intents: store, refs, createUnitWriter: createPostgresPublicationUnitWriter,
    getCurrent: publication.getCurrent, getRelease: publication.getRelease, listReleases: publication.listReleases,
    locks: { 'artifact-lifecycle': [lock('artifacts', 'id')], acl: [lock('artifact_access', 'artifact_id')],
      'current-pointer': [lock('artifact_current', 'artifact_id')] },
  };
  const filePublication = createGuardedPublicationService({ ...publicationPorts, coordinator,
    limits: { maxFiles, maxFileBytes, maxTotalBytes: maxReleaseBytes } });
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
    management: { createUnit: (client) => createPagesManagementUnit(client, invocation.getStore()) },
    directory, readerConsent,
    sharingPolicy: { async getSharingPolicy() { return { allowPublicSharing: false, policyRevision }; } },
    isApprovedAccount: (actorId) => invocation.getStore()?.approved.has(actorId) === true,
    actorIsAdmin: (actorId, scope) => {
      const principal = invocation.getStore();
      return scope === storageScopeId && principal?.actorId === actorId && principal.admin;
    },
    uploads: { sessions, staging, signer, idempotency: store },
    publication: publicationPorts,
    publicationUrls: (artifactId, releaseId) => ({
      stableUrl: `https://${artifactId}.${rawBase}/`, versionUrl: `https://${releaseId}.${rawBase}/`,
    }),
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

  // The only read of published bytes: streamed, and never outside this tier's scope.
  const rawReader: PagesReaderOptions['content']['blobs'] = {
    async openBlobBody(key, range) {
      if (!key.startsWith(`artifacts/${storageScopeId}/blobs/sha256/`)) throw new MissingBlobError();
      return rawBlobs.openBlobBody(key, range);
    },
  };
  const readerHost: PagesArtifactsReaderHost = {
    pool, storageScopeId, directory, coordinator, profileDigest: profile.profileDigest, report: reportFiles,
    content: { acls: store, lifecycle, publication, blobs: rawReader }, recordSignIn,
    publications(wanted) { hooks = wanted; },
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
      const publishes = publications.has(operation);
      if (publishes) await hooks?.before?.(actorId);
      const outcome = await invocation.run({ approved, actorId, admin: actor.admin, artifactId: body.artifactId, createdBinding: false }, () =>
        execute({ invocationId, actorId, storageScopeId, authorizeCommit: commitAuthorizer(actor) }));
      if (publishes && outcome.ok && body.artifactId) {
        await hooks?.after(body.artifactId).catch(() => log('Pages check after a publication failed'));
      }
      return outcome;
    } catch {
      return failure('provider_unavailable');
    }
  }

  function execute(request: Omit<HttpRequest, 'actorId' | 'storageScopeId'>, actor: ArtifactActor | null) {
    return dispatch(profile.capabilityForRoute(request.method, request.path), request.body, actor,
      (ctx) => app.execute({ ...request, actorId: ctx.actorId, storageScopeId }, ctx));
  }

  function invoke(tool: ArtifactsToolName, input: unknown, actor: ArtifactActor, listVisibility = false) {
    const { args, role } = tool === 'artifacts_set_access' ? splitAccess(input) : { args: input, role: undefined };
    return dispatch(profile.selectedCapabilities.includes(tool) ? tool : undefined, args, actor, async (ctx) => {
      invocation.getStore()!.role = role;
      const outcome = await tools.execute({ tool, args, invocation: ctx });
      if (role && outcome.ok && outcome.replayed) {
        // The stored answer of an old key says "done": refuse it when the person has another role since.
        const { artifactId, principalId } = args as { artifactId: string; principalId: string };
        if ((await rolesOf(artifactId)).get(principalId) !== role) {
          return { ok: false, failure: classifyArtifactFailure(new ArtifactOperationError('command_conflict'),
            { invocationId: ctx.invocationId, operation: 'set_access', phase: 'admit', commitState: 'not_committed' }) };
        }
      }
      if (tool === 'artifacts_list_access') return withRoles(outcome);
      return tool === 'artifacts_list' ? withListDetails(outcome, ctx.actorId, listVisibility) : outcome;
    });
  }

  // Add the date and visibility to the authorized page of results in one query.
  // The order stays the package's: its cursor follows it, so a sort by this date inside one page of results would be wrong.
  async function withListDetails(outcome: Awaited<ReturnType<ArtifactApp['execute']>>, actorId: string, listVisibility: boolean): Promise<typeof outcome> {
    const listed = outcome.ok && (outcome.result.body as { artifacts?: { artifactId: string }[] }).artifacts;
    if (!outcome.ok || !listed || !listed.length) return outcome;
    const ids = listed.map(({ artifactId }) => artifactId);
    const { rows } = await pool.query<PageCheckRow & { id: string; owner_id: string; published_at: Date | null }>(
      `SELECT a.id, a.owner_id, r.created_at AS published_at ${listVisibility ? `, ${pageCheckColumns}` : ''}
      FROM artifacts.artifacts a
      LEFT JOIN artifacts.artifact_current c ON c.artifact_id=a.id
      LEFT JOIN artifacts.releases r ON r.id=c.release_id
      ${listVisibility ? pageCheckJoins : ''}
      WHERE a.id=ANY($1::uuid[]) AND a.storage_scope_id=$2`, listVisibility ? [ids, storageScopeId, rulesRevision] : [ids, storageScopeId]);
    const details = new Map(rows.map((row) => [row.id, {
      lastPublishedAt: row.published_at?.toISOString() ?? null,
      ...(listVisibility && listedVisibility(row, row.owner_id === actorId)),
    }]));
    return { ...outcome, result: { ...outcome.result, body: { ...outcome.result.body as object,
      artifacts: listed.map((entry) => ({ ...entry, ...(details.get(entry.artifactId) ?? { lastPublishedAt: null }) })) } } };
  }

  /** The package knows only the grant `read`: the role of each person, by userRef, comes from Pages. */
  async function rolesOf(artifactId: string) {
    const { rows } = await pool.query<{ user_ref: string; role: ShareRole }>(`SELECT p.user_ref, r.role
      FROM pages_app.access_roles r JOIN pages_app.artifact_principals p ON p.actor_id = r.principal_id
      WHERE r.artifact_id = $1 AND p.storage_scope_id = $2`, [artifactId, storageScopeId]);
    return new Map(rows.map((row) => [row.user_ref, row.role]));
  }

  async function withRoles(outcome: Awaited<ReturnType<ArtifactApp['execute']>>): Promise<typeof outcome> {
    if (!outcome.ok) return outcome;
    const body = outcome.result.body as { artifactId: string; grants: { userRef: string }[] };
    const roles = await rolesOf(body.artifactId);
    // Complete addresses: only for the owner of the page.
    const owner = (await store.getArtifactAcl(body.artifactId))?.ownerId === invocation.getStore()?.actorId;
    const invitations = owner && (await pendingInvitations(db, body.artifactId, storageScopeId)).map((entry) => ({
      invitationId: entry.grant_id, email: entry.email, role: entry.role, registered: entry.registered,
      expiresAt: entry.expires_at.toISOString() }));
    return { ...outcome, result: { ...outcome.result, body: { ...body, ...(invitations && { invitations }),
      grants: body.grants.map((entry) => ({ ...entry, role: roles.get(entry.userRef) })) } } };
  }

  function publishUploadedFiles(artifactId: string, key: string, files: ReleaseFile[], actor: ArtifactActor,
    expectedCurrentReleaseId: string | null, title?: string) {
    // The first-party form already has the bytes. Use the same package commit
    // service without expanding a 64 MiB archive into JSON number arrays.
    return dispatch('artifacts_publish_bundle_v2', { artifactId }, actor, async (ctx) => {
      const acl = await store.getArtifactAcl(artifactId);
      if (acl?.ownerId !== ctx.actorId || acl.storageScopeId !== storageScopeId) {
        throw new RequestError(403, 'forbidden');
      }
      const hash = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
      const entries = files.map(({ path, mime, bytes }) =>
        [path, mime, createHash('sha256').update(bytes).digest('hex')]).sort(([a], [b]) => a.localeCompare(b));
      const internalKey = hash(['pages-file-upload/v1', storageScopeId, ctx.actorId, artifactId, key]) as FinalizeRequest['internalKey'];
      const result = await filePublication.publishFinalized({
        ...ctx, ownerId: ctx.actorId, artifactId, expectedCurrentReleaseId, policyRevision,
        ...(title && { metadata: { title } }),
        identity: { internalKey, commandHash: hash([expectedCurrentReleaseId, title ?? null, entries]), codecVersion: 'artifacts-command/v1' },
        profile: {}, source: { kind: 'inline-original' },
        files: files.map(({ path, mime, bytes }) => ({ path, mimeType: mime, bytes })),
      });
      if (!result.ok) return { ok: false, failure: { ...result.failure, kind: 'operational' } };
      return { ...result, result: { status: 201, body: { artifactId } } };
    });
  }

  async function listSurveyEntries(): Promise<SurveyEntry[]> {
    // pg reads query_timeout but its types leave it out of a literal: hence the constant, as for approvalQuery.
    const listing = { text: `
      SELECT a.id AS page_id, f->>'digest' AS digest, (f->>'size')::integer AS size, c.release_id = r.id AS current
      FROM artifacts.releases r
      JOIN artifacts.artifacts a ON a.id = r.artifact_id AND a.storage_scope_id = $1
      LEFT JOIN artifacts.artifact_current c ON c.artifact_id = a.id
      CROSS JOIN LATERAL jsonb_array_elements(r.manifest::jsonb -> 'files') f
      WHERE r.state = 'ready' AND a.terminal_deleted_at IS NULL
        AND a.lifecycle_state NOT IN ('deleted', 'purged') AND lower(f->>'mimeType') LIKE 'text/html%'
      ORDER BY (c.release_id = r.id) IS TRUE DESC, a.id, r.created_at, f->>'path'`,
      values: [storageScopeId], query_timeout: 5000 };
    const { rows } = await pool.query<{ page_id: string; digest: string | null; size: number | null; current: boolean | null }>(listing);
    const entries: SurveyEntry[] = [];
    for (const row of rows) {
      const raw = typeof row.digest === 'string' ? row.digest : '';
      const hex = raw.startsWith('sha256:') ? raw.slice(7) : raw;
      if (!/^[0-9a-f]{64}$/.test(hex) || typeof row.size !== 'number' || !Number.isSafeInteger(row.size) || row.size < 0)
        entries.push({ pageId: row.page_id, hex, size: -1, current: row.current === true, unusable: true });
      else entries.push({ pageId: row.page_id, hex, size: row.size, current: row.current === true });
    }
    return entries;
  }

  async function readSurveyPrefix(entry: SurveyEntry, signal?: AbortSignal): Promise<Buffer> {
    if (entry.size === 0) return Buffer.alloc(0);
    const key = `artifacts/${storageScopeId}/blobs/sha256/${entry.hex}`;
    const opened = await rawReader.openBlobBody(key,
      entry.size > 64 * 1024 ? { start: 0, endInclusive: 64 * 1024 - 1 } : undefined);
    return readBody(Object.assign(opened.stream, { cancel: () => opened.cancel() }), 64 * 1024, signal);
  }

  // The survey starts from the sweep timer, never from the constructor: close() must not wait behind
  // the import check, a failed check is tried again at the next minute, and the count runs in the
  // background, one file at a time. close() stops it first.
  const survey = createPageSurvey({ list: listSurveyEntries, readPrefix: readSurveyPrefix,
    report: reportFiles, names: () => storeHeaderNames });
  const surveySignal = new AbortController();
  onClose(() => { survey.stop(); surveySignal.abort(); });
  let surveyed = false;

  let timer = mode === 'on' ? setInterval(() => {
    if (!surveyed) { surveyed = true; void ready().then(() => survey.run(surveySignal.signal)
      .catch(() => log('Pages Artifacts page survey failed')), () => { surveyed = false; }); }
    sweep ??= ready().then(() => sweeper.sweep(undefined, scopes)).catch(() => log('Pages Artifacts upload sweep failed'))
      .finally(() => { sweep = undefined; });
    if (hooks) minute ??= ready().then(() => hooks?.everyMinute()).catch(() => log('Pages checks of the minute failed'))
      .finally(() => { minute = undefined; });
  }, 60_000) : undefined;
  function stopSweep() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }
  onClose(stopSweep);
  timer?.unref();

  return {
    ready, runSurvey: () => survey.run(surveySignal.signal),
    storageScopeId, profile, recordSignIn, execute, invoke, directory, readerConsent, uploadPages, publishUploadedFiles, browserUpload,
    async countUpload(actor: SiteSession) {
      const principal = principalOf(actor);
      if (!await readerHost.approved(principal)) throw new RequestError(403, 'forbidden');
      if (!await countAttempt(principal, 'upload', uploadAttempts)) throw new RequestError(429, 'rate_limited');
    },
    confirmation, upload, readerHost, rawBlobs: rawReader, signGet,
    handle: async (...args: Parameters<typeof execute>) => projectArtifactHttpOutcome(await execute(...args), true),
    async close() {
      stopSweep();
      survey.stop();
      surveySignal.abort();
      try {
        // Nothing in progress: the resources close at once, without a turn of the event loop.
        if (hooks) await hooks.stop();
        if (sweep || minute) await Promise.all([sweep, minute]);
      } finally {
        await shutdown.close();
      }
    },
  };
}
