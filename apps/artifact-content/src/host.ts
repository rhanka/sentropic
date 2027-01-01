import { createHash, randomBytes } from 'node:crypto';
import { createContentHandler, isServiceWorkerRequest, type ContentHandlerDeps } from '@sentropic/artifacts/content/handler';
import { contentHeaders, GRANT_COOKIE_NAME, grantCookie, parseGrantCookie, type ContentMode } from '@sentropic/artifacts/content/headers';
import { CONTENT_GRANT_TTL_SECONDS, type ContentGrantClaims, type GrantSigner, type TicketRecord } from '@sentropic/artifacts/content/grants';
import { parseContentHost } from '@sentropic/artifacts/content/routing';
import { SUPERVISOR_RELAY_PATH } from '../../../api/src/services/artifacts/live/supervisor-relay';
import { LIVE_CONTROL_PATH, LIVE_FENCE_PATH, type LiveProxy } from './live';
import type { SupervisorRelay } from './supervisor-relay';

export interface ContentActivationInput { flowId: string; ticketId: string; nonce: string | readonly string[]; targetOrigin: string }
/** A successful activation: the consumed ticket the grant is issued from, beside the nonce whose cookie matched it. */
export interface ContentActivationResult { ticket: TicketRecord; nonce: string }
export interface ContentHostOptions {
  baseDomain: string;
  enabled(): boolean;
  grants: GrantSigner;
  current(claims: ContentGrantClaims): Promise<boolean>;
  activate(input: ContentActivationInput): Promise<ContentActivationResult | undefined>;
  acls: Pick<ContentHandlerDeps['acls'], 'getArtifactAcl'>;
  lifecycle: Pick<ContentHandlerDeps['lifecycle'], 'stateOf' | 'canRead'>;
  publication: {
    getCurrent(id: string): Promise<{ releaseId: string; manifest: string } | undefined>;
    getRelease(id: string): Promise<{ releaseId: string; artifactId: string; manifest: string } | undefined>;
  };
  blobs: Pick<ContentHandlerDeps['blobs'], 'getBlob'>;
  /** G1 owner Q2: live account approval re-checked on every content read (fail-closed when absent). */
  isApprovedAccount?: (principalId: string) => boolean | Promise<boolean>;
  /** Host-configured mode (owner decision 05/11): `safe` default, `application` for real SPAs. */
  contentMode?: ContentMode;
  /** Per-release inline script hashes for the served HTML file, application mode only. */
  getScriptHashes?: (filePath: string) => readonly string[] | undefined;
  live?: LiveProxy;
}
const NONCE_COOKIE_PREFIX = '__Host-artifacts_nonce_';
const NONCE_VALUE = /^[A-Za-z0-9_-]{43}$/;
const NONCE_TAG = /^[0-9a-f]{16}$/;
const nonceTag = (nonce: string) => createHash('sha256').update(nonce).digest('hex').slice(0, 16);
const nonceCookieName = (nonce: string) => `${NONCE_COOKIE_PREFIX}${nonceTag(nonce)}`;
/** Empties the matched nonce cookie (same name and Path as issuance, Max-Age=0) and no other. */
const clearNonceCookie = (nonce: string) => `${nonceCookieName(nonce)}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
function nonceCookies(header: string | null): readonly string[] | undefined {
  const seen = new Set<string>();
  const nonces: string[] = [];
  for (const raw of (header ?? '').split(';')) {
    const part = raw.trim();
    if (!part.startsWith(NONCE_COOKIE_PREFIX)) continue;
    const eq = part.indexOf('=');
    if (eq === -1) return undefined;
    const name = part.slice(0, eq);
    const tag = name.slice(NONCE_COOKIE_PREFIX.length);
    const value = part.slice(eq + 1);
    if (seen.has(name)) return undefined;
    seen.add(name);
    if (!NONCE_TAG.test(tag) || !NONCE_VALUE.test(value) || nonceTag(value) !== tag) continue;
    nonces.push(value);
  }
  return nonces.length > 0 ? nonces : undefined;
}
function json(status: number, value: unknown, headers: Record<string, string> | Headers = {}) {
  const body = JSON.stringify(value);
  const merged = new Headers({ ...contentHeaders({ mimeType: 'application/json', size: status === 204 ? 0 : Buffer.byteLength(body) }),
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'" });
  if (headers instanceof Headers) headers.forEach((headerValue, key) => merged.append(key, headerValue));
  else for (const [key, headerValue] of Object.entries(headers)) merged.set(key, headerValue);
  return new Response(status === 204 ? null : body, { status, headers: merged });
}
const fail = (status: number) => json(status, { error: status === 404 ? 'not_found' : 'content_request_refused' });

/**
 * `POST /_live-supervisor/v1/:podName` (A-LIVE §8.1): the supervisor relay answers on the internal Service Host only
 * (`*.svc.cluster.local`, matching Host header), never on a public content or pages host (404), the same rule as the
 * controller fence path. The listener mounts it ahead of content serving: it depends on its own flag only, not on the
 * content or live flags. `undefined` means another path.
 */
export function createSupervisorRoute(options: { relay?: SupervisorRelay; baseDomain?: string }) {
  return (request: Request): Promise<Response> | undefined => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith(SUPERVISOR_RELAY_PATH)) return undefined;
    const base = options.baseDomain;
    const internal = url.hostname.endsWith('.svc.cluster.local')
      && !(base && (url.hostname === base || url.hostname.endsWith(`.${base}`)))
      && (!request.headers.has('host') || request.headers.get('host') === url.host);
    if (!options.relay || !internal) return Promise.resolve(fail(404));
    return options.relay.relay(request, url.pathname.slice(SUPERVISOR_RELAY_PATH.length));
  };
}

/** HTTP adaptation only. Publication and standalone package ticket redemption are unreachable. */
export function createContentHost(options: ContentHostOptions) {
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(options.baseDomain) || !options.baseDomain.includes('.')) {
    throw new Error('Approved content base domain required');
  }
  const handler = createContentHandler({ ...options,
    // The upstream content handler uses only these read ports, never publication mutations.
    lifecycle: options.lifecycle as ContentHandlerDeps['lifecycle'],
    acls: options.acls as ContentHandlerDeps['acls'],
    publication: options.publication as ContentHandlerDeps['publication'],
    blobs: options.blobs as ContentHandlerDeps['blobs'],
    tickets: { async issue() { throw new Error('Public ticket issuance disabled'); },
      async redeem() { throw new Error('Standalone ticket redemption disabled'); } },
  });
  async function fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const releaseOrigin = parseContentHost(url.host, options.baseDomain);
    const liveOrigin = releaseOrigin ? undefined : options.live?.origin(url.host);
    const origin = releaseOrigin ?? liveOrigin;
    // Controller fences arrive on the internal service Host only, never on a public content or pages host.
    const publicHost = url.hostname === options.baseDomain || url.hostname.endsWith(`.${options.baseDomain}`);
    if (!origin && !publicHost && url.pathname === LIVE_FENCE_PATH && options.enabled() && options.live
      && (!request.headers.has('host') || request.headers.get('host') === url.host)) return await options.live.fence(request) ?? fail(404);
    if (!options.enabled() || url.protocol !== 'https:' || url.port || !origin ||
      (request.headers.has('host') && request.headers.get('host') !== url.host)) return fail(404);
    const cookies = request.headers.get('cookie') ?? '';
    if (cookies.length > 4096) return fail(400);
    if (isServiceWorkerRequest({
      serviceWorker: request.headers.get('service-worker') ?? undefined,
      secFetchDest: request.headers.get('sec-fetch-dest') ?? undefined,
    })) return fail(404);
    if (liveOrigin && url.pathname === LIVE_CONTROL_PATH) return await options.live?.control(request, origin.id) ?? fail(404);
    const live = await options.live?.fetch(request, origin.id);
    if (live) return live;
    // A host-owned pages domain serves live routes only: no release, reader or activation path exists there.
    if (liveOrigin) return fail(404);
    if (url.pathname === '/_reader/nonce' && request.method === 'GET') {
      if (request.headers.has('origin') && request.headers.get('origin') !== url.origin) return fail(403);
      const nonce = randomBytes(32).toString('base64url');
      return json(200, { nonce }, { 'set-cookie': `${nonceCookieName(nonce)}=${nonce}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=60` });
    }
    if (url.pathname === '/_reader/activate' && request.method === 'POST') {
      if (request.headers.get('origin') !== url.origin || request.headers.get('x-artifact-activation') !== '1' ||
        request.headers.get('content-type')?.split(';')[0] !== 'application/json') return fail(403);
      const nonces = nonceCookies(request.headers.get('cookie'));
      if (!nonces) return fail(403);
      // Bounded streaming read; never allocate an unbounded activation body.
      const reader = request.body?.getReader();
      let body = '';
      if (reader) {
        const decoder = new TextDecoder(); let size = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          size += chunk.value.length;
          if (size > 1024) { await reader.cancel(); return fail(400); }
          body += decoder.decode(chunk.value, { stream: true });
        }
        body += decoder.decode();
      }
      let input: { flowId: string; ticketId: string };
      try {
        input = JSON.parse(body);
        if (!input || Object.keys(input).sort().join(',') !== 'flowId,ticketId' ||
          ![input.flowId, input.ticketId].every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(id))) return fail(400);
      } catch { return fail(400); }
      try {
        // W3.a resolves the current app session and commits the package flow+ticket consume.
        const consumed = await options.activate({
          ...input, nonce: nonces.length === 1 ? nonces[0]! : nonces, targetOrigin: url.origin,
        });
        if (!consumed || consumed.ticket.ticketId !== input.ticketId ||
          (consumed.ticket.channel === 'stable' ? consumed.ticket.artifactId : consumed.ticket.releaseId) !== origin.id) return fail(403);
        const token = options.grants.issue(consumed.ticket);
        // The grant cookie is appended first so a reader that takes a single set-cookie value still reads the grant;
        // the second cookie clears exactly the nonce that matched, and no other opening's cookie.
        const headers = new Headers();
        headers.append('set-cookie', grantCookie(token, CONTENT_GRANT_TTL_SECONDS));
        headers.append('set-cookie', clearNonceCookie(consumed.nonce));
        return json(204, null, headers);
      } catch { return fail(403); }
    }
    if (url.pathname === '/_reader' || url.pathname.startsWith('/_reader/') || !['GET', 'HEAD'].includes(request.method)) return fail(404);
    if (cookies.split(';').filter(part => part.trim().startsWith(`${GRANT_COOKIE_NAME}=`)).length !== 1) return fail(401);
    const token = parseGrantCookie(cookies);
    if (!token) return fail(401);
    let claims: ContentGrantClaims;
    try { claims = options.grants.verify(token); } catch { return fail(401); }
    if (!await options.current(claims)) return fail(404);
    const result = await handler.handle({ method: request.method, host: url.host,
      path: url.pathname, cookie: request.headers.get('cookie') ?? undefined,
      accept: request.headers.get('accept') ?? undefined });
    if (result.status === 200) {
      // An artifact id follows the current release (fresh consent on republish); a release id is frozen.
      const current = await options.publication.getCurrent(origin.id);
      if (current !== undefined && current.releaseId !== claims.releaseId) return fail(401);
      try { options.grants.verify(token); } catch { return fail(401); }
      if (!options.enabled() || !await options.current(claims)) return fail(404);
    }
    return new Response(request.method === 'HEAD' ? null : result.bytes ? Buffer.from(result.bytes) : JSON.stringify(result.body),
      { status: result.status, headers: result.headers });
  }
  return { async fetch(request: Request) {
    let response: Response;
    try { response = await fetch(request); } catch { response = fail(500); }
    return request.method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
  } };
}
