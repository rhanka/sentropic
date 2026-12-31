import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { loadReaderAgent } from './reader-agent-pin.ts';
import { readerAgentPath, readerAgentTag, readerSelectionPath } from './reader-agent-payload.ts';
import { acceptsGzip, prepareReaderScript } from './reader-script-response.ts';
import type { IncomingMessage } from 'node:http';
import { maskEmailHint, type KeyMutex } from '@sentropic/artifacts/server/ports';
import { isPageType } from '@sentropic/artifacts/content/headers';
import { isGzipFileType, ProxyYesTooLargeError, proxyAnswerHeaders } from '@sentropic/artifacts/content/proxy-answer';
import { projectArtifactHttpOutcome } from '@sentropic/artifacts/http';
import { validateFileBytes } from '@sentropic/artifacts/server/mime';
import { defaultTreeAdapter } from 'parse5';
import type { PageAccessChange } from '../core/src/ports/pages.ts';
import { assetMime, bundleError, bundleIssue, InvalidBundle, maxReleaseBytes } from '../core/src/ports/profile.ts';
import { pageIdPattern, type createShell } from '../shell/svelte/host.ts';
import { selectionDigest } from '../core/src/review/selection-pin.ts';
import { noncePattern, readerCookieAge, type ReaderGrantVerifier } from './reader-grant.ts';
import {
  LOGOUT_DONE_PATH, OAUTH_CALLBACK_PATH, type OidcSessionPort, type PageAccessPort,
  type PageMetadata, type PageStorePort, type ReaderTicketIssuerPort, type ReleaseFile, type ReleaseReaderPort,
  type SiteActor, type ZipReaderPort,
} from './ports.ts';
import { assertSafeId, pagePrefix, userKeyFor } from './adapters/s3.ts';
import { createIconCache, publishedIcon } from './favicon.ts';
import { MAX_PREFIX, parseHeadPrefix } from './head-prefix.ts';
import { type Body, createGzipBudget, DownloadError, gzipBody, type Insertion, insertedBody, primedBody, releasingBody, StreamedResponse, webBody } from './stream.ts';
import { ZIP_LIMITS } from './adapters/zip.ts';
import { createBodyAdmission, type BodyAdmission, jsonExcess, largeBodyBytes, maxInlineBytes, maxJsonValues, maxTextBytes } from './body-admission.ts';
import type { PagesComments } from './comments/comments.ts';
import type { McpAuth } from '@sentropic/mcp-auth';
import { createPagesArtifactRoutes, pagesMcpPath, type PagesArtifactHost, type ReadJson } from './v1/artifact-routes.ts';
import { readerLinkScript } from './reader-links.ts';
import { readerHeaderScript } from './reader-header-script.ts';
import { RequestError } from './request-error.ts';
import { principalOf } from './v1/sharing.ts';
import type { createPagesReader, FileAddress, ReaderGrantResult, SignGet } from './v1/reader.ts';
import type { createPagesSharing } from './v1/sharing.ts';
import type { openPagesArtifacts } from './v1/artifacts.ts';
import type { createPagesModeration } from './v1/moderation.ts';
import type { FollowAddressInput, FollowService } from './v1/follow-service.ts';
import type { PublicPages } from './v1/public-pages.ts';
import { publicNotFound } from './v1/public-root.ts';
import { visibilityError, visibilityPage, visibilityPath, wantsVisibilityJson } from './v1/visibility-page.ts';

const rawControls = new Set(['auth', '_session', 'api', 'upload', 'comments', 'admin']);
// @sentropic/design-system-review-core 0.2.2, ./agent export (22,754 bytes).
const readerAgentDigest = '6e6aecdcbb531c6fb2d65740f07a8e9b7877015ace60f681e8e4db6df7d0cdc5';
const nonceCookie = '__Host-artifacts_nonce';
const grantCookie = '__Host-artifacts_grant';
const personal = 'personal';
const jsonLimit = 64 * 1024;
const unsupportedRequestMethods = new Set(['CONNECT', 'TRACE', 'TRACK']);
// Inline byte arrays can take four JSON bytes per decoded byte, plus file metadata.
// JSON publication (MCP and API) keeps its previous envelope: raising it with
// the form limit would let one JSON body take several hundred MiB of heap.
const publicationJsonLimit = 65 * 1024 * 1024;

/** The body limit of a route that accepts publications, or undefined for any other path. */
export function publishBodyLimit(path: string) {
  if (path === '/upload/publish') return ZIP_LIMITS.maxRequestBytes;
  if (path === pagesMcpPath || /^\/api\/artifacts_publish(?:_bundle(?:_v2)?)?$/.test(path)) return publicationJsonLimit;
}

export const permissionsPolicy = 'publickey-credentials-get=(), publickey-credentials-create=()';
export const rawDoorVary = 'Service-Worker, Sec-Fetch-Dest';
export const rawCsp = (site: string, popups = '') => `sandbox allow-scripts allow-same-origin${popups}; default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; media-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${site}`;

/** A neutral page has no parent page to open its links in a new tab. */
export const neutralCsp = (site: string, separate = false) => rawCsp(separate ? "'none'" : site,
  ' allow-popups allow-popups-to-escape-sandbox');

const bridge = `const parentOrigin = document.querySelector('meta[name="pages-parent-origin"]').content;
let nonce;
let used = false;
window.addEventListener('message', async ({ source, origin, data }) => {
  if (source !== window.parent || origin !== parentOrigin || used || !nonce ||
      data?.type !== 'reader-ticket' || Object.keys(data).length !== 3 ||
      data.flowId !== nonce || typeof data.ticketId !== 'string') return;
  used = true;
  try {
    const response = await fetch('/_reader/activate', {
      method: 'POST',
      headers: { 'X-Artifact-Activation': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ flowId: data.flowId, ticketId: data.ticketId }),
    });
    if (!response.ok) throw new Error('Activation failed.');
    window.parent.postMessage({ type: 'reader-active' }, parentOrigin);
  } catch {
    window.parent.postMessage({ type: 'reader-failed', code: 'activation_failed' }, parentOrigin);
  }
});
const response = await fetch('/_reader/nonce');
if (response.ok) {
  const result = await response.json();
  if (typeof result.nonce === 'string' && /^[A-Za-z0-9_-]{43}$/.test(result.nonce)) {
    nonce = result.nonce;
    window.parent.postMessage({ type: 'reader-nonce', nonce }, parentOrigin);
  }
}
`;

const errorResponse = (status: number, code: string) => Response.json({ code }, { status });
const notFound = () => errorResponse(404, 'not_found');

/** Machine-readable v1 consent-grant outcome mapped to its HTTP status+code. */
export function readerGrantResponse(result: ReaderGrantResult): Response {
  if (result === 'granted') return noContent();
  if (result === 'page_not_found') return errorResponse(404, 'page_not_found');
  if (result === 'release_not_visible') return errorResponse(409, 'release_not_visible');
  return errorResponse(403, 'release_mismatch');
}
const unauthorized = () => errorResponse(401, 'unauthorized');
const forbidden = () => errorResponse(403, 'forbidden');
const noContent = () => new Response(null, { status: 204 });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Bounded re-read window for reader routes when the object store lags its own
// writes: the publish 201 can be answered while a replica still serves the
// previous page metadata (or none at all for a fresh page). Worst case is the
// full window of sleeps (50+100+200+400x5, about 2.4 s) plus store round
// trips; the happy path pays nothing (see readRelease).
const RELEASE_WAIT_MS = 2_000;
const RELEASE_RETRY_BASE_MS = 50;
const RELEASE_RETRY_CAP_MS = 400;

// Per-request release details collected by the reader handlers so a refusal can
// be logged with the releaseId the client asked for and the one the server saw.
type ReaderNote = { pageId?: string; requestedReleaseId?: string; seenReleaseId?: string };

export { RequestError };

const storeErrors = new Map<string, number>([
  ['duplicate_cookie', 400], ['forbidden', 403],
  ['page_not_found', 404], ['page_limit', 409], ['rate_limited', 429],
  ['person_not_shareable', 400], ['invalid_email', 400],
]);

export function errorFor(cause: unknown): Response {
  if (cause instanceof RequestError) {
    const { retryAfter, message } = cause.advice;
    return Response.json({ code: cause.code, ...(message !== undefined && { message }) }, {
      status: cause.status, ...(retryAfter !== undefined && { headers: { 'Retry-After': String(retryAfter) } }),
    });
  }
  if (cause instanceof DownloadError && cause.storage) return errorResponse(503, 'storage_unavailable');
  if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string') {
    const status = storeErrors.get(cause.code);
    if (status) return errorResponse(status, cause.code);
  }
  return errorResponse(500, 'internal_error');
}

