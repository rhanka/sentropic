import type { IncomingMessage, ServerResponse } from 'node:http';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import pg from 'pg';
import { createShell, pageIdPattern } from '../shell/svelte/host.ts';
import { createOidcSession } from './adapters/oidc.ts';
import { assertSafeId, createPageStore, createS3Clients, type FetchFn, releasePrefix } from './adapters/s3.ts';
import { createPageAccess } from './adapters/sharing-s3.ts';
import { createZipReader } from './adapters/zip.ts';
import { createV0CommentsAuthority } from './comments-authority-v0.ts';
import { openPagesComments, type PagesComments } from './comments/comments.ts';
import { createPageWrites } from './comments/page-writes.ts';
import { withinReadTime } from './comments/read-retry.ts';
import type { PageMetadata, SiteActor } from './ports.ts';
import { isReaderScript } from './reader-agent-payload.ts';
import { createReaderGrant } from './reader-grant.ts';
import { createBodyAdmission } from './body-admission.ts';
import { consentKey, createRawRouter, createSiteRouter, drainBody, errorFor, neutralCsp, permissionsPolicy, publishBodyLimit, rawCsp, RequestError, whileConnected } from './router.ts';
import { createPagesArtifacts, policyRevision } from './v1/artifacts.ts';
import { createArtifactCommentsAuthority } from './v1/comments-authority.ts';
import { constructPages, createPagesDrain, type OnClose, type PagesLifecycle } from './handler.ts';
import type { PagesOptions } from './options.ts';
import { createPagesMcpAuth } from './v1/mcp-auth.ts';
import { createPagesModeration } from './v1/moderation.ts';
import { createFollowRows } from './v1/follow-rows.ts';
import { createFollowAddress, createFollowService } from './v1/follow-service.ts';
import { startOwnDomainLoop } from './v1/own-domain-loop.ts';
import { createPagesDomains } from './v1/own-domains.ts';
import { defaultProtection } from './v1/public-checks.ts';
import { createPublicPages } from './v1/public-pages.ts';
import { publicRoot } from './v1/public-root.ts';
import { createPagesReader, revokeReaderSession, type SignGet } from './v1/reader.ts';
import { createPagesSharing } from './v1/sharing.ts';
import { createDownloadPlaces, DownloadError, pipeBody, StreamedResponse } from './stream.ts';

export { parsePagesOptions, type PagesOptions } from './options.ts';

export { createPagesServer } from './standalone.ts';

/** Fixed shapes only (DESIGN section 7): counts, identifiers and header names, never a value or a text. */
export type FilesReport =
  | { kind: 'survey'; files: number; ok: number; utf16: number; no_text: number; unread: number; names: string[] }
  | { kind: 'no-place'; pageId: string; reason: 'utf-16' | 'no-text'; current: boolean }
  | { kind: 'digest'; digest: string }
  | { kind: 'store-header'; name: string };

export type PagesDependencies = {
  assets?: string;
  s3Fetch?: FetchFn;
  log?: (message: string) => void;
  report?: (event: FilesReport) => void;
};

/** What a host adds to the parsed options. Standalone and joint set neither. */
export type PagesServiceOptions = PagesOptions & {
  /** The deadline of each visibility question of a visitor to the database. */
  publicReadTimeoutMs?: number;
  /** Only the instance sets this: its relay removes the header that tells the served version. */
  reportRead?: boolean;
};

const readRelease = 'X-Pages-Read-Release';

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

export function createPagesService(options: PagesServiceOptions, dependencies: PagesDependencies = {}) {
  return constructPages((onClose, shutdown) => buildService(options, dependencies, onClose, shutdown));
}

