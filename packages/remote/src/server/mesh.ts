import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import type { Handler } from 'hono';
import type { HttpBindings } from '@hono/node-server';
import { idempotencyKey, type IdempotencyKey, type VerifiedInvocationContext, type VerifiedInvocationContextPort, type VerifiedInvocationContextRequest } from '@sentropic/contracts';
import type { InvocationReceiptPort, VerifiedInvocationReceipt } from '@sentropic/events';
import { linkRequestCancellation, nodeToWebStream, sendResponse } from './stream-bridge.ts';

// Node/Fetch bridge for the remote namespace behind the mesh plugin (ported
// from the Pages M2 bridge). The relocated Remote root is a Hono app reached
// through `fetch`; this module is the native seam a host uses when the mesh
// mount is served by a Node request listener instead of `getRequestListener`.

export type RemoteRequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export interface RemoteRoot {
  fetch(request: Request): Response | Promise<Response>;
}

function requestFrom(req: IncomingMessage, origin: string, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  const method = req.method ?? 'GET';
  const target = new URL(req.url ?? '/', origin);
  const body = method === 'GET' || method === 'HEAD'
    ? undefined
    : nodeToWebStream(req as unknown as Readable);
  return new Request(target, {
    method,
    headers,
    signal,
    ...(body ? { body, duplex: 'half' } as RequestInit : {}),
  });
}

// Builds the native handler for the remote root. The cancellation signal is
// the request's own, so a handler that reads `c.req.raw.signal` observes the
// client going away, and a request body is streamed, never buffered.
export function createRemoteNodeHandler(root: RemoteRoot, options: { readonly origin?: string; readonly drain?: AbortSignal } = {}): RemoteRequestHandler {
  const origin = options.origin ?? 'http://remote.invalid';
  return async (req, res) => {
    const cancellation = linkRequestCancellation(req, res);
    const signal = options.drain ? AbortSignal.any([cancellation.signal, options.drain]) : cancellation.signal;
    const interrupt = () => {
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) res.destroy();
      else res.writeHead(503, { 'cache-control': 'no-store', connection: 'close' }).end();
    };
    options.drain?.addEventListener('abort', interrupt, { once: true });
    try {
      if (options.drain?.aborted) return interrupt();
      const response = await root.fetch(requestFrom(req, origin, signal));
      await sendResponse(req, res, response);
    } catch {
      // A failure before the response is committed is a bare 500; once the
      // response is streaming, sendResponse already destroyed both sides.
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(500, { 'cache-control': 'no-store' });
        res.end();
      }
    } finally {
      options.drain?.removeEventListener('abort', interrupt);
      cancellation.dispose();
    }
  };
}

// Sentinel understood by @hono/node-server: the native handler already owns
// the outgoing response, so the adapter must not write a second one.
// Hono answers HEAD by wrapping the routed response in `new Response(null, sent)`.
// The lightweight Response of the Node listener then loses the marker, writes a
// second head and destroys the connection, unless the wrapped response is
// already materialized: reading `body` does that.
function responseAlreadySent(): Response {
  const sent = new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
  void sent.body;
  return sent;
}

// The mesh ports this namespace binds to, under the actual typed authority
// contract (B5, round 2): the same `VerifiedInvocationContextPort` the mesh
// hands every namespace and the same `InvocationReceiptPort` its runtime
// receipts with. No structural mirror and no cast at the boundary — the
// compiler checks this package against the pinned published contracts.
export type RemoteInvocationRequest = VerifiedInvocationContextRequest;

export type RemoteInvocationReceipt = VerifiedInvocationReceipt;

export interface UnverifiedInvocationRefusal {
  readonly kind: 'unverified_refusal';
  readonly refusalId: string;
  readonly idempotencyKey: IdempotencyKey;
  readonly occurredAt: string;
  readonly method: string;
  readonly path: string;
  readonly reason: string;
}

export interface UnverifiedRefusalPort {
  record(refusal: UnverifiedInvocationRefusal): void | Promise<void>;
}

export interface RemoteSharedAuthority {
  // The immutable generation of the runtime this authority serves. Admission
  // asks for it and refuses a context verified for any other generation.
  readonly generationId: string;
  readonly context: VerifiedInvocationContextPort;
  readonly receipts: InvocationReceiptPort;
  readonly unverifiedRefusals?: UnverifiedRefusalPort;
}