type Route = { req: IncomingMessage; origin: string; target: string; path: string;
  /** Aborts when the answer is no longer awaited. */
  signal?: AbortSignal;
  /** When the request arrived (performance.now()). */
  arrived?: number;
  /** Only the files socket can hand off a published file to nginx. */
  signGet?: SignGet;
  /** Receives the version whose file is the answer, on the separate public host alone. */
  served?: (releaseId: string) => void };

const sameOrigin = ({ req, origin }: Route) =>
  req.headers.origin === origin && req.headers['sec-fetch-site'] === 'same-origin';

const mutation = (method: string | undefined) => method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

/** Runs `answer` with a signal that aborts when the client leaves before the answer. */
export async function whileConnected<T>({ req: { socket } }: Pick<Route, 'req'>, answer: (signal: AbortSignal) => Promise<T>) {
  const gone = new AbortController();
  const leave = () => gone.abort();
  if (socket.destroyed) leave();
  socket.once('close', leave);
  try { return await answer(gone.signal); } finally { socket.off('close', leave); }
}

function webRequest({ req, origin, target }: Route, method = req.method, signal?: AbortSignal) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  return new Request(origin + target, { method, headers, signal });
}

const declaresLargeBody = (req: IncomingMessage) => Number(req.headers['content-length']) > largeBodyBytes;

function checkLength(req: IncomingMessage, limit: number) {
  if (Number(req.headers['content-length']) > limit) throw new RequestError(413, 'body_too_large');
}

/**
 * `claim` takes the single place for a large body, or throws. It runs before more than
 * `largeBodyBytes` are kept. A client that stops sending is cut by the HTTP server's
 * `requestTimeout`, which ends this loop with an error.
 */
async function body(req: IncomingMessage, limit: number, claim?: () => void) {
  checkLength(req, limit);
  if (declaresLargeBody(req)) claim?.();
  const chunks: Buffer[] = [];
  let length = 0;
  // Keep the socket open long enough to send a refusal when a chunk crosses a limit.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) throw new RequestError(413, 'body_too_large');
    if (length > largeBodyBytes) claim?.();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

// Read and drop what is left of a refused upload. Answering while the client is
// still sending closes the socket and hides the refusal. Nothing is retained, so
// an anonymous caller costs bandwidth, never memory. After `milliseconds` the answer
// leaves anyway: before the HTTP server cuts the request, which it does after 30 s.
export async function drainBody(req: IncomingMessage, limit: number, milliseconds = 25_000) {
  if (req.complete || Number(req.headers['content-length']) > limit) return;
  let length = 0;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, milliseconds); });
  const drained = (async () => {
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        length += chunk.length;
        if (length > limit) return;
      }
    } catch {
      // The client went away: there is nobody left to answer.
    }
  })();
  await Promise.race([drained, late]);
  clearTimeout(timer);
}

// The text an API caller or an agent reads when its JSON is refused before it is parsed.
const mebibytes = (bytes: number) => `${bytes / 1024 / 1024} MiB`;
const jsonAdvice = {
  json_content_too_large: `A JSON publication holds at most ${mebibytes(maxTextBytes)} of text or ${mebibytes(maxInlineBytes)} of inline "bytes", ` +
    'for all its files. Send larger content with a signed upload (artifacts_create_upload) or with the publication form.',
  too_many_values: `The JSON holds more than ${maxJsonValues} values. ` +
    'Send large data files with a signed upload (artifacts_create_upload) or with the publication form.',
};

/** The bytes of a JSON body that JSON.parse may read. */
async function jsonBody(req: IncomingMessage, limit = jsonLimit, claim?: () => void) {
  const bytes = await body(req, limit, claim);
  const excess = jsonExcess(bytes);
  if (excess) throw new RequestError(413, excess, { message: jsonAdvice[excess] });
  return bytes;
}

function parseJson(bytes: Buffer) {
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // Malformed JSON and a body of the wrong shape have the same response.
  }
  throw new RequestError(400, 'invalid_json');
}

const json = async (req: IncomingMessage) => parseJson(await jsonBody(req));

/** Reads the JSON of a request that may wait in line: until its turn it keeps its bytes, not the objects they make. */
function jsonReader(req: IncomingMessage, limit: number, claim: () => void) {
  let size = 0;
  let kept: Buffer | undefined;
  const read: ReadJson = async (take) => {
    const bytes = kept ?? await jsonBody(req, limit, claim);
    size = bytes.length;
    kept = undefined;
    return take(parseJson(bytes), () => { kept = bytes; });
  };
  return { read, size: () => size };
}

function query({ target, origin }: Route) {
  return new URL(origin + target).searchParams;
}

function pageId(value: unknown) {
  if (typeof value !== 'string' || !pageIdPattern.test(value)) throw new RequestError(400, 'invalid_page_id');
  return value;
}

function rawCookie(name: string, value: string, age = readerCookieAge) {
  return `${name}=${value}; Secure; HttpOnly; Path=/; SameSite=None; Partitioned; Max-Age=${age}`;
}

function readCookie(req: IncomingMessage, name: string) {
  const values = req.headers.cookie?.split(';').map((pair) => pair.trim()).filter((pair) => pair.startsWith(`${name}=`));
  return values?.length === 1 ? values[0].slice(name.length + 1) : '';
}

function rawSegments(path: string) {
  try {
    return path.slice(1).split('/').map(decodeURIComponent);
  } catch {
    return [];
  }
}

function releaseMime(segments: string[]) {
  if (rawControls.has(segments[0]) || segments.some((segment) => /[/:\u0080-\u009f]/u.test(segment))) return '';
  const basename = segments.at(-1);
  const mime = basename?.includes('.') ? assetMime(basename) : '';
  return mime && !bundleError([{ path: segments.join('/'), mime, size: 0 }], false) ? mime : '';
}

