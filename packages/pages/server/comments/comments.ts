// Open the comments runtime once at server start.
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { createCanonicalCommentsRouter, createCommentsModule, createCommentsPostgresStorage } from '@sentropic/cluster-mesh/comments';
import type { CommentsReadRequest, CommentsServiceOptions } from '@sentropic/cluster-mesh/comments';
import type { CapacityDescriptor } from '@sentropic/comments';
import { COMMENTS_LAYOUT, applyCommentsMigrations, commentsHostHistory } from './migrate.ts';
import { createCommentsPgDriver } from './driver.ts';
import { fetchThreads, type ListingPage, type ListingReader } from './assemble.ts';
import { ATTRIBUTION, BODY_CODEC, pageResource, validateD1Creation, type D12Ctx } from './validate-d12.ts';

// CP0 D5: ten frozen bounds, at or above the internal work profile.
export const COMMENTS_CAPACITY: CapacityDescriptor = Object.freeze({
  body: { limit: 8192, unit: 'utf8-bytes' }, segment: { limit: 8192, unit: 'utf8-bytes' },
  profile: { limit: 4096, unit: 'canonical-bytes' }, unitManifest: { limit: 65536, unit: 'canonical-bytes' },
  unitPayload: { limit: 4194304, unit: 'utf8-bytes' }, batchUnits: { limit: 1024, unit: 'units' },
  batchManifest: { limit: 4194304, unit: 'canonical-bytes' }, batchRequest: { limit: 4194304, unit: 'canonical-bytes' },
  pageRecords: { limit: 1024, unit: 'records' }, pageEncodedBytes: { limit: 4194304, unit: 'utf8-bytes' },
});

// The 503 carries the structured SQLSTATE cause when there is one, so a
// heal failure (e.g. 42501 on a role without CREATE) is diagnosable from the
// response and the pod log without leaking messages or bodies.
const commentsUnavailable = (cause: string | null = null) =>
  Response.json({ code: 'comments_unavailable', cause }, { status: 503 });
const commentsMissing = () => Response.json({ code: 'not_found' }, { status: 404 });

