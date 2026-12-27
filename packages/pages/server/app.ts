import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import pg from 'pg';
import { createShell, pageIdPattern } from '../shell/svelte/host.ts';
import { createOidcSession } from './adapters/oidc.ts';
import { assertSafeId, createPageStore, createS3ClientsFromEnv, type FetchFn, releasePrefix } from './adapters/s3.ts';
import { createPageAccess } from './adapters/sharing-s3.ts';
import { createZipReader } from './adapters/zip.ts';
import { createV0CommentsAuthority } from './comments-authority-v0.ts';
import { openPagesComments, pagesCommentsConfigured } from './comments/comments.ts';
import { withinReadTime } from './comments/read-retry.ts';
import type { PageMetadata, SiteActor } from './ports.ts';
import { createReaderGrant } from './reader-grant.ts';
import { createBodyAdmission, stopOnClose } from './body-admission.ts';
import { consentKey, createRawRouter, createSiteRouter, drainBody, errorFor, permissionsPolicy, publishBodyLimit, rawCsp, RequestError } from './router.ts';
import { artifactStorageEnv, openPagesArtifacts, pagesArtifactsMode, policyRevision } from './v1/artifacts.ts';
import { createArtifactCommentsAuthority } from './v1/comments-authority.ts';
import { approvedV0Import } from './v1/cutover.ts';
import { createPagesMcpAuth } from './v1/mcp-auth.ts';
import { createPagesModeration } from './v1/moderation.ts';
import { createPagesReader, revokeReaderSession } from './v1/reader.ts';
import { createPagesSharing } from './v1/sharing.ts';
import { DownloadError, pipeBody, StreamedResponse } from './stream.ts';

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

/** The log line of a failure: the fixed text of a download that was cut, otherwise `line`. */
export const failureLine = (error: unknown, line: string) => error instanceof DownloadError ? error.message : line;

export async function send(req: IncomingMessage, res: ServerResponse, response: Response, idleMs?: number, sourceMs?: number) {
  const streamed = response instanceof StreamedResponse ? response.body : null;
  const bytes = response.body && !streamed ? Buffer.from(await response.arrayBuffer()) : undefined;
  try {
    for (const [name, value] of response.headers) {
      if (name !== 'set-cookie') res.setHeader(name, value);
    }
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('Set-Cookie', cookies);
    if (!req.complete || response.status === 413) res.setHeader('Connection', 'close');
    res.writeHead(response.status);
  } catch (error) {
    await streamed?.cancel();
    throw error;
  }
  if (streamed) await pipeBody(res, streamed, idleMs, sourceMs);
  else res.end(bytes);
}