function legacyCharsetCouldMove(html: string, start: number, scriptBytes: number) {
  const limit = 1024;
  // Scan raw bytes so declarations in noscript and other non-elements count too.
  // Each token consumes a quote-aware tag (possibly incomplete) or a loose keyword.
  const tokens = /<(?:[^>"']|"[^"]*(?:"|$)|'[^']*(?:'|$))*(?:>|$)|charset/gi;
  const simpleMeta = /^<meta(?:[\t\n\f\r ]+[a-z][\w:-]*(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"<]*"|'[^'<]*'|[^\t\n\f\r "'`=<>]+))?)*[\t\n\f\r ]*\/?>$/i;
  for (const { 0: token, index } of html.slice(0, limit).matchAll(tokens)) {
    if (!/charset/i.test(token)) continue;
    const end = index + token.length;
    if (!simpleMeta.test(token) || (end > start && end + scriptBytes > limit)) return true;
  }
  return false;
}

/** Run the reader scripts before author scripts and policies. Inspect at most MAX_PREFIX bytes. */
export function readerAgentInsertion(bytes: Buffer, scripts = readerAgentTag, legacy = false): Insertion {
  const prefix = bytes.subarray(0, 3).toString('hex');
  const utf16 = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be' : undefined;
  const bom = utf16 ? 2 : prefix === 'efbbbf' ? 3 : 0;
  // HTML delimiters in UTF-8 are ASCII bytes. Latin-1 keeps their parser offsets in bytes.
  const window = bytes.subarray(0, MAX_PREFIX);
  const html = utf16 ? new TextDecoder(utf16).decode(window) : window.toString('latin1', bom);
  const { childNodes } = parseHeadPrefix(html);
  const root = childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'html');
  const head = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find((node) => node.tagName === 'head');
  const doctype = childNodes.find(defaultTreeAdapter.isDocumentTypeNode);
  const doctypeEnd = doctype?.sourceCodeLocation?.endOffset ?? 0;
  const start = head?.sourceCodeLocation?.startTag?.endOffset ??
    root?.sourceCodeLocation?.startTag?.endOffset ?? (html[doctypeEnd - 1] === '>' ? doctypeEnd : 0);
  let position = start;
  const tag = Buffer.from(scripts, utf16 ? 'utf16le' : 'ascii');
  if (utf16 === 'utf-16be') tag.swap16();

  // Bare legacy HTML leaves encoding detection to the browser. Keep the old insertion position when
  // the page may use escape sequences, or if moving earlier could push a charset declaration out of its window.
  if (legacy && !bom && (html.includes('\x1b') || legacyCharsetCouldMove(html, start, tag.length))) {
    const headEnd = head?.sourceCodeLocation?.endTag?.startOffset;
    const body = root?.childNodes.filter(defaultTreeAdapter.isElementNode).find(node => node.tagName === 'body');
    const headGoesOn = window.length === MAX_PREFIX && !body?.sourceCodeLocation && !body?.childNodes.length;
    const lastPolicy = headEnd === undefined && headGoesOn ? head?.childNodes.filter(defaultTreeAdapter.isElementNode).findLast(node =>
      node.tagName === 'meta' && node.attrs.some(({ name }) => name === 'content') &&
      node.attrs.some(({ name, value }) => name === 'http-equiv' && value.trim().toLowerCase() === 'content-security-policy'),
    )?.sourceCodeLocation?.endOffset : undefined;
    position = headEnd ?? lastPolicy ?? start;
  }
  return { offset: bom + position * (utf16 ? 2 : 1), bytes: tag };
}

type LegacyRaw = { reader: ReleaseReaderPort; verifier: ReaderGrantVerifier; access: PageAccessPort;
  currentReleaseId(id: string): Promise<string | null>; readOnly: boolean };
type PagesReader = ReturnType<typeof createPagesReader>;
type RawOptions = {
  artifactReader: Pick<PagesReader, 'redeem' | 'raw' | 'address' | 'grantAge'> & Partial<Pick<PagesReader, 'visitors'>>;
} | LegacyRaw;

export function createRawRouter(site: string, options: RawOptions & { assets?: string; commentsEnabled: boolean; log?: (message: string) => void;
  separateBase?: string;
  /** Shortens the wait for the first byte of S3 in tests. */ sourceMs?: number }) {
  const artifactReader = 'artifactReader' in options ? options.artifactReader : undefined;
  const legacy = 'reader' in options ? options : undefined;
  const rawMode = artifactReader ? 'v1' : 'legacy';
  // One JSON line per refusal on POST /_reader/activate: no cookie, no secret,
  // no user identifier (the raw host has none at this point).
  const rawRefusal = (status: number, code: string, note: ReaderNote) => {
    options.log?.(JSON.stringify({
      at: new Date().toISOString(), route: 'POST /_reader/activate', status, code, mode: rawMode,
      ...(note.pageId !== undefined && { pageId: note.pageId }),
      ...(note.requestedReleaseId !== undefined && { requestedReleaseId: note.requestedReleaseId }),
      ...(note.seenReleaseId !== undefined && { seenReleaseId: note.seenReleaseId }),
    }));
  };
  const { commentsEnabled } = options;
  const gzipBudget = createGzipBudget();
  const agent = commentsEnabled ? loadReaderAgent(readerAgentDigest, options.assets).bytes : undefined;
  const selection = agent ? readFileSync(options.assets ? options.assets + '/selection.js' : new URL('../dist/selection.js', import.meta.url)) : undefined;
  if (selection && createHash('sha256').update(selection).digest('hex') !== selectionDigest) {
    throw new Error('Pages selection digest mismatch');
  }
  const agentResponse = agent && prepareReaderScript(Buffer.from(agent));
  const selectionResponse = selection && prepareReaderScript(
    Buffer.from(`((pagesParentOrigin)=>{${selection}\n})(${JSON.stringify(site)});`), {
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
  const readerScripts = readerLinkScript(site) + (agent ? readerAgentTag : '');
  const headerScript = readerHeaderScript(site, options.assets);
  const scripts = readerScripts + headerScript;
  const document = (route: Route) => route.req.headersDistinct['sec-fetch-dest']?.includes('document');
  // A service worker would outlive the reader grant and could replay cached bytes after
  // expiry or revocation. Browsers mark its script fetches with Service-Worker: script
  // (the only defined value) and, in secure contexts, Sec-Fetch-Dest: serviceworker.
  // The artifact library only denies two file names; refuse any name, in both modes.
  const serviceWorker = ({ req }: Route) => req.headersDistinct['service-worker'] !== undefined ||
    (req.headersDistinct['sec-fetch-dest'] ?? []).some((value) =>
      value.split(',').some((item) => item.trim().toLowerCase() === 'serviceworker'));
  const active = (id: string, grantId: string | null) => grantId === null || legacy?.access.hasReaderGrant(id, grantId);

  async function activate(route: Route, id: string, note: ReaderNote) {
    if (!sameOrigin(route) || route.req.headers['x-artifact-activation'] !== '1') return forbidden();
    const { flowId, ticketId } = await json(route.req);
    const nonce = readCookie(route.req, nonceCookie);
    if (flowId !== nonce || typeof ticketId !== 'string') return forbidden();
    if (artifactReader) {
      const token = await artifactReader.redeem(id, nonce, ticketId);
      if (!token) return notFound();
      const headers = new Headers();
      headers.append('Set-Cookie', rawCookie(nonceCookie, '', 0));
      headers.append('Set-Cookie', rawCookie(grantCookie, token, artifactReader.grantAge));
      return new Response(null, { status: 204, headers });
    }
    const grant = legacy?.verifier.redeem(ticketId, id, nonce);
    if (!legacy || !grant || !await active(id, grant.accessGrantId)) return notFound();
    const seenReleaseId = await legacy.currentReleaseId(id);
    note.requestedReleaseId = grant.releaseId;
    note.seenReleaseId = seenReleaseId ?? undefined;
    if (seenReleaseId !== grant.releaseId) return notFound();
    const headers = new Headers();
    headers.append('Set-Cookie', rawCookie(nonceCookie, '', 0));
    headers.append('Set-Cookie', rawCookie(grantCookie, grant.value));
    return new Response(null, { status: 204, headers });
  }

  function newNonce() {
    const nonce = randomBytes(32).toString('base64url');
    return Response.json({ nonce }, { headers: { 'Set-Cookie': rawCookie(nonceCookie, nonce) } });
  }

  function fileHeaders(result: { status: number; headers: Record<string, string> }, view: 'reader' | 'neutral' | 'separate' = 'reader') {
    const neutral = view !== 'reader';
    const headers = new Headers(result.headers);
    if (neutral) headers.set('X-Robots-Tag', 'noindex');
    const page = isPageType(headers.get('Content-Type') ?? '');
    if (page) {
      headers.delete('X-Frame-Options');
      headers.set('Content-Security-Policy', neutral ? neutralCsp(site, view === 'separate') : rawCsp(site));
      if (!neutral && result.status === 200) headers.delete('Content-Length');
    }
    return { headers, page };
  }

  function varyFileEncoding(headers: Headers, size: number | undefined): boolean {
    if (size === undefined || !Number.isSafeInteger(size) || size < 1024 || !isGzipFileType(headers.get('Content-Type') ?? '')) return false;
    const vary = headers.get('Vary')?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
    const names = new Set(vary.map(value => value.toLowerCase()));
    if (!names.has('*')) {
      const missing = (rawDoorVary + ', Accept-Encoding').split(', ').filter(value => !names.has(value.toLowerCase()));
      headers.set('Vary', [...vary, ...missing].join(', '));
    }
    return true;
  }

  function gzipFileHeaders(headers: Headers) {
    headers.set('Content-Encoding', 'gzip');
    headers.delete('Content-Length');
    headers.delete('Accept-Ranges');
  }

  /** The answer to nginx for one file (contract private-files/1): a yes without a body, or a complete no. */
  function fileAddress(result: FileAddress | undefined, { headers: request, method }: IncomingMessage) {
    if (!result) return notFound();
    const { headers } = fileHeaders(result);
    const eligible = varyFileEncoding(headers, result.size);
    const gzip = result.status === 200 && eligible &&
      request.range === undefined && acceptsGzip(request['accept-encoding'], false);
    if (method === 'HEAD' && gzip) gzipFileHeaders(headers);
    if (method === 'HEAD') return new Response(null, { status: result.status, headers });
    if (result.empty) return new Response(scripts, { status: result.status, headers });
    // The scripts are never left out: this door uses 422 for nothing else.
    if (result.noPlace) return errorResponse(422, 'no_place_for_scripts');
    if (!result.file) return Response.json(result.body, { status: result.status, headers });
    const { object, account, range, mark } = result.file;
    // Header values are bytes: the text of the page goes as latin1.
    const find = mark?.find.toString('latin1');
    return new Response(null, { headers: proxyAnswerHeaders({ headers: Object.fromEntries(headers), object, account, range, gzip,
      csp: headers.get('Content-Security-Policy') ?? rawCsp(site), find,
      replace: find && (mark?.after ? scripts + find : find + scripts) }) });
  }

  /**
   * The answer for an opened file, or nothing when the right to read it has gone. `neutral`: the published
   * bytes alone, for a visitor without an account.
   */
  async function fileAnswer({ method, headers: request }: IncomingMessage, result: Awaited<ReturnType<PagesReader['raw']>>, signal: AbortSignal,
    view: 'reader' | 'neutral' | 'separate' = 'reader') {
    if (!result) return;
    const neutral = view !== 'reader';
    let { stream } = result;
    try {
      const { headers, page } = fileHeaders(result, view);
      const size = Number(result.headers['content-range']?.split('/').at(-1) ?? result.headers['content-length']);
      const eligible = (result.status === 200 || result.status === 206) && varyFileEncoding(headers, size);
      const gzip = eligible && result.status === 200 && request.range === undefined && acceptsGzip(request['accept-encoding']);
      const head = method === 'HEAD';
      if (!neutral && page && result.status === 200 && stream)
        stream = insertedBody(stream, start => readerAgentInsertion(start, scripts));
      if (stream) {
        const primed = await primedBody(stream, signal, options.sourceMs);
        if (!primed) return;
        stream = primed;
        // The last check, once everything before the first byte has been waited for.
        if (!await result.permitted()) {
          await stream.cancel?.();
          return;
        }
      }
      const release = gzip && (stream || head) ? gzipBudget.take(size, head) : undefined;
      if (release) {
        gzipFileHeaders(headers);
        if (stream) stream = releasingBody(gzipBody(stream), release);
      }
      if (stream) return new StreamedResponse(webBody(stream), { status: result.status, headers });
      if (head) return new Response(null, { status: result.status, headers });
      return Response.json(result.body, { status: result.status, headers });
    } catch (error) {
      await stream?.cancel?.();
      throw error;
    }
  }

  /** A file of a neutral page, or nothing when the page is not one. No cookie is read or set. */
  function neutralFile(route: Route, method: string, id: string, { publicPage, rawPublic }: NonNullable<PagesReader['visitors']>,
    separate = false) {
    return whileConnected(route, async (signal) => {
      // A new version can arrive between the decision and the reading: decide again, once.
      for (const last of [false, true]) {
        const page = await publicPage(id);
        if (page?.visibility !== 'neutral') return;
        const result = await rawPublic(page, { method, path: route.path,
          range: route.req.headers.range, accept: route.req.headers.accept }, signal);
        const answer = await fileAnswer(route.req, result, signal, separate ? 'separate' : 'neutral');
        if (separate && (answer?.status === 200 || answer?.status === 206)) route.served?.(page.releaseId);
        if (answer || last || signal.aborted) return answer ?? notFound();
      }
    });
  }

  async function releaseFile(route: Route, id: string, segments: string[]) {
    const method = route.req.method;
    if (method !== 'GET' && method !== 'HEAD') return notFound();
    if (artifactReader) {
      const { visitors } = artifactReader;
      const grantOf = () => readCookie(route.req, grantCookie);
      if (visitors) {
        // The signed-file contract requires script insertion for HTML and cannot carry X-Robots-Tag.
        if (options.separateBase) {
          const headers = route.req.headersDistinct;
          if (headers['sec-fetch-mode']?.join(',') === 'navigate' && headers['sec-fetch-dest']?.join(',') === 'document' &&
              (await visitors.publicPage(id))?.visibility === 'neutral') {
            return new Response(null, { status: 302, headers: { Location: `https://${id}.${options.separateBase}${route.target}` } });
          }
        } else if (document(route) || !visitors.holdsGrant(grantOf())) {
          const answer = await neutralFile(route, method, id, visitors);
          if (answer) return answer;
        }
      }
      if (document(route)) return new Response(null, { status: 302, headers: { Location: `${site}/p/${id}` } });
      const token = grantOf();
      // A client who leaves before the answer starts gives up its place, and closes S3, at once.
      return whileConnected(route, async (signal) => {
        const request = { method, host: new URL(route.origin).host, path: route.path,
          cookie: `${grantCookie}=${token}`, range: route.req.headers.range, accept: route.req.headers.accept };
        if (route.signGet) {
          const result = await artifactReader.address(id, request, token, route.signGet, signal);
          if (!result?.useHandle) {
            try {
              return fileAddress(result, route.req);
            } catch (error) {
              if (!(error instanceof ProxyYesTooLargeError)) throw error;
              // The proxy would have sent HTML whole so the scripts could be inserted.
              if (isPageType(result?.headers['content-type'] ?? '')) request.range = undefined;
            }
          }
        }
        return await fileAnswer(route.req, await artifactReader.raw(id, request, token, signal), signal) ?? notFound();
      });
    }
    if (!legacy || (!legacy.readOnly && method !== 'GET')) return notFound();
    if (legacy.readOnly && route.path === '/') {
      return new Response(null, { status: 302, headers: { Location: `${site}/p/${id}` } });
    }
    const mime = releaseMime(segments);
    if (!mime) return notFound();
    const grant = legacy.verifier.verifyGrant(readCookie(route.req, grantCookie), id);
    if (!grant || !await active(id, grant.accessGrantId)) return notFound();
    if (document(route)) return legacy.readOnly
      ? new Response(null, { status: 302, headers: { Location: `${site}/p/${id}` } }) : forbidden();
    const file = await legacy.reader.getFile(id, grant.releaseId, segments.join('/'));
    if (!file) return notFound();
    let bytes = Buffer.from(file.bytes);
    const headers = new Headers({ 'Content-Type': mime });
    if (mime === 'text/html') {
      const { offset, bytes: tag } = readerAgentInsertion(bytes, scripts, true);
      const existing = readerAgentInsertion(bytes, readerScripts, true);
      // Moving the existing scripts past an author CSP could disable them.
      // When only the extra bytes would displace a charset, keep their position.
      bytes = existing.offset < offset
        ? Buffer.concat([bytes.subarray(0, existing.offset), existing.bytes, bytes.subarray(existing.offset, offset),
          Buffer.from(headerScript, 'ascii'), bytes.subarray(offset)])
        : Buffer.concat([bytes.subarray(0, offset), tag, bytes.subarray(offset)]);
    }
    return new Response(method === 'HEAD' ? null : bytes, { headers });
  }

  return async (route: Route, id: string) => {
    if (serviceWorker(route)) {
      // Artifact id only: no path, cookie or user identifier. Lists origins that try to register one.
      options.log?.(JSON.stringify({ at: new Date().toISOString(), route: 'raw service worker', status: 404, mode: rawMode, pageId: id }));
      // An installed worker survives a failed update; its update fetch bypasses the worker and lands
      // here. Clearing this artifact origin's storage unregisters it (Chromium, checked empirically).
      const refused = notFound();
      refused.headers.set('Clear-Site-Data', '"storage"');
      return refused;
    }
    const segments = rawSegments(route.path);
    if (options.separateBase && route.origin === `https://${id}.${options.separateBase}`) {
      const { method } = route.req;
      const visitors = artifactReader?.visitors;
      if (!visitors || (method !== 'GET' && method !== 'HEAD') || rawControls.has(segments[0]) || segments[0] === '_reader') {
        return publicNotFound(route.req);
      }
      const answer = await neutralFile(route, method, id, visitors, true);
      return answer && answer.status !== 404 ? answer : publicNotFound(route.req);
    }
    if (rawControls.has(segments[0])) return notFound();
    if (segments[0] === '_reader' && document(route)) return forbidden();
    switch (`${route.req.method} ${route.path}`) {
      case 'GET /_reader/bridge': return new Response(
        `<!doctype html><meta charset="utf-8"><meta name="pages-parent-origin" content="${site}"><script type="module" src="/_reader/bridge.js"></script>`,
        { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
      );
      case 'GET /_reader/bridge.js': return new Response(bridge, { headers: { 'Content-Type': 'text/javascript; charset=utf-8' } });
      case `GET ${readerAgentPath}`: return agentResponse?.(route.req.headers['accept-encoding']) ?? notFound();
      case `GET ${readerSelectionPath}`: return selectionResponse?.(route.req.headers['accept-encoding']) ?? notFound();
      case 'GET /_reader/nonce': return newNonce();
      case 'POST /_reader/activate': {
        const note: ReaderNote = { pageId: id };
        try {
          const response = await activate(route, id, note);
          if (response.status >= 400) {
            const body = await response.clone().json().catch(() => null);
            rawRefusal(response.status, body && typeof body.code === 'string' ? body.code : 'unknown', note);
          }
          return response;
        } catch (error) {
          if (error instanceof RequestError) rawRefusal(error.status, error.code, note);
          throw error;
        }
      }
      default: return segments[0] === '_reader' ? notFound() : releaseFile(route, id, segments);
    }
  };
}