function buildService(options: PagesServiceOptions, { assets, s3Fetch = fetch, log = console.error, report }: PagesDependencies,
  onClose: OnClose, shutdown: PagesLifecycle) {
  const { site, siteHost, separateBase, reportContact, mode, readerKey, sessionOptions, sessionRegistry, importApproval } = options;
  const admission = createBodyAdmission();
  const shell = createShell(site, siteHost, 'v0', assets);
  const scope = site === 'https://pages.sent-tech.ca' ? 'pages-prod' : 'pages-preprod';

  function adapters() {
    const zip = createZipReader();
    const artifacts = options.artifacts && createPagesArtifacts(options.artifacts, log, report);
    let stopDomains: (() => Promise<void>) | undefined;
    if (artifacts) onClose(async () => {
      if (stopDomains) await stopDomains();
      await artifacts.close().catch(() => log('Pages Artifacts shutdown failed'));
    });
    const contentPool = artifacts?.readerHost.pool;
    const sessionPool = sessionRegistry && importApproval && (!contentPool || sessionRegistry !== options.artifacts?.connectionString)
      ? new pg.Pool({ connectionString: sessionRegistry, max: 2, connectionTimeoutMillis: 2000 }) : undefined;
    if (sessionPool) onClose(() => sessionPool.end().catch(() => log('Pages session database shutdown failed')));
    sessionPool?.on('error', () => log('Pages session database connection failed'));
    // Same reason as the content pool: a connection lost while checked out must not stop the process.
    sessionPool?.on('connect', (client) => client.on('error', () => undefined));
    const registryPool = sessionPool ?? contentPool;
    // The content database can be a writable restore of the issuing registry.
    const revokeSession = sessionRegistry && registryPool && importApproval
      ? (id: string) => revokeReaderSession(registryPool, scope, policyRevision, importApproval, id) : undefined;
    return artifacts ? artifactRoutes(artifacts) : legacyRoutes();

    function artifactRoutes(artifacts: ReturnType<typeof createPagesArtifacts>) {
      const host = artifacts.readerHost;
      // Not given `log`: the instance drops the lines of Pages, and the operator must see this one.
      const publicPages = options.publicBase === undefined ? undefined : createPublicPages({ ...host, site,
        base: options.publicBase, lookupTimeoutMs: options.publicReadTimeoutMs, protection: { ...defaultProtection, contact: reportContact } });
      const readOnly = mode === 'readonly';
      const ownDomains = options.ownDomainsNamespace && options.ownDomainPolicy && publicPages
        ? createPagesDomains(host, siteHost, options.ownDomainsNamespace, options.ownDomainPolicy, console.error) : undefined;
      if (ownDomains) stopDomains = startOwnDomainLoop(ownDomains, console.error, readOnly);
      const reader = createPagesReader({ ...host, publicPage: publicPages?.publicPage }, site, readerKey, registryPool);
      const sharing = createPagesSharing(host);
      const auth = createOidcSession({
        ...sessionOptions, revokeSession, sessions: reader.sessions, sessionAudience: readOnly ? 'v1-readonly' : 'v1',
        recordSignIn: readOnly ? undefined : async (session) => {
          await host.recordSignIn(session);
          await sharing.redeem(session);
        },
      });
      const authority = createArtifactCommentsAuthority(host, reader);
      const pageWrites = createPageWrites();
      // The follow reads through the comments service, and the comments
      // service shows the follow state: each reaches the other later.
      const commentsRef: { current?: PagesComments<SiteActor> } = {};
      const followService = createFollowService({ rows: createFollowRows(registryPool!, scope), pageWrites,
        settings: { sending: options.followSending },
        readWaiting: (principal, pageId, signal) => commentsRef.current!.listArtifactCommentsAsPrincipal(principal, pageId, signal),
        openAsPrincipal: (principal, pageId) => authority.openAsPrincipal(principal, pageId) });
      const comments = openPagesComments(options.comments, { capabilities: authority.capabilities, resolver: authority.resolver,
        authorship: authority.authorship, decisions: { resolve: async () => null } },
      { assets, authority, readOnly, artifactAuthority: true, pageWrites, follow: followService });
      commentsRef.current = comments;
      onClose(() => comments.close().catch(() => log('Pages comments database shutdown failed')));
      return {
        artifacts, probe: artifacts.ready, ownDomains,
        siteRoute: createSiteRouter({
          shell, auth, zip, comments, log, admission, confirmLinks: options.confirmLinks,
          v1: { artifacts: { ...artifacts, actor: auth.artifactsActor }, reader, sharing, browserUpload: artifacts.browserUpload,
            moderation: createPagesModeration(host, Boolean(publicPages)), publicPages, ownDomains, countUpload: artifacts.countUpload,
            publishUploadedFiles: artifacts.publishUploadedFiles, readOnly,
            mcpAuth: createPagesMcpAuth({ siteOrigin: site, oidcIssuer: sessionOptions.issuer, env: options.mcp }).mcp,
            follow: createFollowAddress(followService), followService },
          ready: artifacts.ready,
        }),
        rawRoute: createRawRouter(site, { assets, artifactReader: reader, commentsEnabled: comments.enabled, separateBase, log }),
      };
    }

    function legacyRoutes() {
      if (!options.legacy) throw new Error('PAGES_ARTIFACTS');
      const { storage, maxPagesPerUser, uploadAttemptsPerHour, lookupAttemptsPerHour } = options.legacy;
      const { writer, reader, prefix } = createS3Clients(storage, (input, init) =>
        s3Fetch(input, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000) }));
      const readOnly = mode === 'off';
      const pageWrites = createKeyMutex();
      const access = createPageAccess(writer, prefix, pageWrites, Date.now, { readOnly });
      const pages = createPageStore(writer, { prefix, maxPagesPerUser });
      const hasConsent = async (page: PageMetadata, actor: SiteActor) => !!await writer.head(consentKey(prefix, page, actor));
      const authority = createV0CommentsAuthority(scope, pages, access, hasConsent);
      const probe = () => writer.list(prefix + '/pages/.readiness/');
      const comments = openPagesComments(options.comments, { capabilities: authority.capabilities, resolver: authority.resolver,
        decisions: { resolve: async () => null } }, { assets, authority, readOnly });
      onClose(() => comments.close().catch(() => log('Pages comments database shutdown failed')));
      const { issuer: tickets, verifier } = createReaderGrant(readerKey);
      return {
        artifacts: undefined, probe, ownDomains: undefined,
        siteRoute: createSiteRouter({
          shell, admission, confirmLinks: options.confirmLinks, auth: createOidcSession({ ...sessionOptions, revokeSession, recordSignIn: readOnly ? undefined : access.recordSignIn }), zip, comments, log,
          legacy: {
            pages, reader, tickets, access, hasConsent, pageWrites, readOnly,
            grantConsent: (page, actor) =>
              writer.put(consentKey(prefix, page, actor), { contentType: 'application/json', bytes: Buffer.from('{}') }),
            hasRelease: async (pageId, releaseId) => {
              assertSafeId('release id', releaseId);
              return (await writer.list(releasePrefix(prefix, pageId, releaseId) + '/')).length > 0;
            },
            uploadAttemptsPerHour, lookupAttemptsPerHour,
          },
          ready: probe,
        }),
        rawRoute: createRawRouter(site, { assets, reader, verifier, access, readOnly, commentsEnabled: comments.enabled, log,
          currentReleaseId: async (id) => (await pages.getPage(id))?.releaseId ?? null }),
      };
    }
  }
  const { siteRoute, rawRoute, artifacts, probe, ownDomains } = adapters();
  // The host relay admits 64 requests at the present door; nothing limits the door of nginx, and the database pool
  // has 8 connections. So 64 requests at once, 32 for one page; the others wait up to 10 s.
  const takeTurn = createDownloadPlaces({ max: 64, perAccount: 32 });
  const requireImport = async () => artifacts?.ready().catch(() => { throw new RequestError(503, 'storage_unavailable'); });

  /** `signGet` is given at the door of nginx only, which serves the content hosts alone: the site is unknown there. */
  async function handle(req: IncomingMessage, res: ServerResponse, stopped: boolean, signGet?: SignGet) {
    const arrived = performance.now();
    const host = req.headersDistinct.host?.length === 1 ? req.headers.host : undefined;
    const separateId = separateBase && shell.artifactId(host, separateBase);
    const isSite = !signGet && host === siteHost;
    const isPublicRoot = !signGet && separateBase !== undefined && host === separateBase;
    const pageHostId = separateId || shell.artifactId(host);
    const ownId = host && !signGet && !isSite && !isPublicRoot && !pageHostId ? ownDomains?.page(host) : undefined;
    const rawId = pageHostId || ownId;
    const target = req.url ?? '';
    const path = target.split('?', 1)[0];
    const readerScript = isReaderScript(req.method, path);
    const isPage = /^\/p\//.test(path) && pageIdPattern.test(path.slice(3));

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Permissions-Policy', permissionsPolicy);
    // An ordinary cached script must never satisfy a service worker script request.
    if (rawId) res.setHeader('Vary', readerScript && !ownId
      ? 'Service-Worker, Sec-Fetch-Dest, Accept-Encoding' : 'Service-Worker, Sec-Fetch-Dest');
    if (rawId) res.setHeader('Content-Security-Policy', separateId || ownId ? neutralCsp(site, true) : rawCsp(site));
    if (isSite) res.setHeader('Content-Security-Policy', shell.csp(isPage ? path.slice(3) : undefined));

    if (stopped) {
      res.setHeader('Connection', 'close');
      return send(req, res, rawId || isSite || isPublicRoot
        ? Response.json({ code: 'storage_unavailable' }, { status: 503 })
        : Response.json({ code: 'not_found' }, { status: 404 }));
    }

    let result: Response;
    let servedRelease: string | undefined;
    let failure: unknown;
    let turn: Awaited<ReturnType<typeof takeTurn>>;
    try {
      if ((!rawId && !isSite && !isPublicRoot) || !target.startsWith('/') || target.startsWith('//') || /[\\#\u0000-\u0020\u007f]/u.test(target)) {
        result = Response.json({ code: 'not_found' }, { status: 404 });
      } else if (isPublicRoot && reportContact) {
        result = publicRoot(req, path, reportContact);
      } else if (host && ownId) {
        result = await rawRoute({ req, target, path, origin: `https://${host}` }, ownId, () => ownDomains?.page(host) === ownId);
      } else if (rawId) {
        if (signGet) {
          turn = await whileConnected({ req }, (signal) => takeTurn(rawId, signal));
          if (!turn) throw new RequestError(503, 'too_many_requests', { retryAfter: 5 });
        }
        if (!readerScript && (!separateId || req.method === 'GET' || req.method === 'HEAD')) await requireImport();
        const origin = separateId ? `https://${host}` : shell.rawOrigin(rawId);
        const served = options.reportRead && !signGet && separateId ? (releaseId: string) => { servedRelease = releaseId; } : undefined;
        result = await rawRoute({ req, target, path, origin, signGet, served }, rawId);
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
    } finally {
      turn?.release();
    }
    // Every publish refusal (origin, session, directory, quota, storage) is decided
    // before the body is read. A 413 is about the body itself and still cuts it.
    // The upload-page routes are left out: their JSON metadata is at most 64 KiB.
    const publishLimit = isSite && req.method === 'POST' ? publishBodyLimit(path) : undefined;
    if (publishLimit !== undefined && result.status !== 413) await drainBody(req, publishLimit);
    // Only log a fixed origin label and status. URLs, headers and upstream error strings may contain credentials.
    if (result.status >= 500) log(failureLine(failure, `Pages ${rawId ? 'raw' : 'site'} request failed (${result.status})`));
    // nginx copies this header of a yes to the visitor before it follows the address, and cannot remove it.
    if (result.headers.has('X-Accel-Redirect')) res.removeHeader('Cache-Control');
    if (servedRelease && (result.status === 200 || result.status === 206)) res.setHeader(readRelease, servedRelease);
    await send(req, res, result);
  }

  const { track, stop, closing, close } = createPagesDrain(admission.stop, shutdown);

  const door = (signGet?: SignGet) => (req: IncomingMessage, res: ServerResponse) => {
    const stopped = closing();
    const work = handle(req, res, stopped, signGet).catch((error) => {
      log(failureLine(error, 'Pages response failed'));
      res.destroy();
    });
    return stopped ? work : track(work);
  };

  async function ready() {
    if (closing()) return false;
    try {
      await track(probe().then(() => undefined));
      return !closing();
    } catch {
      return false;
    }
  }

  return { handler: door(), files: artifacts && door(artifacts.signGet), ready, stop, stopAdmission: admission.stop, close };
}

export type PagesService = ReturnType<typeof createPagesService>;