export function createPagesServer({ env = process.env, s3Fetch = fetch, log = console.error }: AppOptions = {}) {
  const admission = createBodyAdmission();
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
      const zip = createZipReader();
      const artifacts = openPagesArtifacts(env, log);
      const contentPool = artifacts?.readerHost.pool;
      const sessionRegistry = env.PAGES_SESSION_DATABASE_URL;
      const sessionPool = sessionRegistry && importApproval && (!contentPool || sessionRegistry !== env.DATABASE_URL)
        ? new pg.Pool({ connectionString: sessionRegistry, max: 2, connectionTimeoutMillis: 2000 }) : undefined;
      sessionPool?.on('error', () => log('Pages session database connection failed'));
      // Same reason as the content pool: a connection lost while checked out must not stop the process.
      sessionPool?.on('connect', (client) => client.on('error', () => undefined));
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
          authorship: authority.authorship, decisions: { resolve: async () => null } }, { authority, readOnly, artifactAuthority: true });
        return {
          comments, artifacts, sessionPool,
          siteRoute: createSiteRouter({
            shell, auth, zip, comments, log, admission,
            v1: { artifacts: { ...artifacts, actor: auth.artifactsActor }, reader, sharing, browserUpload: artifacts.browserUpload,
              moderation: createPagesModeration(host), countUpload: artifacts.countUpload,
              publishUploadedFiles: artifacts.publishUploadedFiles, readOnly,
              mcpAuth: createPagesMcpAuth({ siteOrigin: site, oidcIssuer: env.OIDC_ISSUER as string, env }).mcp },
            ready: artifacts.ready,
          }),
          rawRoute: createRawRouter(site, { artifactReader: reader, commentsEnabled: pagesCommentsConfigured(env), log }),
        };
      }

      const { writer, reader, prefix } = createS3ClientsFromEnv({ ...env }, (input, init) =>
        s3Fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }));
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
          shell, auth: createOidcSession({ ...sessionOptions, revokeSession, recordSignIn: readOnly ? undefined : access.recordSignIn }), zip, comments, log,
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
          currentReleaseId: async (id) => (await pages.getPage(id))?.releaseId ?? null }),
      };
    } finally {
      for (const name of secretNames) delete env[name];
    }
  }
  const { siteRoute, rawRoute, comments, artifacts, sessionPool } = adapters();
  const requireImport = async () => artifacts?.ready().catch(() => { throw new RequestError(503, 'storage_unavailable'); });

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const arrived = performance.now();
    const host = req.headersDistinct.host?.length === 1 ? req.headers.host : undefined;
    const rawId = host && shell.artifactId(host);
    const isSite = host === siteHost;
    const target = req.url ?? '';
    const path = target.split('?', 1)[0];
    const isPage = /^\/p\//.test(path) && pageIdPattern.test(path.slice(3));

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', permissionsPolicy);
    // An ordinary cached script must never satisfy a service worker script request.
    if (rawId) res.setHeader('Vary', 'Service-Worker, Sec-Fetch-Dest');
    if (rawId || isSite) res.setHeader('Content-Security-Policy', rawId ? rawCsp(site) : shell.csp(isPage ? path.slice(3) : undefined));

    let result: Response;
    let failure: unknown;
    try {
      if ((!rawId && !isSite) || !target.startsWith('/') || target.startsWith('//') || /[\\#\u0000-\u0020\u007f]/u.test(target)) {
        result = Response.json({ code: 'not_found' }, { status: 404 });
      } else if (rawId) {
        await requireImport();
        result = await rawRoute({ req, target, path, origin: shell.rawOrigin(rawId) }, rawId);
      } else {
        const logout = path === '/auth/logout' && req.method === 'POST';
        const answer = async (signal?: AbortSignal) => {
          if (path !== '/healthz' && path !== '/readyz' && !logout) await requireImport();
          return siteRoute({ req, target, path, origin: site, signal, arrived });
        };
        // The comments of a page are read in a bounded time, all its steps included. A download has its own (read-budget.ts).
        const commentsRead = req.method === 'GET' && path.startsWith('/api/comments/') && !path.endsWith('/export');
        result = await (commentsRead ? withinReadTime(arrived, answer) : answer());
      }
    } catch (error) {
      failure = error;
      result = errorFor(error);
    }
    // Every publish refusal (origin, session, directory, quota, storage) is decided
    // before the body is read. A 413 is about the body itself and still cuts it.
    // The upload-page routes are left out: their JSON metadata is at most 64 KiB.
    const publishLimit = isSite && req.method === 'POST' ? publishBodyLimit(path) : undefined;
    if (publishLimit !== undefined && result.status !== 413) await drainBody(req, publishLimit);
    // Only log a fixed origin label and status. URLs, headers and upstream error strings may contain credentials.
    if (result.status >= 500) log(failureLine(failure, `Pages ${rawId ? 'raw' : 'site'} request failed (${result.status})`));
    await send(req, res, result);
  }

  const requests = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    const request = handle(req, res).catch((error) => {
      log(failureLine(error, 'Pages response failed'));
      res.destroy();
    }).finally(() => { requests.delete(request); });
    requests.add(request);
  });
  stopOnClose(server, admission);
  server.once('close', () => {
    // A disconnected caller can leave a handler running after its socket closes.
    const closeAdapters = () => {
      void comments?.close().catch(() => log('Pages comments database shutdown failed'));
      void sessionPool?.end().catch(() => log('Pages session database shutdown failed'));
      void artifacts?.close().catch(() => log('Pages Artifacts shutdown failed'));
    };
    if (requests.size) void Promise.allSettled(requests).then(closeAdapters);
    else closeAdapters();
  });
  return server;
}