type LegacySite = {
  readOnly: boolean;
  grantConsent(page: PageMetadata, actor: SiteActor): Promise<void>;
  /** True when release objects exist under the page prefix (committed, maybe not yet visible as current). */
  hasRelease(pageId: string, releaseId: string): Promise<boolean>;
  pageWrites: KeyMutex;
  uploadAttemptsPerHour: number;
  lookupAttemptsPerHour: number;
  pages: PageStorePort;
  reader: ReleaseReaderPort;
  tickets: ReaderTicketIssuerPort;
  hasConsent(page: PageMetadata, actor: SiteActor): Promise<boolean>;
  access: PageAccessPort;
};

type ArtifactSite = {
  artifacts: PagesArtifactHost;
  reader: ReturnType<typeof createPagesReader>;
  sharing: ReturnType<typeof createPagesSharing>;
  moderation: ReturnType<typeof createPagesModeration>;
  /** Absent: every page is private. */
  publicPages?: PublicPages;
  browserUpload: boolean;
  countUpload: NonNullable<ReturnType<typeof openPagesArtifacts>>['countUpload'];
  publishUploadedFiles: NonNullable<ReturnType<typeof openPagesArtifacts>>['publishUploadedFiles'];
  readOnly: boolean;
  mcpAuth?: McpAuth | null;
  /** The follow address handler and service; absent on the legacy mount. */
  follow?: (input: FollowAddressInput) => Promise<Response>;
  followService?: FollowService;
};