function headerValue(incoming: IncomingMessage, name: string): string | undefined {
  const value = incoming.headers[name];
  return Array.isArray(value) ? value[0] : value;
}

// One invocation identity derivation for HTTP requests and upgrade requests
// alike: caller-supplied ids when present, generated otherwise. The values
// are claims until the authority verifies them (B5, round 2). The generation
// is not a claim: it is the bound runtime's, whatever the caller sends.
export function invocationFrom(
  method: string,
  path: string,
  header: (name: string) => string | undefined,
  generationId: string,
): RemoteInvocationRequest {
  const invocationId = header('x-invocation-id') ?? randomUUID();
  return {
    invocationId,
    correlationId: header('x-correlation-id') ?? invocationId,
    generationId,
    method,
    path,
  };
}

function invocationOf(incoming: IncomingMessage, generationId: string): RemoteInvocationRequest {
  const path = (incoming.url ?? '/').split('?', 1)[0];
  return invocationFrom(incoming.method ?? 'GET', path, (name) => headerValue(incoming, name), generationId);
}

function receiptOf(
  identity: { readonly invocationId: string; readonly correlationId: string; readonly generationId: string },
  decision: 'accepted' | 'refused',
  reason?: string,
): RemoteInvocationReceipt {
  return {
    receiptId: `${identity.invocationId}:verified`,
    invocationId: identity.invocationId,
    correlationId: identity.correlationId,
    generationId: identity.generationId,
    idempotencyKey: idempotencyKey(`${identity.invocationId}:verified`),
    occurredAt: new Date().toISOString(),
    stage: 'verified',
    decision,
    ...(reason === undefined ? {} : { reason }),
  };
}

function unverifiedRefusalOf(invocation: RemoteInvocationRequest, reason: string): UnverifiedInvocationRefusal {
  const refusalId = randomUUID();
  return {
    kind: 'unverified_refusal',
    refusalId,
    idempotencyKey: idempotencyKey(`unverified-refusal:${refusalId}`),
    occurredAt: new Date().toISOString(),
    method: invocation.method,
    path: invocation.path,
    reason,
  };
}

// A refusal the caller must surface without reaching the handler: `403` when
// the authority refuses the invocation, `503` when an acceptance cannot be
// receipted (an unreceipted effect is never served).
export class AuthorityRefusalError extends Error {
  readonly status: 403 | 503;
  readonly code: 'authority_refused' | 'authority_unavailable';

  constructor(status: 403 | 503, code: 'authority_refused' | 'authority_unavailable', message: string) {
    super(message);
    this.name = 'AuthorityRefusalError';
    this.status = status;
    this.code = code;
  }
}

// What an admission re-reads after each wait. An `AbortSignal` is one; an
// upgrade adds the live accepting state of its host.
export interface AdmissionCancellation {
  readonly aborted: boolean;
}

function admissionCancelled(): AuthorityRefusalError {
  return new AuthorityRefusalError(503, 'authority_unavailable', 'authority admission cancelled');
}

function mismatchOf(
  authority: RemoteSharedAuthority,
  invocation: RemoteInvocationRequest,
  verified: VerifiedInvocationContext,
): string | undefined {
  if (verified.invocationId !== invocation.invocationId || verified.correlationId !== invocation.correlationId) {
    return 'verified invocation context does not match the invocation';
  }
  if (verified.generationId !== authority.generationId) {
    return 'verified generation does not match the bound runtime generation';
  }
  return undefined;
}

