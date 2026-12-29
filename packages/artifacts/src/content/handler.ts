/**
 * L-5d — transport-free content handler (owner decision relayed by immo).
 * Serves raw release bytes on the separate content domain (never HTML on
 * the control origin). One wildcard per base: the single UUID label
 * `<id>.<base>` is resolved server-side — an artifact id serves its
 * current release, a release id serves that frozen version; an unknown id
 * gets the same 404 response and timing class whatever kind it would be.
 * Per-version activation: a single-use ticket redeemed by the
 * host-authenticated subject mints a short subject+artifact+release grant
 * as a host-only cookie. Every request re-verifies the grant AND live
 * ACL/lifecycle state, so withdrawal cuts readers at the next request
 * (inside the 60s budget, no cache reliance). Republish demands fresh
 * consent on an artifact id (401); a release id keeps its release.
 * Unknown/unreadable → same 404; bad grants → 401.
 */
import { errorBody } from '../http.js';
import type { AclStore } from '../server/access.js';
import type { ArtifactsMetrics } from '../server/metrics.js';
import type { LifecycleService } from '../server/lifecycle.js';
import { combineSharingPolicy, resolveSharingPolicy, type SharingPolicyPort } from '../server/ports.js';
import type { PublicationBlobStore, PublicationService } from '../server/publication.js';
import { CONTENT_GRANT_TTL_SECONDS, type GrantSigner, type TicketService } from './grants.js';
import { contentHeaders, grantCookie, isPageType, parseGrantCookie, type ContentMode } from './headers.js';
import { isServiceWorkerPath, parseContentHost, resolveContentPath } from './routing.js';
import {
  parseCanonicalInstant, parsePinCutoverMarker, parseVersionedReferenceDocument, pinnedRefFor, referenceFromDocument,
  type BlobRange, type VerifiedBlobRef, type VersionedBlobReader,
} from './versioned-ref.js';

export interface ContentRequest {
  method: string;
  host: string;
  path: string;
  /** Host-resolved authenticated subject (edge session), when present. */
  actorId?: string;
  cookie?: string;
  ticket?: string;
  /** Raw HTTP Range header, mapped by the host; absent ⇒ whole file. */
  range?: string;
  /** Raw HTTP Accept header, mapped by the host; absent ⇒ navigation fallback allowed. */
  accept?: string;
  /** Hosts must forward the Service-Worker and Sec-Fetch-Dest request headers when present. */
  serviceWorker?: string;
  secFetchDest?: string;
}

/** Apply before any host dispatch, including live files. Service-Worker only defines "script". */
export function isServiceWorkerRequest(request: Pick<ContentRequest, 'serviceWorker' | 'secFetchDest'>): boolean {
  return request.serviceWorker !== undefined ||
    request.secFetchDest?.split(',').some(value => value.trim().toLowerCase() === 'serviceworker') === true;
}

export interface ContentResponse {
  status: number;
  headers: Record<string, string>;
  bytes?: Uint8Array;
  body?: unknown;
  /** Single-pass body served from a version-pinned reference, never a whole object. */
  stream?: AsyncIterable<Uint8Array> & { cancel?(): Promise<void> };
}

/**
 * One file described without opening it: the answer `handle` would give, plus its key, size and range.
 * An HTML page is described as the proxy sends it: whole whatever the range, without `Accept-Ranges`,
 * and without `Content-Length`, since the inserted scripts change it (`size` is the stored length).
 */
export interface ContentDescription extends ContentResponse {
  key?: string;
  size?: number;
  mimeType?: string;
  digest?: string;
  /** The pinned version `handle` reads; sign it with the key. Absent on a file without a verified version. */
  versionId?: string;
  /** Signed range form `bytes=a-b`, present only on a 206 description. */
  range?: string;
  /**
   * This request cannot be described: ask `handle`, whose answer may differ. The status is then a
   * closed default, never a decision. Absent, a refusal is the one `handle` would give.
   */
  useHandle?: true;
}