type SiteOptions = {
  shell: ReturnType<typeof createShell>;
  auth: OidcSessionPort;
  zip: ZipReaderPort;
  ready: () => Promise<unknown>;
  /** The place for large bodies, given by the program that ends its line when the server closes. */
  admission?: BodyAdmission;
  comments: PagesComments<SiteActor>;
  /** Structured log sink; reader-route refusals are logged here as one JSON line each. */
  log?: (message: string) => void;
} & ({ legacy: LegacySite } | { v1: ArtifactSite });

export const consentKey = (prefix: string, page: PageMetadata, actor: SiteActor) =>
  `${pagePrefix(prefix, page.id)}/consents/${page.releaseId}/${userKeyFor(actor.iss, actor.sub)}.json`;

const ownsPage = (page: PageMetadata, actor: SiteActor) => page.ownerIss === actor.iss && page.ownerSub === actor.sub;
const ownerPrincipal = (page: PageMetadata) => userKeyFor(page.ownerIss, page.ownerSub);

function accessChange(input: Record<string, unknown>): PageAccessChange {
  const { role } = input;
  const validRole = role === 'viewer' || role === 'commenter';
  const changes = Object.keys(input).filter((key) => key !== 'pageId' && key !== 'role');
  if (changes.length === 1) {
    if (role === undefined || validRole) {
      if (typeof input.userRef === 'string' && pageIdPattern.test(input.userRef)) return { userRef: input.userRef, role };
      if (typeof input.email === 'string') return { email: input.email, role };
    }
    if (validRole && typeof input.grantId === 'string' && pageIdPattern.test(input.grantId)) return { grantId: input.grantId, role };
    if (role === undefined && typeof input.revoke === 'string' && pageIdPattern.test(input.revoke)) return { revoke: input.revoke };
  }
  throw new RequestError(400, 'invalid_access_change');
}

function hourlyBudget(attemptsPerHour: number) {
  const attempts = new Map<string, number[]>();
  let pruneAt = 0;
  return (actor: SiteActor) => {
    const now = Date.now();
    const hour = 60 * 60 * 1000;
    const cutoff = now - hour;
    if (now >= pruneAt) {
      for (const [user, stamps] of attempts) if (stamps.at(-1)! <= cutoff) attempts.delete(user);
      pruneAt = now + hour;
    }
    const key = userKeyFor(actor.iss, actor.sub);
    const recent = (attempts.get(key) ?? []).filter((stamp) => stamp > cutoff);
    if (recent.length >= attemptsPerHour) throw new RequestError(429, 'rate_limited');
    attempts.set(key, [...recent, now]);
  };
}