// Admits one invocation through the shared account authority and binds every
// downstream artefact to the SAME verified context: the receipt is built
// from the verified identity (never from the request's claims), and a
// verified context answering a different invocation or another runtime
// generation is a refusal. A verification failure never produces a
// `stage: 'verified'` receipt from untrusted request identifiers; it records a
// distinct unverified refusal. A cancellation is observed after each wait: none
// is accepted once cancelled, and an append already entered is never recalled.
export async function admitInvocation(
  authority: RemoteSharedAuthority,
  invocation: RemoteInvocationRequest,
  cancellation?: AdmissionCancellation,
): Promise<VerifiedInvocationContext> {
  if (cancellation?.aborted) throw admissionCancelled();
  let verified: VerifiedInvocationContext;
  try {
    verified = await authority.context.verify(invocation);
  } catch {
    if (cancellation?.aborted) throw admissionCancelled();
    const reason = 'account authority refused the invocation';
    await Promise.resolve(authority.unverifiedRefusals?.record(unverifiedRefusalOf(invocation, reason))).catch(() => undefined);
    throw new AuthorityRefusalError(403, 'authority_refused', reason);
  }
  if (cancellation?.aborted) throw admissionCancelled();
  const mismatch = mismatchOf(authority, invocation, verified);
  if (mismatch !== undefined) {
    await authority.receipts.append(receiptOf(verified, 'refused', mismatch)).catch(() => undefined);
    throw new AuthorityRefusalError(403, 'authority_refused', mismatch);
  }
  try {
    await authority.receipts.append(receiptOf(verified, 'accepted'));
  } catch {
    throw new AuthorityRefusalError(503, 'authority_unavailable', 'receipt port unavailable');
  }
  if (cancellation?.aborted) throw admissionCancelled();
  return verified;
}

// Stops waiting for an admission as soon as `signal` aborts. The authority
// ports take no cancellation, so the admission itself keeps running: a caller
// that bounds outstanding work accounts for it until it settles.
export function abandonOnAbort<T>(admission: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { reject(admissionCancelled()); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    admission.then(resolve, reject).finally(() => { signal.removeEventListener('abort', onAbort); });
  });
}

function answer(outgoing: ServerResponse, status: number, body: unknown): void {
  if (outgoing.headersSent || outgoing.destroyed) return;
  const payload = JSON.stringify(body);
  outgoing.writeHead(status, {
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    'content-type': 'application/json',
  });
  outgoing.end(payload);
}

// Admits one HTTP invocation through the shared account authority before the
// handler acts; a refusal is answered here and never reaches the handler.
async function admit(
  authority: RemoteSharedAuthority,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    const invocation = invocationOf(incoming, authority.generationId);
    await abandonOnAbort(admitInvocation(authority, invocation, signal), signal);
    return true;
  } catch (error) {
    if (error instanceof AuthorityRefusalError) {
      answer(outgoing, error.status, { error: error.code });
      return false;
    }
    throw error;
  }
}

const honoPatternSyntax = /[:?{}()+\\]/;
const unsafeEncodedPattern = /%(?:2f|5c|25|00)/i;
// C0 controls and DEL are refused in raw and decoded form (R4-1, round 4): the
// URL constructor that parses the rewritten target strips tabs, CR and LF
// before resolving, so a percent-encoded control character wrapped around a dot
// segment is not equal to the dot segment, passes the dot check, and would then
// resolve as a plain parent-relative segment outside the invoked claim.
const controlCharacter = /[\u0000-\u001f\u007f]/;
// The same parser also strips leading and trailing C0 controls and U+0020
// space from its whole input (R5-1, round 5): a dot segment padded with an
// encoded space is not equal to the dot segment, so a plain dot check lets it
// through and the parser then resolves it as a parent escape outside the claim.
const leadingUrlEdgeCharacter = /^[\u0000-\u0020]+/;
const trailingUrlEdgeCharacter = /[\u0000-\u0020]+$/;

function withoutUrlEdgeCharacters(value: string): string {
  return value.replace(leadingUrlEdgeCharacter, '').replace(trailingUrlEdgeCharacter, '');
}

function isDotSegment(decoded: string): boolean {
  const trimmed = withoutUrlEdgeCharacters(decoded);
  return trimmed === '.' || trimmed === '..';
}

// A leading or trailing U+0020 is stripped before dot resolution, so the path
// the handler routes is not the path admitted and receipted (R5-1).
function hasEdgeSpace(path: string): boolean {
  return path.startsWith(' ') || path.endsWith(' ');
}

function hasDotOrRepeatedSlash(rawPath: string): boolean {
  if (rawPath.includes('//') || rawPath.includes('\\') || rawPath.includes('\0')) return true;
  for (const segment of rawPath.split('/').slice(1)) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (controlCharacter.test(decoded)) return true;
    if (isDotSegment(decoded) || decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) {
      return true;
    }
  }
  return false;
}

function isUnsafeRequestPath(rawPath: string): boolean {
  return !rawPath.startsWith('/') || controlCharacter.test(rawPath) || hasEdgeSpace(rawPath) || unsafeEncodedPattern.test(rawPath) || hasDotOrRepeatedSlash(rawPath);
}

