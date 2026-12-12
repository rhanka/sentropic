import { createServer } from 'node:http';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import pg from 'pg';
import { createShell } from '../shell/svelte/host.ts';
import { createOidcSession } from './adapters/oidc.ts';
import { assertSafeId, createPageStore, createS3ClientsFromEnv, createS3StagingPortFromEnv, type FetchFn, releasePrefix } from './adapters/s3.ts';
import { createPageAccess } from './adapters/sharing-s3.ts';
import { createV0CommentsAuthority } from './comments-authority-v0.ts';
import { openPagesComments, pagesCommentsConfigured } from './comments/comments.ts';
import type { PageMetadata, SiteActor } from './ports.ts';
import { createReaderGrant } from './reader-grant.ts';
import { createPagesRequestHandler, type PagesRequestHandler } from './mesh.ts';
import { consentKey, createRawRouter, createSiteRouter, RequestError } from './router.ts';
import { artifactStorageEnv, openPagesArtifacts, pagesArtifactsMode, policyRevision } from './v1/artifacts.ts';
import { createArtifactCommentsAuthority } from './v1/comments-authority.ts';
import { approvedV0Import } from './v1/cutover.ts';
import { createPagesMcpAuth } from './v1/mcp-auth.ts';
import { createPagesModeration } from './v1/moderation.ts';
import { createPagesReader, revokeReaderSession } from './v1/reader.ts';
import { createPagesSharing } from './v1/sharing.ts';

type AppOptions = {
  env?: Record<string, string | undefined>;
  s3Fetch?: FetchFn;
  log?: (message: string) => void;
};

const siteOrigins = new Set([
  'https://pages.sent-tech.ca',
  'https://preprod.pages.sent-tech.ca',
]);

const secretNames = [
  'SESSION_ENCRYPTION_KEY', 'PREVIOUS_SESSION_ENCRYPTION_KEY', 'READER_TICKET_HMAC_KEY', 'ADMIN_EMAILS',
  'S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET',
  'S3_WRITER_ACCESS_KEY', 'S3_WRITER_SECRET_KEY', 'S3_READER_ACCESS_KEY', 'S3_READER_SECRET_KEY',
  ...Object.values(artifactStorageEnv),
  'DATABASE_URL', 'PAGES_SESSION_DATABASE_URL', 'PAGES_V0_COMMENTS_DATABASE_URL', 'COMMENTS_CURSOR_KEY',
];

function secretKey(name: string, value = '') {
  if (/^[0-9a-f]{64}$/i.test(value)) return Buffer.from(value, 'hex');
  if (/^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value)) return Buffer.from(value, 'base64');
  throw new Error(`${name} must encode 32 bytes in hex or base64`);
}

function limit(name: string, value: string | undefined, fallback: number) {
  const number = Number(value ?? fallback);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error(`${name} must be a positive integer`);
  return number;
}

/**
 * M6 — the storage deadline composes with the signal of the work it serves
 * instead of replacing it. A caller that aborts (a cancelled request, an
 * abandoned attempt) cancels its storage operation at once; work nobody
 * cancelled still stops at the deadline.
 */
export const storageSignal = (signal: AbortSignal | null | undefined, deadlineMs = 5000): AbortSignal =>
  signal === undefined || signal === null
    ? AbortSignal.timeout(deadlineMs)
    : AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);

export interface PagesHandlerBundle {
  handle: PagesRequestHandler;
  close(): Promise<void>;
}