// Escape at the HTTP boundary, after hashing. Readers get the original plain
// text when decoding JSON, including literal markup in code review comments.
export async function readerJson(response: Response): Promise<Response> {
  if (!response.body || !response.headers.get('content-type')?.startsWith('application/json')) return response;
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.set('X-Content-Type-Options', 'nosniff');
  const text = (await response.text()).replace(/[<>&]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return new Response(text, { status: response.status, headers });
}

function cursorSecret(value: string): string {
  if (/^[0-9a-f]{64}$/i.test(value) || /^[A-Za-z0-9_-]{43}$/.test(value) || /^[A-Za-z0-9+/]{43}=$/.test(value)) return value;
  throw new Error('COMMENTS_CURSOR_KEY must encode 32 bytes in hex or base64');
}

export type CommentsPorts = Required<Pick<CommentsServiceOptions, 'capabilities' | 'resolver' | 'decisions'>>;
type CommentsStorageRoot = Awaited<ReturnType<typeof createCommentsPostgresStorage>>;
type CommentsGrant = Parameters<CommentsStorageRoot['bindNew']>[0];

interface OpenedComments {
  readonly storageRoot: CommentsStorageRoot;
  readonly module: ReturnType<typeof createCommentsModule>;
  readonly router: ReturnType<typeof createCanonicalCommentsRouter>;
  readonly fetch: (grant: CommentsGrant, request: Request) => Promise<Response>;
}

type MountRequest = { req: IncomingMessage; origin: string; target: string; path: string };
type Creation = 'annotation' | 'thread' | 'comment';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const readPath = new RegExp(`^/(?:annotations/|threads/)?${uuid}(/revisions)?$`);
const mountPath = new RegExp(`^/api/comments/(${uuid})(/.*)?$`);
// Issue #1141: POST /threads/:id/lifecycle closes (archive) and reopens (restore) a thread.
// GET /threads/:id/lifecycle reads the thread's lifecycle chain so readers can
// reconstruct the closed flag and the lifecycle head after a reload (PR #53 B1).
const lifecyclePath = new RegExp(`^/threads/(${uuid})/lifecycle$`);
const creations = new Map<string, Creation>([['/annotations', 'annotation'], ['/threads', 'thread'], ['/', 'comment']]);
const invalid = () => Response.json({ code: 'invalid-request' }, { status: 400 });
async function readBytes(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > 64 * 1024) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

type CommentsPage = D12Ctx & {
  principal: string; consented: boolean; canComment: boolean;
  resource: ReturnType<typeof pageResource>;
  withContext<T>(run: () => Promise<T>): Promise<T>;
};

type CommentsAuthority<Actor> = {
  open(actor: Actor, pageId: string, releaseId?: string): Promise<CommentsPage | null>;
  labels(pageId: string, principals: ReadonlySet<string>): Promise<Record<string, string>>;
  /** Page context for an actor whose write permission the caller verified; no session or consent. */
  openTrusted?(actor: Actor, pageId: string): Promise<CommentsPage | null>;
};

/** One visible comment as the publisher read path reports it. */
export interface ArtifactCommentRow {
  reviewAnchor?: import('../../core/src/review/anchor.ts').ReviewAnchor;
  commentId: string; threadId: string; anchor: string; threadReleaseId: string | null;
  principal: string; isOwner: boolean; attribution: unknown; createdAt: number; editedAt: number | null;
  archived: boolean; body: string;
}
export interface ArtifactCommentsRead { rows: ArtifactCommentRow[]; truncated: boolean }
// Hard bound on the rows one read returns (newest activity kept, oldest dropped; truncated=true when it cuts); the listing is paged in memory.
export const ARTIFACT_COMMENTS_MAX_ROWS = 5000;

/** Sort by activity (editedAt ?? createdAt, then commentId) and keep the NEWEST max rows; the oldest are dropped. */
export function boundArtifactComments(rows: ArtifactCommentRow[], max = ARTIFACT_COMMENTS_MAX_ROWS): ArtifactCommentsRead {
  // Keep the MOST RECENT activity when bounded: a publisher polls for new answers, so the oldest rows go first.
  const activity = (row: ArtifactCommentRow) => row.editedAt ?? row.createdAt;
  rows.sort((a, b) => activity(a) - activity(b) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
  return { rows: rows.slice(-max), truncated: rows.length > max };
}

export interface PagesComments<Actor> {
  readonly enabled: boolean;
  readonly opened: Promise<OpenedComments> | null;
  readonly route: (request: MountRequest, actor: Actor | null) => Promise<Response>;
  /** Visible comments of an artifact, oldest first, through the browser listing path. null = no access. */
  readonly listArtifactComments: (actor: Actor, pageId: string) => Promise<ArtifactCommentsRead | null>;
  readonly close: () => Promise<void>;
}

export function pagesCommentsConfigured(env: Record<string, string | undefined>): env is { DATABASE_URL: string; COMMENTS_CURSOR_KEY: string } {
  return env.PAGES_COMMENTS === 'on' && !!env.DATABASE_URL && !!env.COMMENTS_CURSOR_KEY;
}

// LST1/LST2 (§3.3): the mount admits exactly two listing tails and nothing else.
// LST1's target must deep-equal PAGE's own triple — a sibling page is refused at
// the mount with 400 and never forwarded; LST2's id must be a lowercase UUID.
function listingOf(tail: string, query: string, page: D12Ctx): 'valid' | 'invalid' | null {
  const params = new URLSearchParams(query);
  const keys = [...params.keys()];
  const unique = new Set(keys).size === keys.length;
  if (tail === '/threads/by-resource') {
    if (!unique || keys.some((key) => !['namespace', 'kind', 'id', 'limit', 'cursor'].includes(key))) return 'invalid';
    if (!params.get('namespace') || !params.get('kind') || !params.get('id')) return 'invalid';
    if (params.has('limit') && !/^\d+$/.test(params.get('limit')!)) return 'invalid';
    // Deliberately 400 (not canonical 403) for malformed or foreign targets (§3.3/r3:387): tighter at the mount, no leak.
    const target = { namespace: params.get('namespace')!, kind: params.get('kind')!, id: params.get('id')! };
    const own = pageResource(page);
    return isDeepStrictEqual(target, { namespace: own.namespace, kind: own.kind, id: own.id }) ? 'valid' : 'invalid';
  }
  const byThread = new RegExp(`^/threads/(${uuid})/comments$`).exec(tail);
  if (!byThread) return null;
  if (!unique || keys.some((key) => !['limit', 'cursor'].includes(key))) return 'invalid';
  if (params.has('limit') && !/^\d+$/.test(params.get('limit')!)) return 'invalid';
  return 'valid';
}

export function openPagesComments<Actor>(
  env: Record<string, string | undefined>,
  ports: CommentsPorts,
  { clock = { now: () => Date.now() }, domainClock = { now: () => new Date().toISOString() },
    authority, readOnly = false, artifactAuthority = false }: {
    clock?: CommentsServiceOptions['clock']; domainClock?: { now(): string }; authority?: CommentsAuthority<Actor>;
    readOnly?: boolean; artifactAuthority?: boolean;
  } = {},
): PagesComments<Actor> {
  if (!pagesCommentsConfigured(env)) {
    return { enabled: false, opened: null, route: async () => commentsMissing(), close: async () => {},
      listArtifactComments: async () => { throw new Error('comments_unavailable'); } };
  }
  const { capabilities, resolver, decisions } = ports;
  const secret = cursorSecret(env.COMMENTS_CURSOR_KEY);
  const { driver, close, withAdvisoryLock } = createCommentsPgDriver(env.DATABASE_URL);
  async function initialize(): Promise<OpenedComments> {
    // Serialize the whole first open between pods: a session advisory lock
    // taken before any transaction, so a second pod waits here instead of
    // racing the heal (stale serializable snapshot) and the storage open
    // (module-record lock contention) of the first.
    return withAdvisoryLock('pages/comments-open', async () => {
      // The v1 deploy's migration job applies the pages_app journal but not the
      // cluster-mesh comments assets; apply them here (idempotent, advisory-
      // locked) so the storage open below never refuses on a fresh database.
      // A read-only instance never heals: it serves from a pre-healed database,
      // and the storage open below rejects (503 with the logged cause) on an
      // unhealed one.
      if (!readOnly) await applyCommentsMigrations(driver);
      const storageRoot = await createCommentsPostgresStorage({
        driver, layout: COMMENTS_LAYOUT, cursorSecret: secret, history: commentsHostHistory(), domainClock,
        services: { capacity: COMMENTS_CAPACITY, capabilities, resolver, decisions, clock },
      });
      const module = createCommentsModule({ storage: storageRoot.adapter(), capacity: COMMENTS_CAPACITY });
      const router = createCanonicalCommentsRouter({ store: module.store, capabilities, resolver, decisions }, { capacity: COMMENTS_CAPACITY });
      return { storageRoot, module, router, fetch: (grant, request) => module.withContext(grant, async () => router.fetch(request)) };
    });
  }
  let opened: Promise<OpenedComments> | undefined;
  function open() {
    return opened ??= initialize().catch((error) => {
      opened = undefined;
      throw error;
    });
  }
  void open().catch(() => undefined);
  return { enabled: true, get opened() { return open(); }, close, listArtifactComments, route: async (request, actor) => {
    if (actor === null) return Response.json({ code: 'unauthorized' }, { status: 401 });
    const [, pageId, tail = '/'] = mountPath.exec(request.path) ?? [];
    if (!pageId) return commentsMissing();
    const release = artifactAuthority ? request.req.headers['x-pages-release'] : undefined;
    if (release !== undefined && (typeof release !== 'string' || !new RegExp(`^${uuid}$`).test(release))) return invalid();
    const page = await authority?.open(actor, pageId, release);
    if (!page || !authority) return commentsMissing();
    if (!page.consented) return Response.json({ code: 'forbidden' }, { status: 403 });
    return readerJson(await page.withContext(() => routePage(request, tail, page, authority)));
  } };

  // Publisher read path: the same listing routes and fetchThreads assembler the
  // browser uses, run under a trusted page context (owner only, enforced by the
  // authority's openTrusted). Rows come out sorted by activity (editedAt ?? createdAt, then commentId).
  async function listArtifactComments(actor: Actor, pageId: string): Promise<ArtifactCommentsRead | null> {
    const page = await authority?.openTrusted?.(actor, pageId);
    if (!page || !authority) return null;
    return page.withContext(async () => {
      const call = async (tail: string): Promise<Response> => routePage({
        req: { method: 'GET', headers: {} } as IncomingMessage, origin: 'http://comments.internal',
        target: '/api/comments/' + pageId + tail, path: '/api/comments/' + pageId + tail.split('?', 1)[0],
      }, tail.split('?', 1)[0], page, authority);
      const meta = new Map<string, { principal: string; registeredAt: number; editedAt: number | null; attribution: unknown; archived: boolean }>();
      const archivedThreads = new Set<string>();
      const read: ListingReader = async (entry, cursor) => {
        const params = new URLSearchParams({ limit: '100' });
        if (cursor) params.set('cursor', cursor);
        const { resource } = page;
        const response = await call(entry.kind === 'by-resource'
          ? '/threads/by-resource?' + new URLSearchParams({ namespace: resource.namespace, kind: resource.kind, id: resource.id }) + '&' + params
          : '/threads/' + entry.threadId + '/comments?' + params);
        if (!response.ok) throw Object.assign(new Error('comments listing failed'), { status: response.status });
        const body = await response.json() as ListingPage;
        for (const [index, record] of body.records.entries()) {
          if (record?.kind === 'thread-structure-revision' && body.states?.[index]?.archived === true) archivedThreads.add(record.threadId);
          if (!record || record.kind !== 'comment-revision') continue;
          const registration = record.provenance?.registration as { principal?: unknown; registeredAt?: unknown } | undefined;
          if (typeof registration?.principal !== 'string' || !registration.principal ||
              typeof registration.registeredAt !== 'number' || !Number.isFinite(registration.registeredAt)) continue;
          const state = body.states?.[index];
          meta.set(record.commentId, { principal: registration.principal,
            registeredAt: typeof state?.createdAt === 'number' ? state.createdAt : registration.registeredAt,
            editedAt: typeof state?.editedAt === 'number' ? state.editedAt : null,
            attribution: record.provenance.attribution, archived: state?.archived === true });
        }
        return body;
      };
      const threads = await fetchThreads(read, { scope: page.scope, pageId, releaseId: page.releaseId });
      const ownerId = page.scope.workspaceId.replace(/^personal:/, '');
      const rows: ArtifactCommentRow[] = [];
      for (const thread of threads) {
        for (const row of thread.rows) {
          const known = meta.get(row.commentId);
          if (!known) continue;
          rows.push({ commentId: row.commentId, threadId: row.threadId, anchor: row.sectionKey, threadReleaseId: thread.releaseId,
            ...(thread.reviewAnchor ? { reviewAnchor: thread.reviewAnchor } : {}),
            principal: known.principal, isOwner: known.principal === ownerId, attribution: known.attribution,
            createdAt: known.registeredAt, editedAt: known.editedAt, archived: known.archived || archivedThreads.has(row.threadId), body: row.text });
        }
      }
      return boundArtifactComments(rows);
    });
  }

  async function routePage({ req, origin, target, path }: MountRequest, tail: string, page: CommentsPage, authority: CommentsAuthority<Actor>) {
    const query = target.slice(path.length);
    const { scope, resource, principal, canComment, releaseId } = page;
    if (req.method === 'GET' && tail === '/context') return query ? invalid() :
      Response.json({ scope, resource, principal, canComment: canComment && !readOnly,
        releaseId, bodyCodec: BODY_CODEC, attribution: ATTRIBUTION, lifecycle: artifactAuthority });
    if (req.method === 'GET' && tail === '/labels') {
      const params = new URLSearchParams(query);
      if ([...params.keys()].some((key) => key !== 'principal')) return invalid();
      return Response.json(await authority.labels(page.pageId, new Set(params.getAll('principal'))));
    }
    const read = req.method === 'GET' ? readPath.exec(tail) : null;
    const creation = req.method === 'POST' ? creations.get(tail) : undefined;
    // Issue #1141: thread lifecycle (close = archive, reopen = restore) is exposed
    // on the v1 artifact mount only; the canonical router owns the command itself.
    const lifecycle = artifactAuthority && req.method === 'POST' ? lifecyclePath.exec(tail) : null;
    // PR #53 B1: the lifecycle chain read is admitted on every mount as a plain
    // 'read' so list() can reconstruct closed state after a reload.
    const lifecycleRead = req.method === 'GET' ? lifecyclePath.exec(tail) : null;
    const listing = req.method === 'GET' ? listingOf(tail, query, page) : null;
    const admitted = read ? (read[1] ? 'paged' : 'head') : listing ? 'listing' : creation ? 'creation'
      : lifecycle ? 'lifecycle' : lifecycleRead ? 'lifecycle-read' : null;
    if (!admitted) return commentsMissing();
    // Paged tails (reads and the lifecycle chain read) admit only cursor/limit
    // keys, each at most once — the same hygiene as the listing gate (R2-N4).
    const tailParams = new URLSearchParams(query);
    const tailKeys = [...tailParams.keys()];
    const pagedQuery = tailKeys.length === new Set(tailKeys).size &&
      tailKeys.every((key) => key === 'cursor' || (key === 'limit' && /^\d+$/.test(tailParams.get(key)!)));
    const queryValid = admitted === 'listing' ? listing === 'valid'
      : !query || ((admitted === 'paged' || admitted === 'lifecycle-read') && pagedQuery);
    if (!queryValid) return invalid();
    type LifecycleCapability = 'shared-archive' | 'shared-restore' | 'personal-archive';
    const withGrant = async <T>(capability: 'read' | 'comment' | 'revise' | LifecycleCapability, run: (runtime: OpenedComments, grant: CommentsGrant) => Promise<T>) => {
      if (!await capabilities.check(principal, capability, [resource])) return null;
      const day = new Date(domainClock.now()).toISOString().slice(0, 10);
      const operations = capability === 'read' ? ['read'] as const : ['read', 'write'] as const;
      const token = 'pages:' + createHash('sha256').update(JSON.stringify(['grant-v1', scope.tenantId, scope.workspaceId, principal, operations, '1', '1', day])).digest('hex');
      const grant: CommentsGrant = { token, moduleId: 'comments', scope, principalId: principal, operations,
        issuer: 'pages', authorityRevision: '1', policyRevision: '1', moduleAuthority: null,
        lifetime: { kind: 'lease', expiresAt: new Date(Date.parse(day) + (24 * 60 + 10) * 60_000).toISOString() } };
      const runtime = await open();
      await runtime.storageRoot.bindNew(grant);
      return run(runtime, grant);
    };
    try {
      // PR #53 B1 / R2-M1 / R3-M1: the lifecycle chain read runs inside the
      // same fault contract as every other tail — client faults answer
      // 400/403, only genuine storage/grant outages 503 with the structured
      // log line — instead of leaking 500 `internal_error` through the app
      // router on forged cursors, bad limits, or a storage outage mid-read.
      if (lifecycleRead) {
        const [, threadId] = lifecycleRead;
        const params = new URLSearchParams(query);
        const rawLimit = params.get('limit');
        const chainPage = { limit: rawLimit === null ? 50 : Number(rawLimit), cursor: params.get('cursor') };
        return (await withGrant('read', ({ module }, grant) => module.withContext(grant, async () => {
          // Authorize before reading: the thread must resolve to this page's
          // resource, so a sibling page's lifecycle stays 403 without paying
          // for a chain read on a refused request (R2-N4).
          const targets = await module.services.targets({ scope,
            selection: { kind: 'thread-structure-revisions', threadId }, capability: 'read' });
          if (!targets.length || !(await capabilities.check(principal, 'read', targets))) {
            return Response.json({ code: 'denied' }, { status: 403 });
          }
          for (const target of targets) {
            if (!['exact', 'source-changed'].includes(await resolver.resolve(principal, target))) {
              return Response.json({ code: 'denied' }, { status: 403 });
            }
          }
          const chain = await module.services.read({ scope,
            selection: { kind: 'lifecycle-events', objectKind: 'thread', objectId: threadId }, page: chainPage });
          // A thread with no lifecycle events yet has no chain: report it as
          // an empty page (open, no head) so list() can render its pin. Only
          // a missing page itself stays 404 above via authority.open.
          if (chain === null) return Response.json({ records: [], nextCursor: null });
          return Response.json(chain);
        }))) ?? Response.json({ code: 'denied' }, { status: 403 });
      }
      let body: Uint8Array<ArrayBuffer> | undefined;
      let capability: 'read' | 'comment' | 'revise' | LifecycleCapability = 'read';
      if (creation || lifecycle) {
        const bytes = await readBytes(req);
        if (!bytes) return Response.json({ code: 'body_too_large' }, { status: 413 });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return invalid();
        let envelope;
        try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
        if (creation) {
          if (!envelope || !isDeepStrictEqual(Object.keys(envelope).sort(), ['content', 'decisionRef', 'expected', 'idempotencyKey', 'scope'])) return invalid();
          const { content, decisionRef, expected, idempotencyKey, scope } = envelope;
          if (decisionRef !== '' || typeof idempotencyKey !== 'string' || !idempotencyKey.length || idempotencyKey.length > 256 ||
              !isDeepStrictEqual(scope, page.scope) || !isDeepStrictEqual(expected, { kind: 'creation', aggregateVersion: 0 })) return invalid();
          const head = (selection: CommentsReadRequest['selection']) => withGrant('read', ({ module }, grant) =>
            module.withContext(grant, () => module.services.read({ scope: page.scope, selection })));
          await validateD1Creation(creation, content, page, undefined, {
            async readAnnotationHead(annotationId) {
              const record = await head({ kind: 'annotation-revisions', annotationId });
              return record && 'kind' in record && record.kind === 'annotation-revision' ? record : null;
            },
            async readThreadHead(threadId) {
              const record = await head({ kind: 'thread-structure-revisions', threadId });
              return record && 'kind' in record && record.kind === 'thread-structure-revision' ? record : null;
            },
          });
          capability = creation === 'annotation' ? 'revise' : 'comment';
        } else {
          const [, threadId] = lifecycle!;
          if (!envelope || !isDeepStrictEqual(Object.keys(envelope).sort(),
            ['action', 'archiveKind', 'decisionRef', 'expected', 'idempotencyKey', 'objectId', 'objectKind', 'reason', 'scope'])) return invalid();
          const { action, archiveKind, decisionRef, expected, idempotencyKey, objectId, objectKind, reason, scope } = envelope;
          if (objectKind !== 'thread' || objectId !== threadId || !isDeepStrictEqual(scope, page.scope) ||
              decisionRef !== '' || typeof idempotencyKey !== 'string' || !idempotencyKey.length || idempotencyKey.length > 256 ||
              (reason !== null && typeof reason !== 'string') ||
              (action !== 'archive' && action !== 'restore') ||
              (action === 'archive' && archiveKind !== 'shared' && archiveKind !== 'personal') ||
              (action === 'restore' && archiveKind !== null) ||
              !isDeepStrictEqual(expected, { kind: 'creation', aggregateVersion: 0 }) &&
                !(typeof expected === 'object' && expected !== null && !Array.isArray(expected) &&
                  (expected as { kind?: unknown }).kind === 'revision' &&
                  typeof (expected as { revisionHash?: unknown }).revisionHash === 'string' &&
                  ((expected as { revisionHash: string }).revisionHash.length > 0))) return invalid();
          capability = action === 'archive' ? (archiveKind === 'personal' ? 'personal-archive' : 'shared-archive') : 'shared-restore';
        }
        body = new Uint8Array(bytes);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const request = new Request(origin + tail + query, { method: req.method, headers, body });
      return await withGrant(capability, (runtime, grant) => runtime.fetch(grant, request)) ?? Response.json({ code: 'denied' }, { status: 403 });
    } catch (error) {
      // R3-M1: this tail calls module.services directly, bypassing the
      // canonical router's HTTP boundary, so it mirrors that boundary's
      // split here (comments/http-boundary.js): `invalid-command` — the
      // code the storage page reader and the read bounds check actually
      // throw (StorageInvalidCommandError re-thrown as
      // CanonicalCommandError) — answers 400 like `invalid-request`, and
      // `denied` — thrown by services.targets for a sibling page's thread
      // before the handler's own 403 branches run — answers 403. Matched
      // on the error code (and class for SyntaxError), never on message
      // strings. Only real storage/grant outages reach 503, and only a
      // 503 is logged, so hand-crafted requests can no longer mint
      // `comments_route_error` lines at will.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'denied') return Response.json({ code: 'denied' }, { status: 403 });
      if (code === 'invalid-request' || code === 'invalid-command' || error instanceof SyntaxError ||
        (typeof (error as { name?: unknown })?.name === 'string' &&
          (error as { name: string }).name.endsWith('ValidationError'))) {
        return invalid();
      }
      // Structured cause only — error class and code, never messages, bodies,
      // tokens or user data — so a 503 stays diagnosable from the pod logs.
      console.error(JSON.stringify({ event: 'comments_route_error', errorClass: error instanceof Error ? error.constructor.name : typeof error, errorCode: code ?? null }));
      return commentsUnavailable(code ?? null);
    }
  }
}