function decodedSegmentsOf(path: string): string[] {
  return path.split('/').map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  });
}

// The admitted path is receipted and handed to the native handler, which
// re-parses it through the URL constructor before Hono routes it; that parse
// strips edge whitespace and resolves dot segments (R5-1, round 5). Whatever
// character produced the drift, verify the re-parse names the same segments as
// the path admitted and receipted and stays inside the claim, instead of
// enumerating the characters the parser drops. The encoded claim prefix is
// computed once per claim by the caller, not once per admitted request, and
// the guard is exported so the isolation suite can exercise it directly: the
// dot, edge-space and control-character layers refuse every wire vector before
// this one runs (R6-1, round 6).
export function hasDotResolutionDrift(rewritten: string, admitted: string, claimPrefix: string): boolean {
  const pathname = new URL(rewritten, 'http://remote.invalid').pathname;
  if (pathname !== claimPrefix && !pathname.startsWith(`${claimPrefix}/`)) return true;
  const admittedSegments = decodedSegmentsOf(admitted);
  const resolvedSegments = decodedSegmentsOf(pathname);
  return admittedSegments.length !== resolvedSegments.length
    || admittedSegments.some((segment, index) => segment !== resolvedSegments[index]);
}

function normalizeClaim(claim: string): string {
  if (!claim.startsWith('/')) {
    throw new Error(`Remote namespace claim ${claim} must be an absolute path`);
  }
  if (claim.includes('\\') || claim.includes('\0') || unsafeEncodedPattern.test(claim)) {
    throw new Error(`Remote namespace claim ${claim} must not contain encoded separators or backslashes`);
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(claim);
  } catch {
    throw new Error(`Remote namespace claim ${claim} contains invalid percent-encoding`);
  }
  if (decoded.includes('\\') || decoded.includes('\0') || decoded.includes('%')) {
    throw new Error(`Remote namespace claim ${claim} must not contain encoded separators or backslashes`);
  }
  const segments: string[] = [];
  for (const segment of decoded.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `/${segments.join('/')}`;
}

// The one claim that is not a prefix: the dedicated Remote origin serves its UI
// at `/`, so the literal `/` owns that exact path and nothing below it.
const exactRootClaim = '/';

// Namespace ownership must be unambiguous (B4, round 2/3): a wildcard or Hono
// parameterized/pattern claim can overlap arbitrary routes on the shared
// instance, and overlapping literal claims (including after canonicalization)
// make ownership depend on registration order. Both are refused before any
// route is registered, in either order. The exact root is accepted under its
// literal spelling only: any other claim that reduces to `/` was written as a
// prefix and is refused as one. Returns the normalized claims in declaration
// order.
export function assertUnambiguousClaims(claims: readonly string[]): readonly string[] {
  const normalized = claims.map((claim) => {
    if (claim === exactRootClaim) return exactRootClaim;
    const prefix = normalizeClaim(claim);
    if (prefix === '/' || prefix.includes('*')) {
      throw new Error(`Remote namespace claim ${claim} is an unrestricted root claim: a namespace owns bounded prefixes and the exact root "/" only`);
    }
    if (honoPatternSyntax.test(prefix)) {
      throw new Error(`Remote namespace claim ${claim} must be a literal prefix without parameters or pattern syntax`);
    }
    return prefix;
  });
  for (let left = 0; left < normalized.length; left += 1) {
    for (let right = left + 1; right < normalized.length; right += 1) {
      const a = normalized[left];
      const b = normalized[right];
      // The exact root overlaps itself only: `//` never starts a claim.
      if (a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)) {
        throw new Error(`Remote namespace overlapping namespace claims: ${a} and ${b}`);
      }
    }
  }
  return normalized;
}