export function createSiteRouter(options: SiteOptions) {
  const { shell, auth, zip, ready, comments, log } = options;
  const v1 = 'v1' in options ? options.v1 : undefined;
  const legacy = 'legacy' in options ? options.legacy : undefined;
  const mode = v1 ? 'v1' : 'legacy';
  // One JSON line per refusal on the reader routes: no cookie, no secret, and
  // the actor is reduced to its sha256 user key.
  const logRefusal = (endpoint: string, status: number, code: string, note: ReaderNote, actor: SiteActor | null) => {
    log?.(JSON.stringify({
      at: new Date().toISOString(), route: endpoint, status, code, mode,
      ...(note.pageId !== undefined && { pageId: note.pageId }),
      ...(note.requestedReleaseId !== undefined && { requestedReleaseId: note.requestedReleaseId }),
      ...(note.seenReleaseId !== undefined && { seenReleaseId: note.seenReleaseId }),
      ...(actor && { actor: userKeyFor(actor.iss, actor.sub) }),
    }));
  };
  const readOnly = v1?.readOnly ?? legacy!.readOnly;
  const countLegacyUpload = hourlyBudget(legacy?.uploadAttemptsPerHour ?? 0);
  const countLegacyLookup = hourlyBudget(legacy?.lookupAttemptsPerHour ?? 0);
  const iconCache = createIconCache();
  const artifactsRoute = v1 && createPagesArtifactRoutes(v1.artifacts, readOnly, v1.browserUpload, v1.mcpAuth ?? null, comments, v1.sharing,
    v1.publicPages, v1.followService ?? null);
  const readOnlyResponse = () => errorResponse(503, 'pages_read_only');

  // One large body at a time, whatever the route. Every caller is signed in before it claims the place.
  const { admission = createBodyAdmission() } = options;
  const busy = () => new RequestError(503, 'upload_busy', { retryAfter: 5,
    message: 'Another large upload is in progress. Send the same request again after 5 seconds.' });
  const claimFor = (req: IncomingMessage) => () => {
    if (!admission.claim(req)) throw busy();
  };
  /** For a request that reads stored files: it waits for its turn instead of being refused. */
  const turnFor = (req: IncomingMessage, size: () => number) => async (owner: string) => {
    if (!await admission.wait(req, owner, size())) throw busy();
  };
  /** Ask before the hourly count: a busy server costs no attempt. A small ZIP may unpack to 64 MiB. */
  const claimUpload = (req: IncomingMessage, format: string) => {
    if (format === 'application/zip' || declaresLargeBody(req)) claimFor(req)();
  };

  async function loadPage(id: string) {
    const page = await legacy?.pages.getPage(id);
    if (!page) return null;
    if (page.id !== id || typeof page.releaseId !== 'string') throw new RequestError(500, 'internal_error');
    assertSafeId('release id', page.releaseId);
    return page;
  }

  async function requireReadablePage(input: unknown, actor: SiteActor) {
    const id = pageId(input);
    const page = await loadPage(id);
    if (page && (ownsPage(page, actor) || actor.admin)) return { page, accessGrantId: null };
    const accessGrantId = actor.admin ? undefined : await legacy?.access.readerGrant(id, actor);
    if (!page || !accessGrantId) throw new RequestError(404, 'page_not_found');
    return { page, accessGrantId };
  }

  // Refuse a signed-in account with no read access from the first visible
  // metadata snapshot, before the bounded lag backoff below. Without this, a
  // revoked reader replaying a superseded release would force a LIST, up to 8
  // re-reads and about 2.4 s of delay (inside the per-page write lock for the
  // grant) before the same 404. When the page is not visible yet, ownership
  // cannot be established and the order stays as-is. Returns the snapshot so
  // the backoff below reuses it instead of spending a second initial read.
  async function requireEarlyAccess(id: string, actor: SiteActor, note: ReaderNote) {
    const first = await loadPage(id);
    note.seenReleaseId = first?.releaseId;
    if (first && await accessFor(first, actor, id) === undefined) {
      throw new RequestError(404, 'page_not_found');
    }
    return first;
  }

  // Re-read the page metadata with a short bounded backoff when the requested
  // release is committed but not yet visible as current: the object store can
  // lag the publish 201 that the gate answered from. When a different current
  // release stayed visible for the whole window, the gate snapshot is stale
  // (the page was republished while the consent screen was open), not
  // lagging: answer a mismatch so the reader reloads instead of retrying a
  // release that will never become current again.
  async function readRelease(id: string, requested: string | null, note: ReaderNote, first: PageMetadata | null) {
    const firstReleaseId = first?.releaseId;
    let page = first;
    note.seenReleaseId = page?.releaseId;
    if (page && (requested === null || page.releaseId === requested)) return { page, lagging: false };
    if (requested !== null && await legacy!.hasRelease(id, requested)) {
      const deadline = Date.now() + RELEASE_WAIT_MS;
      for (let attempt = 0; Date.now() < deadline; attempt += 1) {
        await sleep(Math.min(RELEASE_RETRY_BASE_MS * 2 ** attempt, RELEASE_RETRY_CAP_MS));
        page = await loadPage(id);
        note.seenReleaseId = page?.releaseId;
        if (page && page.releaseId === requested) return { page, lagging: false };
      }
      if (firstReleaseId !== undefined && page?.releaseId === firstReleaseId) {
        return { page, lagging: false };
      }
      return { page, lagging: true };
    }
    return { page, lagging: false };
  }

  // null for the owner/admin, a grant id for a nominated reader, undefined when there is no access.
  async function accessFor(page: PageMetadata, actor: SiteActor, id: string) {
    if (ownsPage(page, actor) || actor.admin) return null;
    return await legacy!.access.readerGrant(id, actor);
  }

  // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
  // Only the owner replaces content at the same link; admins can take a page down, not rewrite it.
  async function requirePageOwner(input: unknown, actor: SiteActor) {
    const page = await loadPage(pageId(input));
    if (!page || !ownsPage(page, actor)) throw new RequestError(404, 'page_not_found');
    return page;
  }

  async function requirePageManager(input: unknown, actor: SiteActor) {
    const page = await loadPage(pageId(input));
    if (!page || (!ownsPage(page, actor) && !actor.admin)) throw new RequestError(404, 'page_not_found');
    return page;
  }

  function writePage({ pageWrites }: LegacySite, input: unknown, write: (id: string) => Promise<Response>) {
    const id = pageId(input);
    // Consent and grants share the page prefix that takedown removes.
    return pageWrites.runSerialized(id, () => write(id));
  }

  async function readUploadBundle(bytes: Uint8Array, format: string, checkContents: boolean) {
    const files: ReleaseFile[] = format === 'application/zip'
      ? await zip.read(bytes)
      : [{ path: 'index.html', mime: 'text/html', size: bytes.length, bytes }];
    const issue = bundleIssue(files, true);
    if (issue) throw new InvalidBundle(issue);
    const outside = files.find(({ path }) => !releaseMime(path.split('/')));
    if (outside) throw new InvalidBundle({ reason: 'file-path', path: outside.path, message: 'File path is outside pages-site.v2.' });
    if (checkContents) for (const { path, mime, bytes } of files) {
      try { validateFileBytes(mime, bytes); } catch {
        throw new InvalidBundle({ reason: 'file-content', path, message: 'File content does not match its type.' });
      }
    }
    return files;
  }

  function refusedBundle(error: unknown) {
    const issue = error instanceof InvalidBundle ? error.issue : { reason: 'zip', path: null, message: 'ZIP archive is unreadable.' };
    return Response.json({ code: 'invalid_bundle', ...issue }, { status: 400 });
  }

  async function uploadLegacy(route: Route, actor: SiteActor, store: LegacySite) {
    const { pages } = store;
    if (!actor.emailVerified) return forbidden();
    const params = query(route);
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    const existingId = params.get('pageId');
    if (existingId !== null) await requirePageOwner(existingId, actor);
    checkLength(route.req, ZIP_LIMITS.maxRequestBytes);
    const title = params.get('title')?.trim() ?? '';
    if ((!title && existingId === null) || title.length > 200) return errorResponse(400, 'invalid_title');
    const format = route.req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (format !== 'text/html' && format !== 'application/zip') return errorResponse(415, 'unsupported_media_type');
    claimUpload(route.req, format);
    countLegacyUpload(actor);
    const bytes = await body(route.req, ZIP_LIMITS.maxRequestBytes, claimFor(route.req));
    let files: ReleaseFile[];
    try {
      files = await readUploadBundle(bytes, format, false);
    } catch (error) {
      return refusedBundle(error);
    }
    const release = {
      releaseId: randomUUID(), lastPublishedAt: new Date().toISOString(),
      files: files.map(({ path, size, mime }) => ({ path, size, mime })),
    };
    const published = (id: string) => Response.json({ artifactId: id, url: `${route.origin}/p/${id}` }, { status: 201 });
    // TEMPORARY (owner 30/11): interim page versioning, to be removed when Pages migrates to the cluster-mesh artifacts brick — see sentropic .tmp/cm-capitalize/OWNER-VERBATIM.md
    if (existingId !== null) {
      return writePage(store, existingId, async (id) => {
        const page = await requirePageOwner(id, actor);
        await pages.publishPage({ ...page, ...release, title: title || page.title }, files);
        return published(id);
      });
    }
    const id = randomUUID();
    await pages.publishPage({
      ...release, id, title, createdAt: new Date().toISOString(),
      ownerIss: actor.iss, ownerSub: actor.sub, ownerEmail: actor.email, ownerName: actor.name,
    }, files);
    return published(id);
  }

  async function upload(route: Route, host: ArtifactSite) {
    const actor = await host.artifacts.actor(webRequest(route));
    if (!actor) return unauthorized();
    if (!actor.emailVerified) return forbidden();
    const params = query(route);
    const existingId = params.get('pageId');
    const head = params.get('expectedCurrentReleaseId');
    if (existingId !== null && (!pageIdPattern.test(existingId) || !head || !pageIdPattern.test(head))) {
      return errorResponse(400, 'invalid_request');
    }
    const title = params.get('title')?.trim() ?? '';
    if ((!title && existingId === null) || title.length > 160) return errorResponse(400, 'invalid_title');
    const format = route.req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    if (format !== 'text/html' && format !== 'application/zip') return errorResponse(415, 'unsupported_media_type');
    const key = route.req.headers['idempotency-key'] ?? randomUUID();
    if (typeof key !== 'string' || !pageIdPattern.test(key)) return errorResponse(400, 'invalid_request');
    claimUpload(route.req, format);
    await host.countUpload(actor);
    const bytes = await body(route.req, ZIP_LIMITS.maxRequestBytes, claimFor(route.req));
    let files: ReleaseFile[];
    try {
      files = await readUploadBundle(bytes, format, true);
    } catch (error) {
      return refusedBundle(error);
    }
    let artifactId = existingId;
    if (artifactId === null) {
      const ensured = await host.artifacts.invoke('artifacts_ensure', { bindingName: key, idempotencyKey: key, title }, actor);
      if (!ensured.ok) {
        const result = projectArtifactHttpOutcome(ensured, true);
        return Response.json(result.body, { status: result.status });
      }
      artifactId = (ensured.result.body as { artifactId: string }).artifactId;
    }
    const published = await host.publishUploadedFiles(artifactId, key, files, actor, existingId ? head : null,
      existingId && title ? title : undefined);
    if (!published.ok) {
      const result = projectArtifactHttpOutcome(published, true);
      return Response.json(result.body, { status: result.status });
    }
    return Response.json({ artifactId, url: route.origin + '/p/' + artifactId }, { status: 201 });
  }

  async function readerGate(route: Route, actor: SiteActor, { hasConsent }: LegacySite, note: ReaderNote) {
    const requestedId = query(route).get('pageId');
    if (typeof requestedId === 'string') note.pageId = requestedId;
    const { page } = await requireReadablePage(requestedId, actor);
    note.seenReleaseId = page.releaseId;
    const owner = ownsPage(page, actor);
    const canManage = owner || actor.admin;
    return Response.json({
      principal: userKeyFor(actor.iss, actor.sub),
      consentRequired: !await hasConsent(page, actor), releaseId: page.releaseId, targetOrigin: shell.rawOrigin(page.id),
      ...(comments.enabled && { commentsEnabled: true }),
      canShare: canManage,
      ...(canManage && { owner: { emailHint: maskEmailHint(page.ownerEmail ?? ''), isYou: owner } }),
      page: { title: page.title, author: page.ownerName, createdAt: page.createdAt, canDelete: canManage },
    });
  }

  async function favicon(route: Route, actor: SiteActor, { hasConsent, reader }: LegacySite) {
    const requestedId = query(route).get('pageId');
    const { page } = await requireReadablePage(requestedId, actor);
    // Readable-page and consent checks run before the cache on every request, and again after it:
    // the icon may have come from a load that lasted.
    const icon = await hasConsent(page, actor) &&
      await iconCache.resolve(`${page.id}\0${page.releaseId}`,
        () => publishedIcon(reader, page, shell.rawOrigin(page.id)));
    const still = icon ? (await requireReadablePage(requestedId, actor)).page : undefined;
    if (!icon || still?.releaseId !== page.releaseId || !await hasConsent(still, actor)) {
      return await shell.render('/favicon.ico') ?? notFound();
    }
    return new Response(icon.bytes, { headers: {
      'Content-Type': icon.type,
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cross-Origin-Resource-Policy': 'same-origin',
    } });
  }

  async function grantConsent(route: Route, actor: SiteActor, store: LegacySite, note: ReaderNote) {
    const input = await json(route.req);
    const id = pageId(input.pageId);
    const requested = typeof input.releaseId === 'string' && pageIdPattern.test(input.releaseId) ? input.releaseId : null;
    note.pageId = id;
    if (requested !== null) note.requestedReleaseId = requested;
    return writePage(store, input.pageId, async () => {
      const first = await requireEarlyAccess(id, actor, note);
      const { page, lagging } = await readRelease(id, requested, note, first);
      const accessGrantId = page ? await accessFor(page, actor, id) : undefined;
      if (!page || accessGrantId === undefined) throw new RequestError(404, 'page_not_found');
      if (requested === null || page.releaseId !== requested) {
        return lagging ? errorResponse(409, 'release_not_visible') : errorResponse(403, 'release_mismatch');
      }
      await store.grantConsent(page, actor);
      return noContent();
    });
  }

  async function activate(route: Route, actor: SiteActor, store: LegacySite, note: ReaderNote) {
    const input = await json(route.req);
    const id = pageId(input.artifactId);
    const requested = typeof input.releaseId === 'string' && pageIdPattern.test(input.releaseId) ? input.releaseId : null;
    note.pageId = id;
    if (requested !== null) note.requestedReleaseId = requested;
    const first = await requireEarlyAccess(id, actor, note);
    const { page, lagging } = await readRelease(id, requested, note, first);
    const accessGrantId = page ? await accessFor(page, actor, id) : undefined;
    if (!page || accessGrantId === undefined) throw new RequestError(404, 'page_not_found');
    const targetOrigin = shell.rawOrigin(page.id);
    const { nonce } = input;
    if (requested === null || page.releaseId !== requested) {
      return lagging ? errorResponse(409, 'release_not_visible') : errorResponse(403, 'release_mismatch');
    }
    if (input.targetOrigin !== targetOrigin || input.channel !== 'stable' ||
        typeof nonce !== 'string' || !noncePattern.test(nonce) || !await store.hasConsent(page, actor)) return forbidden();
    const ticketId = await store.tickets.mint({ pageId: page.id, releaseId: page.releaseId, nonce, accessGrantId });
    return Response.json({ flowId: nonce, ticketId, targetOrigin });
  }

  async function sharing(route: Route, actor: SiteActor, { access }: LegacySite, lookup = false) {
    const params = query(route);
    const page = await requirePageManager(params.get('pageId'), actor);
    if (!lookup) return Response.json(await access.listAccess(page.id, ownerPrincipal(page)));
    countLegacyLookup(actor);
    return Response.json({ people: await access.lookupPeople(params.get('q') ?? '') });
  }

  async function setAccess(route: Route, actor: SiteActor, store: LegacySite) {
    const input = await json(route.req);
    return writePage(store, input.pageId, async (id) => {
      const page = await requirePageManager(id, actor);
      await store.access.setAccess(id, accessChange(input), actor, ownerPrincipal(page));
      return noContent();
    });
  }

  async function listPages(route: Route, actor: SiteActor, { pages }: LegacySite) {
    const { workspaceRef } = await json(route.req);
    if (workspaceRef !== undefined && workspaceRef !== personal) return forbidden();
    return Response.json(await pages.listPages(actor));
  }

  async function deletePage(route: Route, actor: SiteActor, store: LegacySite) {
    const { artifactId, workspaceRef } = await json(route.req);
    if (workspaceRef !== undefined && workspaceRef !== personal) return forbidden();
    return writePage(store, artifactId, async (id) => {
      await requireReadablePage(id, actor);
      await store.pages.deletePage(id, actor);
      return noContent();
    });
  }

  async function readiness() {
    try {
      await ready();
      return Response.json({ status: 'ready' });
    } catch {
      return errorResponse(503, 'storage_unavailable');
    }
  }

  /** The way to a neutral page for everyone who may not open its working view, or nothing. */
  async function neutralAddress(id: string) {
    const page = await v1?.publicPages?.publicPage(id);
    if (page?.visibility !== 'neutral') return;
    return new Response(null, { status: 302, headers: { Location: v1!.publicPages!.publicUrl(id, page.visibility) } });
  }

  async function pageShell(route: Route, id: string, actor: SiteActor | null) {
    if (!actor) {
      const params = new URLSearchParams();
      const requested = query(route);
      const open = requested.has('releaseId') ? undefined : await neutralAddress(id);
      if (open) return open;
      if (requested.get('view') === 'page') params.set('view', 'page');
      const release = requested.get('releaseId');
      if (release && pageIdPattern.test(release)) params.set('releaseId', release);
      const returnTo = route.path + (params.size ? `?${params}` : '');
      return new Response(null, {
        status: 302, headers: { Location: `/auth/login?${new URLSearchParams({ return_to: returnTo })}` },
      });
    }
    const person = createHash('sha256').update('pages-header/v1:' + principalOf(actor)).digest('hex').slice(0, 16);
    if (v1) {
      const requested = query(route);
      const release = requested.get('releaseId');
      const selector = release === null ? id : pageId(release);
      const gate = await v1.reader.gate(selector, actor);
      if (!gate && release === null) return await neutralAddress(id) ?? notFound();
      if (!gate || (release !== null && (gate.channel !== 'pinned' || gate.artifactId !== id))) return notFound();
      if (release !== null) {
        const suffix = requested.get('view') === 'page' ? '?view=page' : '';
        return new Response(null, { status: 302, headers: { Location: `/p/${selector}${suffix}` } });
      }
      return renderPage(gate.artifactId ?? id);
    }
    if (readOnly && query(route).has('releaseId')) return notFound();
    await requireReadablePage(id, actor);
    return renderPage(id);

    async function renderPage(artifact: string) {
      return await shell.render(route.path, id, `${person}.${artifact}`) ?? notFound();
    }
  }

  async function artifactReaderRoute(endpoint: string, route: Route, actor: SiteActor | null, note: ReaderNote) {
    if (!v1) return;
    const { reader, sharing, moderation } = v1;
    const selector = () => pageId(query(route).get('pageId'));
    const currentArtifactId = async (id: string) => (await reader.resolve(id))?.artifactId ?? id;
    switch (endpoint) {
      case 'GET /reader-gate': {
        if (!actor) return unauthorized();
        const requested = query(route).get('pageId');
        if (typeof requested === 'string') note.pageId = requested;
        const gate = await reader.gate(selector(), actor);
        return gate ? Response.json({ ...gate, ...(comments.enabled && { commentsEnabled: true }) }) : notFound();
      }
      case 'POST /reader-consents/grant': {
        if (readOnly) return readOnlyResponse();
        if (!actor) return unauthorized();
        const input = await json(route.req);
        const id = pageId(input.pageId);
        const releaseId = pageId(input.releaseId);
        note.pageId = id;
        note.requestedReleaseId = releaseId;
        const result = await reader.grant(id, releaseId, actor, note);
        return readerGrantResponse(result);
      }
      case 'POST /reader-consents/revoke': {
        if (readOnly) return readOnlyResponse();
        if (!actor) return unauthorized();
        const input = await json(route.req);
        return await reader.revoke(pageId(input.pageId), actor) ? noContent() : notFound();
      }
      case 'POST /reader-activation': {
        if (!actor) return unauthorized();
        const input = await json(route.req);
        if (typeof input.artifactId === 'string' && pageIdPattern.test(input.artifactId)) note.pageId = input.artifactId;
        if (typeof input.releaseId === 'string' && pageIdPattern.test(input.releaseId)) note.requestedReleaseId = input.releaseId;
        if (typeof input.targetOrigin !== 'string' || typeof input.nonce !== 'string' ||
          (input.channel !== 'stable' && input.channel !== 'pinned')) return forbidden();
        const ticket = await reader.issue({ artifactId: pageId(input.artifactId), releaseId: pageId(input.releaseId),
          nonce: input.nonce, channel: input.channel, targetOrigin: input.targetOrigin }, actor);
        return ticket ? Response.json(ticket) : forbidden();
      }
      case 'GET /api/artifacts_favicon': {
        if (!actor) return unauthorized();
        const icon = await reader.favicon(selector(), actor);
        if (!icon) return await shell.render('/favicon.ico') ?? notFound();
        return new Response(icon.bytes, { headers: { 'Content-Type': icon.type,
          'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin' } });
      }
      case 'GET /api/artifacts_lookup_people':
        if (readOnly) return readOnlyResponse();
        return actor ? Response.json(await sharing.lookup(await currentArtifactId(selector()), actor, query(route).get('q') ?? '')) : unauthorized();
      case 'GET /api/artifacts_list_access':
        return actor ? Response.json(await sharing.list(await currentArtifactId(selector()), actor)) : unauthorized();
      case 'POST /api/artifacts_set_access': {
        if (readOnly) return readOnlyResponse();
        if (!actor) return unauthorized();
        const input = await json(route.req);
        await sharing.change(await currentArtifactId(pageId(input.pageId)), actor, accessChange(input));
        return noContent();
      }
      case 'GET /admin/pages':
        return actor?.admin ? Response.json(await moderation.list(actor)) : forbidden();
      case 'GET /api/pages':
        return actor ? Response.json(await moderation.listOwned(actor)) : unauthorized();
      case 'POST /admin/pages/delete': {
        if (readOnly) return readOnlyResponse();
        if (!actor?.admin) return forbidden();
        const input = await json(route.req);
        await moderation.withdraw(pageId(input.artifactId), actor);
        return noContent();
      }
    }
  }

  const respond = async (route: Route) => {
    const method = route.req.method;
    const path = route.path;
    const choice = visibilityPath.exec(path);
    const acceptsJson = wantsVisibilityJson(route.req.headers.accept) || (method === 'POST' &&
      wantsVisibilityJson(route.req.headers['content-type']));
    const visibilityJson = choice !== null && acceptsJson;
    if (visibilityJson) {
      if (!v1?.publicPages) return visibilityError(404, 'not_found');
      if (method !== 'GET' && method !== 'POST') return visibilityError(405, 'method_not_allowed');
      if (method === 'POST' && !sameOrigin(route)) return visibilityError(403, 'origin_forbidden');
      try {
        const actor = await auth.session(webRequest(route));
        return await visibilityPage(v1.publicPages, choice[1], { method, search: query(route), actor, readOnly, json: true });
      } catch (cause) {
        return cause instanceof Error && 'code' in cause && cause.code === 'duplicate_cookie'
          ? visibilityError(400, 'invalid_request') : visibilityError(503, 'provider_unavailable');
      }
    }
    if (!method || unsupportedRequestMethods.has(method) || (!v1 && path === pagesMcpPath)) return notFound();
    const endpoint = `${method} ${path}`;
    const readerEndpoint = endpoint === 'GET /reader-gate' || endpoint === 'POST /reader-consents/grant' ||
      endpoint === 'POST /reader-activation';
    const isComments = path === '/api/comments' || path.startsWith('/api/comments/');
    if (v1?.mcpAuth) {
      const wellKnown = await v1.mcpAuth.handle(webRequest(route));
      if (wellKnown) return wellKnown;
      if (method === 'GET' && path === '/.well-known/oauth-protected-resource') {
        return Response.json(v1.mcpAuth.metadata(), {
          headers: { 'Cache-Control': 'public, max-age=300' },
        });
      }
    }
    if (artifactsRoute) {
      const { read, size } = jsonReader(route.req, publishBodyLimit(path) ?? jsonLimit, claimFor(route.req));
      const result = await whileConnected(route, (signal) =>
        artifactsRoute(webRequest(route, method, signal), read, turnFor(route.req, size)));
      if (result) return result;
    }
    // The follow address: signed by the session key, before any sign-in or
    // same-origin check. Comments off or read-only host: the address refuses.
    const followMatch = /^\/api\/follow\/([^/]+)$/.exec(path);
    if (followMatch) {
      if (!v1?.follow || !comments.enabled || method !== 'GET') return notFound();
      if (readOnly) return readOnlyResponse();
      const distinct = (route.req as IncomingMessage & { headersDistinct?: Record<string, string[]> }).headersDistinct;
      return v1.follow({ headersDistinct: (name) => distinct?.[name], origin: route.origin,
        artifactId: followMatch[1], hasQuery: route.target.length > path.length, now: Date.now() });
    }
    if (isComments && !comments.enabled) return notFound();
    if (mutation(method) && !sameOrigin(route)) {
      if (readerEndpoint) logRefusal(endpoint, 403, 'origin_forbidden', {}, null);
      return errorResponse(403, 'origin_forbidden');
    }
    if (isComments) {
      if (readOnly && mutation(method)) return readOnlyResponse();
      const actor = await auth.session(webRequest(route, 'GET'));
      return whileConnected(route, (client) =>
        comments.route({ ...route, signal: route.signal ? AbortSignal.any([client, route.signal]) : client }, actor));
    }
    switch (path) {
      case '/auth/login': return auth.login(webRequest(route));
      case OAUTH_CALLBACK_PATH: return auth.callback(webRequest(route));
      case '/auth/logout': return auth.logout(webRequest(route));
      case LOGOUT_DONE_PATH: return auth.logoutDone(webRequest(route));
    }
    if (method === 'GET') {
      if (path === '/healthz') return Response.json({ status: 'ok' });
      if (path === '/readyz') return readiness();
      const rendered = await shell.render(path);
      if (rendered) return rendered;
    }

    const id = path.startsWith('/p/') ? path.slice(3) : '';
    const actor = await auth.session(webRequest(route));
    if (method === 'GET' && pageIdPattern.test(id)) return pageShell(route, id, actor);
    if (choice && v1?.publicPages) return visibilityPage(v1.publicPages, choice[1], { method, search: query(route), actor, readOnly,
      language: route.req.headers['accept-language'] });
    const readerNote: ReaderNote = {};
    const dispatch = async (): Promise<Response> => {
      const artifactResponse = await artifactReaderRoute(endpoint, route, actor, readerNote);
      if (artifactResponse) return artifactResponse;
      switch (endpoint) {
        case 'GET /auth/me': return actor ? Response.json({
          displayName: actor.name, email: actor.email, approved: actor.emailVerified, admin: actor.admin,
          ...(v1 ? { artifacts: true, browserUpload: v1.browserUpload, readOnly } : readOnly && { readOnly }),
        }) : unauthorized();
        case 'GET /api/workspaces_list':
          return actor ? Response.json([{ ref: personal, name: 'Personal workspace', canPublish: actor.emailVerified && !readOnly }]) : unauthorized();
        case 'POST /upload/publish':
          if (readOnly) return readOnlyResponse();
          if (v1) return upload(route, v1);
          return actor ? uploadLegacy(route, actor, legacy!) : unauthorized();
      }
      if (!legacy) return notFound();
      switch (endpoint) {
        case 'POST /api/artifacts_list': return actor ? listPages(route, actor, legacy) : unauthorized();
        case 'GET /api/artifacts_list_access': return actor ? sharing(route, actor, legacy) : unauthorized();
        case 'GET /api/artifacts_favicon': return actor ? favicon(route, actor, legacy) : unauthorized();
        case 'GET /reader-gate': return actor ? readerGate(route, actor, legacy, readerNote) : unauthorized();
        case 'POST /reader-activation': return actor ? activate(route, actor, legacy, readerNote) : unauthorized();
        case 'GET /admin/pages': return actor?.admin ? Response.json(await legacy.pages.listAllPages(actor)) : forbidden();
      }
      if (readOnly && (mutation(method) || endpoint === 'GET /api/artifacts_lookup_people')) return readOnlyResponse();
      switch (endpoint) {
        case 'GET /api/artifacts_lookup_people': return actor ? sharing(route, actor, legacy, true) : unauthorized();
        case 'POST /api/artifacts_delete': return actor ? deletePage(route, actor, legacy) : unauthorized();
        case 'POST /api/artifacts_set_access': return actor ? setAccess(route, actor, legacy) : unauthorized();
        case 'POST /reader-consents/grant': return actor ? grantConsent(route, actor, legacy, readerNote) : unauthorized();
        case 'POST /reader-consents/revoke': return readOnlyResponse();
        case 'POST /admin/pages/delete': return actor?.admin ? deletePage(route, actor, legacy) : forbidden();
        default: return notFound();
      }
    };
    if (!readerEndpoint) return dispatch();
    try {
      const response = await dispatch();
      if (response.status >= 400) {
        const body = await response.clone().json().catch(() => null);
        logRefusal(endpoint, response.status, body && typeof body.code === 'string' ? body.code : 'unknown', readerNote, actor);
      }
      return response;
    } catch (error) {
      if (error instanceof RequestError) logRefusal(endpoint, error.status, error.code, readerNote, actor);
      throw error;
    }
  };

  return async (route: Route) => {
    try {
      return await respond(route);
    } finally {
      // Success, refusal, disconnect or timeout: once nothing uses the body, the place is free.
      admission.release(route.req);
    }
  };
}