export interface ContentHandlerDeps {
  acls: AclStore;
  lifecycle: LifecycleService;
  publication: PublicationService;
  blobs: PublicationBlobStore;
  /** Version-pinned reader; when present every content read is single-pass and pinned. */
  versions?: VersionedBlobReader;
  /**
   * Verified references per release (create-only sidecar). When present, pinned
   * serving requires a valid sidecar when one exists.
   */
  references?: VersionReferencesPort;
  /**
   * Explicit legacy mode: a historical release (published before the recorded
   * cutover) with no sidecar yet keeps its manifest pins. Never applies to a
   * release published under pinning, nor to one whose sidecar exists but is
   * unusable.
   */
  allowLegacyPins?: boolean;
  /**
   * Compatibility reads of historical releases, bounded and streamed through
   * `blobs.openBlobBody`. Same cutover restriction as `allowLegacyPins`: a
   * release published under pinning never falls back to an unversioned read.
   */
  allowLegacyReads?: boolean;
  grants: GrantSigner;
  tickets: TicketService;
  baseDomain: string;
  /** LOT 2 §D.3: `content_range_requests {result}`; absent ⇒ no-op. */
  metrics?: ArtifactsMetrics;
  isApprovedAccount?: (principalId: string) => boolean | Promise<boolean>;
  /** G1 lock 2 (runtime): sharing policy per scope, fail-closed when absent. */
  sharingPolicy?: SharingPolicyPort;
  /** G1 lock 1 (deployment capability), absent ⇒ closed. */
  allowPublicSharing?: boolean;
  assetCacheSeconds?: number;
  /** Host-configured mode (owner decision 05/11): `safe` default, `application` for real SPAs. */
  contentMode?: ContentMode;
  /** Per-release inline script hashes for the served HTML file, application mode only. */
  getScriptHashes?: (filePath: string) => readonly string[] | undefined;
}

export interface VersionReferencesPort {
  /** The stored sidecar of one release, or `undefined` when the release has none. */
  read(releaseId: string): Promise<unknown>;
  /**
   * N4 — the recorded cutover marker of the storage scope, `undefined` when
   * none is recorded. A missing, unanswerable or unparseable marker never
   * licenses the compatibility path: a scope that predates pinning (or was
   * pinned before this boundary existed) must record its migration boundary
   * explicitly before any release in it reads as historical.
   */
  readCutover?(): Promise<unknown>;
}

/**
 * History fallback (application mode only): an extensionless HTML navigation
 * serves the release entry instead of 404. Missing assets (extension
 * present), reader protocol paths and non-HTML data fetches stay 404.
 */
function isHistoryFallback(filePath: string, accept: string | undefined): boolean {
  if (filePath === '_reader' || filePath.startsWith('_reader/')) return false;
  const last = filePath.split('/').pop() ?? '';
  if (last.includes('.')) return false;
  if (accept === undefined) return true;
  return accept.split(',').some((part) => part.split(';')[0]?.trim() === 'text/html');
}

interface ManifestFile { path?: unknown; digest?: unknown; size?: unknown; mimeType?: unknown; versionId?: unknown }

function jsonResponse(status: number, body: unknown, extra: Record<string, string> = {}): ContentResponse {
  return { status, body, headers: {
    ...contentHeaders({ mimeType: 'application/json', size: Buffer.byteLength(JSON.stringify(body)) }),
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    ...extra,
  } };
}

function fail(status: number): ContentResponse {
  return jsonResponse(status, errorBody(status));
}

function askHandle(status: number): ContentDescription {
  return { ...fail(status), useHandle: true };
}