// The plugin contract mounts a default-env Hono; the Bindings typing is an
// internal detail of the bounded dispatchers below.
export function createRemoteMeshRouterFromHandler(
  handler: RemoteRequestHandler,
  claims: readonly string[],
  authority: RemoteSharedAuthority,
  drain?: AbortSignal,
  active?: () => boolean,
  beginRequest?: (request: IncomingMessage) => (() => void) | undefined,
): Hono {
  const app = new Hono<{ Bindings: HttpBindings }>();
  // The plugin mounts this router under the namespace mount (`/apps` by
  // default, `/` or a custom prefix when the host overrides it), but the
  // native handler owns namespace-relative routes. The dispatch therefore
  // validates the matched route pattern and canonical path form before
  // stripping the mount prefix (N1, round 3): unsafe encoded separators,
  // backslashes, dot segments and repeated slashes are refused closed, and
  // the rewritten target is verified at the claim segment boundary with no
  // `indexOf` fallback.
  const dispatchFor = (claim: string, claimPrefix: string): Handler<{ Bindings: HttpBindings }> => async (context) => {
    if (drain?.aborted || active?.() === false) return new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
    const incoming = context.env.incoming;
    const outgoing = context.env.outgoing;
    if (!incoming || !outgoing) {
      return Response.json({ code: 'internal_error' }, { status: 500 });
    }
    const rawUrl = incoming.url ?? '/';
    const queryAt = rawUrl.indexOf('?');
    const rawPath = queryAt >= 0 ? rawUrl.slice(0, queryAt) : rawUrl;
    const fullPath = context.req.path;
    if (isUnsafeRequestPath(rawPath) || isUnsafeRequestPath(fullPath)) {
      return Response.json({ error: 'invalid_path' }, { status: 400 });
    }
    const routePath = context.req.routePath ?? '';
    let relativePath: string;
    if (claim === exactRootClaim) {
      // Registered without a wildcard, so the route pattern is the mount itself
      // and the only path it may answer.
      if (fullPath !== routePath) return Response.json({ error: 'not_found' }, { status: 404 });
      relativePath = exactRootClaim;
    } else {
      const patternBase = routePath.endsWith('/*') ? routePath.slice(0, -2) : routePath;
      const mountLength = patternBase.length - claim.length;
      if (mountLength < 0 || !patternBase.endsWith(claim)) {
        return Response.json({ error: 'not_found' }, { status: 404 });
      }
      const mountPrefix = patternBase.slice(0, mountLength);
      if (mountPrefix !== '' && (!mountPrefix.startsWith('/') || mountPrefix.endsWith('/'))) {
        return Response.json({ error: 'not_found' }, { status: 404 });
      }
      if (fullPath !== patternBase && !fullPath.startsWith(`${patternBase}/`)) {
        return Response.json({ error: 'not_found' }, { status: 404 });
      }
      relativePath = fullPath.slice(mountLength);
      if (relativePath !== claim && !relativePath.startsWith(`${claim}/`)) {
        return Response.json({ error: 'invalid_path' }, { status: 400 });
      }
    }
    // The native handler re-parses this target before routing it: refuse any
    // target whose re-parse drifts from the path admitted and receipted here.
    const rewritten = relativePath + (queryAt >= 0 ? rawUrl.slice(queryAt) : '');
    if (hasDotResolutionDrift(rewritten, relativePath, claimPrefix)) {
      return Response.json({ error: 'invalid_path' }, { status: 400 });
    }
    incoming.url = rewritten;
    // The remote namespace shares the instance's account authority with the
    // other namespaces (Pages): the same context admits the invocation and the
    // same receipts port records the decision before the handler acts (B5).
    // The cancellation is linked first: a client can leave while its admission
    // is pending, and the handler must then never run.
    const cancellation = linkRequestCancellation(incoming, outgoing);
    const endRequest = beginRequest?.(incoming);
    try {
      const signal = drain ? AbortSignal.any([drain, cancellation.signal]) : cancellation.signal;
      if (await admit(authority, incoming, outgoing, signal)) {
        await handler(incoming, outgoing);
      }
    } finally {
      endRequest?.();
      cancellation.dispose();
    }
    return responseAlreadySent();
  };
  // Only the prefixes this namespace declares are registered: the mesh mounts
  // several namespaces on one instance, so a root-mounted wildcard would claim
  // the neighbouring routes and make mutualized routing depend on registration
  // order (B4). Ambiguous ownership is refused before anything is registered.
  for (const prefix of assertUnambiguousClaims(claims)) {
    // The claim is encoded once, when its routes are registered (R6-1).
    const dispatch = dispatchFor(prefix, new URL(prefix, 'http://remote.invalid').pathname);
    app.all(prefix, dispatch);
    if (prefix !== exactRootClaim) app.all(`${prefix}/*`, dispatch);
  }
  return app as unknown as Hono;
}