export function createPagesHandler({ env = process.env, s3Fetch = fetch, log = console.error }: AppOptions = {}): PagesHandlerBundle {
  const site = env.PUBLIC_URL ?? '';
  if (!siteOrigins.has(site)) throw new Error('Invalid Pages tier origins');
  const siteHost = new URL(site).host;
  if (env.PAGES_RAW_BASE !== siteHost) throw new Error('Invalid Pages tier origins');
  if (!env.OIDC_ISSUER || (env.OIDC_CLIENT_ID ?? 'pages') !== 'pages' || (env.SESSION_TTL_HOURS ?? '168') !== '168') {
    throw new Error('Invalid Pages OIDC configuration');
  }
  const shell = createShell(site, siteHost, 'v0');

  function adapters() {
    try {
      const mode = pagesArtifactsMode(env.PAGES_ARTIFACTS);
      const readerKey = secretKey('READER_TICKET_HMAC_KEY', env.READER_TICKET_HMAC_KEY);
      const scope = site === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';
      const importApproval = approvedV0Import(env);
      const sessionOptions = {
        siteOrigin: site, issuer: env.OIDC_ISSUER, adminEmails: env.ADMIN_EMAILS,
        sessionEncryptionKey: secretKey('SESSION_ENCRYPTION_KEY', env.SESSION_ENCRYPTION_KEY),
        previousSessionEncryptionKey: env.PREVIOUS_SESSION_ENCRYPTION_KEY === undefined ? undefined :
          secretKey('PREVIOUS_SESSION_ENCRYPTION_KEY', env.PREVIOUS_SESSION_ENCRYPTION_KEY),
      };
      const artifacts = openPagesArtifacts(env, log);
      const contentPool = artifacts?.readerHost.pool;
      const sessionRegistry = env.PAGES_SESSION_DATABASE_URL;
      const sessionPool = sessionRegistry && importApproval && (!contentPool || sessionRegistry !== env.DATABASE_URL)
        ? new pg.Pool({ connectionString: sessionRegistry, max: 2, connectionTimeoutMillis: 2000 }) : undefined;
      sessionPool?.on('error', () => log('Pages session database connection failed'));
      const registryPool = sessionPool ?? contentPool;
      // The content database can be a writable restore of the issuing registry.
      const revokeSession = sessionRegistry && registryPool && importApproval
        ? (id: string) => revokeReaderSession(registryPool, scope, policyRevision, importApproval, id) : undefined;
      if (artifacts) {
        const host = artifacts.readerHost;
        const reader = createPagesReader(host, site, readerKey, registryPool);
        const sharing = createPagesSharing(host);
        const readOnly = mode === 'readonly';
        const auth = createOidcSession({
          ...sessionOptions, revokeSession, sessions: reader.sessions, sessionAudience: readOnly ? 'v1-readonly' : 'v1',
          recordSignIn: readOnly ? undefined : async (session) => {
            await host.recordSignIn(session);
            await sharing.redeem(session);
          },
        });
        const authority = createArtifactCommentsAuthority(host, reader);
        const comments = openPagesComments(env, { capabilities: authority.capabilities, resolver: authority.resolver,
          decisions: { resolve: async () => null } }, { authority, readOnly, artifactAuthority: true });
        return {
          comments, artifacts, sessionPool,
          siteRoute: createSiteRouter({
            shell, auth, staging: artifacts.stagingPort,
            stagingKeyPrefix: `pages-staging/${artifacts.storageScopeId}`, comments, log,
            v1: { artifacts: { ...artifacts, actor: auth.artifactsActor }, reader, sharing, browserUpload: artifacts.browserUpload,
              moderation: createPagesModeration(host), countUpload: artifacts.countUpload,
              publishUploadedFiles: artifacts.publishUploadedFiles, readOnly,
              mcpAuth: createPagesMcpAuth({ siteOrigin: site, oidcIssuer: env.OIDC_ISSUER as string, env }).mcp },
            ready: artifacts.ready,
          }),
          rawRoute: createRawRouter(site, { artifactReader: reader, commentsEnabled: pagesCommentsConfigured(env), log }),
        };
      }

      // M6 — the storage deadline composes with the caller's signal instead of
      // replacing it: a cancelled request cancels its storage work at once, and
      // an attempt that outlives the deadline still stops on its own.
      const timedFetch: FetchFn = (input, init) =>
        s3Fetch(input, { ...init, redirect: 'error', signal: storageSignal(init?.signal) });
      const { writer, reader, prefix } = createS3ClientsFromEnv({ ...env }, timedFetch);
      const staging = createS3StagingPortFromEnv({ ...env }, timedFetch);
      const readOnly = mode === 'off';
      const pageWrites = createKeyMutex();
      const access = createPageAccess(writer, prefix, pageWrites, Date.now, { readOnly });
      const pages = createPageStore(writer, {
        prefix, maxPagesPerUser: limit('PAGES_MAX_PAGES_PER_USER', env.PAGES_MAX_PAGES_PER_USER, 50),
      });
      const hasConsent = async (page: PageMetadata, actor: SiteActor) => !!await writer.head(consentKey(prefix, page, actor));
      const authority = createV0CommentsAuthority(scope, pages, access, hasConsent);
      const commentsEnv = { ...env, DATABASE_URL: env.PAGES_V0_COMMENTS_DATABASE_URL || env.DATABASE_URL };
      const comments = openPagesComments(commentsEnv, { capabilities: authority.capabilities, resolver: authority.resolver,
        decisions: { resolve: async () => null } }, { authority, readOnly });
      const { issuer: tickets, verifier } = createReaderGrant(readerKey);
      return {
        comments, sessionPool,
        siteRoute: createSiteRouter({
          shell, auth: createOidcSession({ ...sessionOptions, revokeSession, recordSignIn: readOnly ? undefined : access.recordSignIn }),
          staging, stagingKeyPrefix: `${prefix}/pages-staging`, comments, log,
          legacy: {
            pages, reader, tickets, access, hasConsent, pageWrites, readOnly,
            grantConsent: (page, actor) =>
              writer.put(consentKey(prefix, page, actor), { contentType: 'application/json', bytes: Buffer.from('{}') }),
            hasRelease: async (pageId, releaseId) => {
              assertSafeId('release id', releaseId);
              return (await writer.list(releasePrefix(prefix, pageId, releaseId) + '/')).length > 0;
            },
            uploadAttemptsPerHour: limit('PAGES_UPLOAD_ATTEMPTS_PER_HOUR', env.PAGES_UPLOAD_ATTEMPTS_PER_HOUR, 20),
            lookupAttemptsPerHour: limit('PAGES_LOOKUP_ATTEMPTS_PER_HOUR', env.PAGES_LOOKUP_ATTEMPTS_PER_HOUR, 30),
          },
          ready: () => writer.list(prefix + '/pages/.readiness/'),
        }),
        rawRoute: createRawRouter(site, { reader, verifier, access, readOnly, commentsEnabled: comments.enabled, log,
          page: (id) => pages.getPage(id),
          currentReleaseId: async (id) => (await pages.getPage(id))?.releaseId ?? null }),
      };
    } finally {
      for (const name of secretNames) delete env[name];
    }
  }
  const { siteRoute, rawRoute, comments, artifacts, sessionPool } = adapters();
  const requireImport = async () => artifacts?.ready().catch(() => { throw new RequestError(503, 'storage_unavailable'); });

  const handle = createPagesRequestHandler({ shell, site, siteRoute, rawRoute, requireImport, log });
  let closing: Promise<void> | undefined;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      await comments?.close().catch(() => log('Pages comments database shutdown failed'));
      await sessionPool?.end().catch(() => log('Pages session database shutdown failed'));
      await artifacts?.close().catch(() => log('Pages Artifacts shutdown failed'));
    })();
    return closing;
  };
  return { handle, close };
}

export function createPagesServer(options: AppOptions = {}) {
  const log = options.log ?? console.error;
  const { handle, close } = createPagesHandler(options);
  const requests = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    const request = handle(req, res).catch(() => {
      log('Pages response failed');
      res.destroy();
    }).finally(() => { requests.delete(request); });
    requests.add(request);
  });
  server.once('close', () => {
    // A disconnected caller can leave a handler running after its socket closes.
    if (requests.size) void Promise.allSettled(requests).then(() => close());
    else void close();
  });
  return server;
}