/** Create the content handler over injected host ports (no server). */
export function createContentHandler(deps: ContentHandlerDeps) {
  /** Positive cutover marker cache: the marker is create-only once recorded. */
  let cutoverAt: number | undefined;

  async function canReadNow(artifactId: string, subjectId: string): Promise<boolean> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (acl === undefined) return false;
    const state = await deps.lifecycle.stateOf(artifactId);
    // G1 double lock, fail-closed: public mode serves anonymous reads only
    // when the profile capability AND the live runtime policy both allow it.
    const policy = acl.storageScopeId === undefined ? undefined : combineSharingPolicy(deps.allowPublicSharing,
      await resolveSharingPolicy(deps.sharingPolicy, acl.storageScopeId));
    // G1 owner Q2: fresh account approval at every read; the host predicate may be async (live DB check).
    const approved = (await deps.isApprovedAccount?.(subjectId)) ?? false;
    return deps.lifecycle.canRead({ artifactId, state }, acl, subjectId, 'read', () => approved, policy);
  }

  /**
   * Files parity LOT 2 §B.4: RFC 9110 §14 single-range subset. Only the
   * `bytes=` unit with one satisfiable range is honored; malformed or
   * multi-range headers fall back to the whole file (never an error).
   */
  function parseRange(header: string | undefined, size: number):
    { start: number; end: number } | 'full' | 'unsatisfiable' | 'ignore' {
    if (header === undefined) return 'full';
    const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
    if (match?.[1] === undefined || match[2] === undefined) return 'ignore';
    if (match[1] === '' && match[2] === '') return 'ignore';
    if (match[1] === '') {
      // Suffix range: the last N bytes; longer than the file ⇒ the file.
      const suffix = Number(match[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'unsatisfiable';
      if (suffix >= size) return size === 0 ? 'unsatisfiable' : { start: 0, end: size - 1 };
      return { start: size - suffix, end: size - 1 };
    }
    const start = Number(match[1]);
    if (!Number.isSafeInteger(start) || start >= size) return 'unsatisfiable';
    if (match[2] === '') return { start, end: size - 1 };
    const end = Number(match[2]);
    if (!Number.isSafeInteger(end) || end < start) return 'ignore';
    return { start, end: Math.min(end, size - 1) };
  }

  async function rangeSlice(key: string, start: number, end: number): Promise<Uint8Array | undefined> {
    const ranged = await deps.blobs.getBlobRange?.(key, start, end);
    if (ranged !== undefined) {
      // A short store read is distrusted: serve the whole file instead.
      return ranged.length === end - start + 1 ? ranged : undefined;
    }
    const bytes = await deps.blobs.getBlob(key);
    return bytes === undefined ? undefined : bytes.slice(start, end + 1);
  }

  type RangePlan =
    | { status: 416; response: ContentResponse }
    | { status: 200 | 206; headers: Record<string, string>; range?: BlobRange; length: number };

  /** Size, range, 416 and headers of one served file, without I/O: the one plan of compatibility and pinned serving. */
  function rangePlan(input: { size: number; rangeHeader: string | undefined; emitRange(result: string): void;
    headersFor(length: number): Record<string, string> }): RangePlan {
    let range: BlobRange | undefined;
    if (input.rangeHeader !== undefined) {
      const parsed = parseRange(input.rangeHeader, input.size);
      if (parsed === 'unsatisfiable') {
        input.emitRange('416');
        const response = fail(416);
        return { status: 416, response: { ...response, headers: { ...response.headers,
          'content-range': `bytes */${input.size}` } } };
      }
      if (parsed === 'ignore') input.emitRange('ignored');
      else if (parsed !== 'full') range = { start: parsed.start, endInclusive: parsed.end };
    }
    if (range === undefined) return { status: 200, length: input.size,
      headers: { ...input.headersFor(input.size), 'accept-ranges': 'bytes' } };
    return { status: 206, range, length: range.endInclusive - range.start + 1,
      headers: { ...input.headersFor(range.endInclusive - range.start + 1),
        'content-range': `bytes ${range.start}-${range.endInclusive}/${input.size}`, 'accept-ranges': 'bytes' } };
  }

  /**
   * Pull one chunk before committing to a status line: a missing pinned
   * version or an integrity failure becomes a 404, never a truncated 200.
   */
  async function prime(source: AsyncIterable<Uint8Array>):
  Promise<{ iterator: AsyncIterator<Uint8Array>; first?: Uint8Array } | undefined> {
    const iterator = source[Symbol.asyncIterator]();
    try {
      const first = await iterator.next();
      return first.done === true ? { iterator } : { iterator, first: first.value };
    } catch {
      await iterator.return?.(undefined).catch(() => undefined);
      return undefined;
    }
  }

  /**
   * The single owner of a pinned storage stream. The body is bounded by the
   * verified length and `return()` closes the storage iterator even when the
   * consumer never reads a first chunk (a disconnected reader).
   */
  function pinnedBody(iterator: AsyncIterator<Uint8Array>, size: number,
    first?: Uint8Array, cancel?: () => Promise<void>): NonNullable<ContentResponse['stream']> {
    let head = first;
    let served = 0;
    let closed = false;
    const close = async (): Promise<void> => {
      if (closed) return;
      closed = true;
      head = undefined;
      await cancel?.().catch(() => undefined);
      await iterator.return?.(undefined).catch(() => undefined);
    };
    const body: AsyncIterator<Uint8Array> = {
      async next(): Promise<IteratorResult<Uint8Array>> {
        if (closed) return { done: true, value: undefined };
        let chunk: Uint8Array;
        if (head !== undefined) {
          chunk = head;
          head = undefined;
        } else {
          const step = await iterator.next();
          if (step.done === true) {
            await close();
            if (served !== size) throw new Error('pinned content is shorter than its verified length');
            return { done: true, value: undefined };
          }
          chunk = step.value;
        }
        served += chunk.byteLength;
        if (served > size) {
          await close();
          throw new Error('pinned content exceeds its verified length');
        }
        return { done: false, value: chunk };
      },
      async return(value?: unknown): Promise<IteratorResult<Uint8Array>> {
        await close();
        return { done: true, value: value as Uint8Array };
      },
      async throw(error?: unknown): Promise<IteratorResult<Uint8Array>> {
        await close();
        throw error;
      },
    };
    return { [Symbol.asyncIterator]: () => body, cancel: close };
  }

  /**
   * N4 — the recorded cutover instant. `undefined` means no compatibility is
   * licensed: no port, an unreadable or unparseable marker, or none recorded
   * at all. Marker absence never proves a release predates pinning — a lost
   * marker and a genuinely pre-pinning scope are indistinguishable, so both
   * fail closed until an explicit migration boundary is recorded. Only a
   * positive answer is cached: the marker is create-only, while an absent
   * one must be re-read rather than remembered.
   */
  async function resolvedCutover(): Promise<number | undefined> {
    if (cutoverAt !== undefined) return cutoverAt;
    const read = deps.references?.readCutover;
    if (read === undefined) return undefined;
    let stored: unknown;
    try {
      stored = await read();
    } catch {
      return undefined;
    }
    const marker = parsePinCutoverMarker(stored);
    if (marker === undefined) return undefined;
    cutoverAt = Date.parse(marker.cutoverAt);
    return cutoverAt;
  }

  /**
   * A release is historical only when it provably predates pinned
   * publication: the manifest sealed at publication must not record pinned
   * publication, a cutover must be recorded, and the publication time must
   * precede it strictly (equality is pinned-era).
   */
  async function isHistoricalRelease(createdAt: unknown, publicationMode: unknown): Promise<boolean> {
    if (publicationMode === 'pinned') return false;
    const cutover = await resolvedCutover();
    if (cutover === undefined) return false;
    // N11 — symmetric with the marker: only the canonical instant publication
    // emits can place a release before the boundary. A merely parseable string
    // (timezone offset, reduced precision, stray whitespace) is external state
    // and fails closed.
    const published = createdAt instanceof Date ? createdAt.getTime() : parseCanonicalInstant(createdAt);
    if (published === undefined || !Number.isFinite(published)) return false;
    return published < cutover;
  }

  /**
   * N4 — a historical release stays readable, but only through this bounded
   * streaming read: one opened body capped by the manifest length and by the
   * requested range, never a whole-object materialization. A store that
   * cannot stream, a manifest without a length and a stored object whose
   * length contradicts the manifest all fail closed.
   */
  async function serveCompatibility(input: {
    key: string;
    size: number | undefined;
    mimeType: string;
    scriptHashes: readonly string[] | undefined;
    mode: ContentMode;
    rangeHeader: string | undefined;
    head: boolean;
    emitRange(result: string): void;
  }): Promise<ContentResponse> {
    const open = deps.blobs.openBlobBody?.bind(deps.blobs);
    const { size } = input;
    if (open === undefined || size === undefined) return fail(404);
    const headersFor = (length: number): Record<string, string> => contentHeaders({ mimeType: input.mimeType,
      size: length, assetCacheSeconds: deps.assetCacheSeconds, mode: input.mode, scriptHashes: input.scriptHashes });
    const plan = rangePlan({ size, rangeHeader: input.rangeHeader, emitRange: input.emitRange, headersFor });
    if (plan.status === 416) return plan.response;
    const range = plan.range;
    if (input.head) {
      // HEAD proves the object still exists without reading any of its bytes.
      const opened = await open(input.key).catch(() => undefined);
      if (opened === undefined) return fail(404);
      await opened.cancel().catch(() => undefined);
      if (opened.byteLength !== size) return fail(404);
      return { status: plan.status, headers: plan.headers };
    }
    const opened = await open(input.key, range).catch(() => undefined);
    if (opened === undefined) return fail(404);
    // The stored object must still be the file its release manifest describes.
    if (opened.byteLength !== size) {
      await opened.cancel().catch(() => undefined);
      return fail(404);
    }
    const length = plan.length;
    const stream = pinnedBody(opened.stream[Symbol.asyncIterator](), length, undefined, () => opened.cancel());
    if (range !== undefined) {
      input.emitRange('206');
      return { status: 206, headers: plan.headers, stream };
    }
    return { status: 200, headers: plan.headers, stream };
  }

  async function servePinned(
    versions: VersionedBlobReader,
    artifactId: string,
    releaseId: string,
    createdAt: string | undefined,
    manifest: string,
    filePath: string,
    rangeHeader: string | undefined,
    accept: string | undefined,
    head: boolean,
  ): Promise<ContentResponse> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (acl === undefined) return fail(404);
    if (acl.storageScopeId === undefined) return fail(500);
    const mode = deps.contentMode ?? 'safe';
    const parsed = JSON.parse(manifest) as { files?: ManifestFile[]; publicationMode?: unknown };
    let file = (parsed.files ?? []).find((entry) => entry.path === filePath);
    let servedPath = filePath;
    if ((file === undefined || typeof file.digest !== 'string') &&
      mode === 'application' && isHistoryFallback(filePath, accept)) {
      file = (parsed.files ?? []).find((entry) => entry.path === 'index.html');
      servedPath = 'index.html';
    }
    if (file === undefined || typeof file.digest !== 'string') return fail(404);
    const hex = file.digest.startsWith('sha256:') ? file.digest.slice(7) : file.digest;
    const key = `artifacts/${acl.storageScopeId}/blobs/sha256/${hex}`;
    const mimeType = typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream';
    const scriptHashes = mode === 'application' ? deps.getScriptHashes?.(servedPath) : undefined;
    const emitRange = (result: string): void => {
      if (deps.metrics !== undefined && rangeHeader !== undefined) {
        deps.metrics.emit({ name: 'content_range_requests', labels: { result } });
      }
    };
    // A verified reference is the only licence to serve bytes: a sidecar when
    // the host keeps one, manifest pins only in the explicit legacy mode.
    let ref: VerifiedBlobRef | undefined;
    if (deps.references === undefined) {
      ref = pinnedRefFor(key, file);
    } else {
      // An unreadable sidecar is an integrity failure, never an absent one.
      const stored = await deps.references.read(releaseId).catch(() => null);
      if (stored === null) return fail(404);
      if (stored === undefined) {
        // N4: compatibility is limited to releases that predate the recorded
        // cutover. A release published under pinning keeps failing closed when
        // its sidecar disappears, and a marker that cannot be answered,
        // parsed or trusted never licenses the compatibility path.
        if (!(await isHistoricalRelease(createdAt, parsed.publicationMode))) return fail(404);
        if (deps.allowLegacyPins === true) ref = pinnedRefFor(key, file);
        if (ref === undefined) {
          if (deps.allowLegacyReads !== true) return fail(404);
          return serveCompatibility({ key, mimeType, scriptHashes, mode, rangeHeader, head, emitRange,
            size: typeof file.size === 'number' ? file.size : undefined });
        }
      } else {
        const sidecar = parseVersionedReferenceDocument(stored);
        if (sidecar === undefined || sidecar.releaseId !== releaseId) return fail(404);
        ref = referenceFromDocument(sidecar, servedPath, key);
      }
    }
    // An unverified historical reference is an integrity failure, not a licence
    // to serve whatever the key currently holds.
    if (ref === undefined) return fail(404);
    // A manifest that promises one length while its verified reference pins
    // another describes two different files: neither length is trustworthy.
    if (typeof file.size === 'number' && file.size !== ref.byteLength) return fail(404);
    const size = ref.byteLength;
    const headersFor = (length: number): Record<string, string> => contentHeaders({ mimeType, size: length,
      assetCacheSeconds: deps.assetCacheSeconds, mode, scriptHashes });
    const plan = rangePlan({ size, rangeHeader, emitRange, headersFor });
    if (plan.status === 416) return plan.response;
    const range = plan.range;
    if (head) {
      // HEAD never opens a body: a pinned stat proves the version still exists.
      if (versions.statVersion !== undefined) {
        const stat = await versions.statVersion(ref).catch(() => undefined);
        if (stat === undefined || stat.byteLength !== size) return fail(404);
      } else {
        // Size 0 is probed like any other size: priming distinguishes an
        // existing empty version (immediate done) from a missing one (throw).
        const probed = await prime(versions.openVersionStream(ref));
        if (probed === undefined) return fail(404);
        await probed.iterator.return?.(undefined).catch(() => undefined);
        if (probed.first === undefined && size > 0) return fail(404);
      }
      return { status: plan.status, headers: plan.headers };
    }
    let stream: NonNullable<ContentResponse['stream']>;
    const length = plan.length;
    // Both reader shapes prime before the status line commits: a first-chunk
    // failure or an immediately exhausted stream at a nonzero expected
    // length is a missing version (404), never a truncated 200/206. An
    // existing empty version primes to immediate done at length 0 and is
    // served through the real reader like any other size.
    if (versions.openVersionBody !== undefined) {
      const opened = await versions.openVersionBody(ref, range).catch(() => undefined);
      if (opened === undefined) return fail(404);
      const primed = await prime(opened.stream);
      if (primed === undefined || (primed.first === undefined && length > 0)) {
        await opened.cancel().catch(() => undefined);
        await primed?.iterator.return?.(undefined).catch(() => undefined);
        return fail(404);
      }
      stream = pinnedBody(primed.iterator, length, primed.first, () => opened.cancel());
    } else {
      const primed = await prime(versions.openVersionStream(ref, range));
      if (primed === undefined || (primed.first === undefined && length > 0)) {
        await primed?.iterator.return?.(undefined).catch(() => undefined);
        return fail(404);
      }
      stream = pinnedBody(primed.iterator, length, primed.first);
    }
    if (range !== undefined) {
      emitRange('206');
      return { status: 206, headers: plan.headers, stream };
    }
    return { status: 200, headers: plan.headers, stream };
  }

  async function serveFile(
    artifactId: string,
    releaseId: string,
    createdAt: string | undefined,
    manifest: string,
    filePath: string,
    rangeHeader: string | undefined,
    accept: string | undefined,
    head = false,
  ): Promise<ContentResponse> {
    // A host with a versioned reader has no whole-body path left: every read is
    // either a verified reference or the bounded compatibility stream.
    if (deps.versions !== undefined) {
      return servePinned(deps.versions, artifactId, releaseId, createdAt, manifest, filePath,
        rangeHeader, accept, head);
    }
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (acl === undefined) return fail(404);
    if (acl.storageScopeId === undefined) return fail(500);
    const mode = deps.contentMode ?? 'safe';
    const parsed = JSON.parse(manifest) as { files?: ManifestFile[] };
    let file = (parsed.files ?? []).find((entry) => entry.path === filePath);
    let servedPath = filePath;
    if ((file === undefined || typeof file.digest !== 'string') &&
      mode === 'application' && isHistoryFallback(filePath, accept)) {
      file = (parsed.files ?? []).find((entry) => entry.path === 'index.html');
      servedPath = 'index.html';
    }
    if (file === undefined || typeof file.digest !== 'string') return fail(404);
    const scriptHashes = mode === 'application' ? deps.getScriptHashes?.(servedPath) : undefined;
    const hex = file.digest.startsWith('sha256:') ? file.digest.slice(7) : file.digest;
    const key = `artifacts/${acl.storageScopeId}/blobs/sha256/${hex}`;
    const mimeType = typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream';
    const size = typeof file.size === 'number' ? file.size : undefined;
    const emitRange = (result: string): void => {
      if (deps.metrics !== undefined && rangeHeader !== undefined) {
        deps.metrics.emit({ name: 'content_range_requests', labels: { result } });
      }
    };
    if (rangeHeader !== undefined && size !== undefined) {
      const range = parseRange(rangeHeader, size);
      if (range === 'unsatisfiable') {
        emitRange('416');
        const response = fail(416);
        return { ...response, headers: { ...response.headers, 'content-range': `bytes */${size}` } };
      }
      if (range !== 'full' && range !== 'ignore') {
        const bytes = await rangeSlice(key, range.start, range.end);
        if (bytes === undefined) return fail(404);
        emitRange('206');
        return {
          status: 206,
          headers: { ...contentHeaders({ mimeType, size: bytes.length,
            assetCacheSeconds: deps.assetCacheSeconds, mode, scriptHashes }),
            'content-range': `bytes ${range.start}-${range.end}/${size}`,
            'accept-ranges': 'bytes' },
          bytes,
        };
      }
      if (range === 'ignore') emitRange('ignored');
    }
    const bytes = await deps.blobs.getBlob(key);
    if (bytes === undefined) return fail(404);
    if (size !== undefined && bytes.length !== size) return fail(422);
    return {
      status: 200,
      headers: { ...contentHeaders({ mimeType, size: bytes.length,
        assetCacheSeconds: deps.assetCacheSeconds, mode, scriptHashes }),
        'accept-ranges': 'bytes' },
      bytes,
    };
  }

  /**
   * The resolution of `serveFile` without opening anything: same ACL, manifest, verified
   * reference and range checks, so the headers are those `handle` would send (a page: see
   * `ContentDescription`). A manifest entry without a usable size or digest cannot be
   * described: `useHandle` says so.
   */
  async function describeFile(
    artifactId: string,
    releaseId: string,
    createdAt: string | undefined,
    manifest: string,
    filePath: string,
    rangeHeader: string | undefined,
    accept: string | undefined,
  ): Promise<ContentDescription> {
    const acl = await deps.acls.getArtifactAcl(artifactId);
    if (acl === undefined) return fail(404);
    if (acl.storageScopeId === undefined) return fail(500);
    const mode = deps.contentMode ?? 'safe';
    const parsed = JSON.parse(manifest) as { files?: ManifestFile[]; publicationMode?: unknown };
    let file = (parsed.files ?? []).find((entry) => entry.path === filePath);
    let servedPath = filePath;
    if ((file === undefined || typeof file.digest !== 'string') &&
      mode === 'application' && isHistoryFallback(filePath, accept)) {
      file = (parsed.files ?? []).find((entry) => entry.path === 'index.html');
      servedPath = 'index.html';
    }
    if (file === undefined || typeof file.digest !== 'string') return fail(404);
    const scriptHashes = mode === 'application' ? deps.getScriptHashes?.(servedPath) : undefined;
    const hex = file.digest.startsWith('sha256:') ? file.digest.slice(7) : file.digest;
    const key = `artifacts/${acl.storageScopeId}/blobs/sha256/${hex}`;
    const mimeType = typeof file.mimeType === 'string' ? file.mimeType : 'application/octet-stream';
    const emitRange = (result: string): void => {
      if (deps.metrics !== undefined && rangeHeader !== undefined) {
        deps.metrics.emit({ name: 'content_range_requests', labels: { result } });
      }
    };
    if (!/^[0-9a-f]{64}$/.test(hex)) return askHandle(404);
    const describeSize = (size: number, versionId?: string): ContentDescription => {
      const file = { key, size, mimeType, digest: hex, ...(versionId === undefined ? {} : { versionId }) };
      const headersFor = (length: number): Record<string, string> => contentHeaders({ mimeType, size: length,
        assetCacheSeconds: deps.assetCacheSeconds, mode, scriptHashes });
      if (isPageType(mimeType)) {
        emitRange('ignored');
        const { 'content-length': _length, ...headers } = headersFor(size);
        return { status: 200, headers, ...file };
      }
      const plan = rangePlan({ size, rangeHeader, emitRange, headersFor });
      if (plan.status === 416) return { ...plan.response, ...file };
      if (plan.range) emitRange('206');
      return { status: plan.status, headers: plan.headers, ...file,
        ...(plan.range ? { range: `bytes=${plan.range.start}-${plan.range.endInclusive}` } : {}) };
    };
    if (deps.versions !== undefined) {
      let ref: VerifiedBlobRef | undefined;
      if (deps.references === undefined) {
        ref = pinnedRefFor(key, file);
      } else {
        const stored = await deps.references.read(releaseId).catch(() => null);
        if (stored === null) return fail(404);
        if (stored === undefined) {
          if (!(await isHistoricalRelease(createdAt, parsed.publicationMode))) return fail(404);
          if (deps.allowLegacyPins === true) ref = pinnedRefFor(key, file);
          if (ref === undefined) {
            if (deps.allowLegacyReads !== true || deps.blobs.openBlobBody === undefined ||
                typeof file.size !== 'number') return fail(404);
            return describeSize(file.size);
          }
        } else {
          const sidecar = parseVersionedReferenceDocument(stored);
          if (sidecar === undefined || sidecar.releaseId !== releaseId) return fail(404);
          ref = referenceFromDocument(sidecar, servedPath, key);
        }
      }
      if (ref === undefined) return fail(404);
      if (typeof file.size === 'number' && file.size !== ref.byteLength) return fail(404);
      return describeSize(ref.byteLength, ref.versionId);
    }
    return typeof file.size === 'number' && Number.isSafeInteger(file.size) && file.size >= 0
      ? describeSize(file.size) : askHandle(404);
  }

  /** The checks of `handle` for one file, without opening it. A ticket is never redeemed here: `useHandle`. */
  async function describeRequest(request: ContentRequest): Promise<ContentDescription> {
    if (request.method !== 'GET' && request.method !== 'HEAD') return fail(404);
    if (isServiceWorkerRequest(request)) return fail(404);
    const origin = parseContentHost(request.host, deps.baseDomain);
    if (origin === undefined) return fail(404);
    const [current, byRelease] = await Promise.all([
      deps.publication.getCurrent(origin.id),
      deps.publication.getRelease(origin.id),
    ]);
    let artifactId: string;
    let release: { releaseId: string; manifest: string; createdAt?: string };
    if (current !== undefined) {
      artifactId = origin.id;
      release = current;
    } else if (byRelease !== undefined) {
      artifactId = byRelease.artifactId;
      release = byRelease;
    } else {
      return fail(404);
    }
    if (request.ticket !== undefined) return askHandle(401);
    const token = parseGrantCookie(request.cookie);
    if (token === undefined) return fail(401);
    let claims;
    try {
      claims = deps.grants.verify(token);
    } catch {
      return fail(401);
    }
    if (claims.artifactId !== artifactId || claims.releaseId !== release.releaseId) return fail(401);
    if (request.actorId !== undefined && request.actorId !== claims.subjectId) return fail(401);
    if (!(await canReadNow(artifactId, claims.subjectId))) return fail(404);
    const filePath = resolveContentPath(request.path);
    if (filePath === undefined || isServiceWorkerPath(filePath)) return fail(404);
    const described = await describeFile(artifactId, release.releaseId, release.createdAt, release.manifest,
      filePath, request.range, request.accept);
    if (request.method === 'HEAD') {
      const { bytes: _bytes, body: _body, ...head } = described;
      return head;
    }
    return described;
  }

  async function handle(request: ContentRequest): Promise<ContentResponse> {
      if (request.method !== 'GET' && request.method !== 'HEAD') return fail(404);
      if (isServiceWorkerRequest(request)) return fail(404);
      const origin = parseContentHost(request.host, deps.baseDomain);
      if (origin === undefined) return fail(404);
      // One label, resolved server-side: an artifact id serves its current
      // release, a release id serves that frozen version. Both lookups
      // always run, so an unknown id gets the same 404 and timing class
      // whether it is a missing artifact or a missing release.
      const [current, byRelease] = await Promise.all([
        deps.publication.getCurrent(origin.id),
        deps.publication.getRelease(origin.id),
      ]);
      let artifactId: string;
      let release: { releaseId: string; manifest: string; createdAt?: string };
      let channel: 'stable' | 'pinned';
      if (current !== undefined) {
        artifactId = origin.id;
        release = current;
        channel = 'stable';
      } else if (byRelease !== undefined) {
        artifactId = byRelease.artifactId;
        release = byRelease;
        channel = 'pinned';
      } else {
        return fail(404);
      }
      if (request.ticket !== undefined) {
        if (request.actorId === undefined || request.actorId.length === 0) return fail(401);
        try {
          await deps.tickets.redeem(request.ticket, {
            subjectId: request.actorId, artifactId, releaseId: release.releaseId, channel,
          });
        } catch {
          return fail(401);
        }
        if (!(await canReadNow(artifactId, request.actorId))) return fail(404);
        const token = deps.grants.issue({
          subjectId: request.actorId,
          artifactId,
          releaseId: release.releaseId,
        });
        return jsonResponse(200, { activated: true, artifactId, releaseId: release.releaseId }, {
          'set-cookie': grantCookie(token, CONTENT_GRANT_TTL_SECONDS),
        });
      }
      const token = parseGrantCookie(request.cookie);
      if (token === undefined) return fail(401);
      let claims;
      try {
        claims = deps.grants.verify(token);
      } catch {
        return fail(401);
      }
      if (claims.artifactId !== artifactId || claims.releaseId !== release.releaseId) {
        return fail(401); // fresh version consent: activate this release
      }
      if (request.actorId !== undefined && request.actorId !== claims.subjectId) return fail(401);
      if (!(await canReadNow(artifactId, claims.subjectId))) return fail(404);
      const filePath = resolveContentPath(request.path);
      if (filePath === undefined || isServiceWorkerPath(filePath)) return fail(404);
      return serveFile(artifactId, release.releaseId, release.createdAt, release.manifest, filePath, request.range,
        request.accept, request.method === 'HEAD');
  }
  return {
    async handle(request: ContentRequest): Promise<ContentResponse> {
      let response: ContentResponse;
      try { response = await handle(request); } catch { response = fail(500); }
      if (request.method === 'HEAD') {
        const { bytes: _bytes, body: _body, ...head } = response;
        return head;
      }
      return response;
    },
    /** Describe one file with the checks and headers of `handle`, opening nothing. */
    async describe(request: ContentRequest): Promise<ContentDescription> {
      let described: ContentDescription;
      try {
        described = await describeRequest(request);
      } catch {
        described = fail(500);
      }
      if (request.method === 'HEAD') {
        const { bytes: _bytes, body: _body, ...head } = described;
        return head;
      }
      return described;
    },
  };
}
