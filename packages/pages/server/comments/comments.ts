// Open the comments runtime once at server start.
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { createCanonicalCommentsRouter, createCommentsModule, createCommentsPostgresStorage } from '@sentropic/cluster-mesh/comments';
import type { CommentsReadRequest, CommentsServiceOptions } from '@sentropic/cluster-mesh/comments';
import type { CapacityDescriptor } from '@sentropic/comments';
import { COMMENTS_LAYOUT, applyCommentsMigrations, commentsHostHistory } from './migrate.ts';
import { createCommentsPgDriver } from './driver.ts';
import { sectionOf, type ListingPage, type ListingReader } from './assemble.ts';
import { BULK_RESOURCE_LIMIT, THREADS_BULK_TAIL, bulkCommentsPage, projectLifecycle } from './bulk-read.ts';
import { EXPORT_FORMATS, commentsJson, commentsMarkdown, hasHiddenChars, type ExportFormat } from './export.ts';
import { CommentsReadError, createReadBudget } from './read-budget.ts';
import { commentPages } from './read.ts';
import { stampWaiting, threadSeen } from './comment-follow.ts';
import { noteFailure, noteWait, retryRead } from './read-retry.ts';
import { createReadShare } from './read-share.ts';
import { createReadGate } from './read-gate.ts';
import { ATTRIBUTION, BODY_CODEC, pageResource, validateD1Creation, type D12Ctx } from './validate-d12.ts';
import { createKeyMutex } from '@sentropic/artifacts/server/ports';
import { monotonicClock, type PageWrites } from './page-writes.ts';
import type { FollowDisplay } from '../v1/follow-service.ts';
import { createArtifactThreads, createCommentAdmission, type ArtifactCreateCommand, type ArtifactCreateResult } from './artifact-create.ts';
import { AI_APPROVED_NEW_TEXT_ATTRIBUTION, AI_APPROVED_SAME_TEXT_ATTRIBUTION, AI_ATTRIBUTION, originOf, sameCommentText } from '../../core/src/review/origin.ts';

export const personMark = (principal: string) =>
  createHash('sha256').update('pages-header/v1:' + principal).digest('hex').slice(0, 16);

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

/** The follow state and stop of a page, for whoever opens its context. */
export interface FollowStatePort {
  stateForDisplay(artifactId: string, principal: string): Promise<FollowDisplay | null>;
  setStopped(artifactId: string, principal: string, stopped: boolean): Promise<void>;
}

export type CommentsPorts = Required<Pick<CommentsServiceOptions, 'capabilities' | 'resolver' | 'decisions'>> &
  Pick<CommentsServiceOptions, 'authorship'>;
type CommentsStorageRoot = Awaited<ReturnType<typeof createCommentsPostgresStorage>>;
type CommentsGrant = Parameters<CommentsStorageRoot['bindNew']>[0];

interface OpenedComments {
  readonly storageRoot: CommentsStorageRoot;
  readonly module: ReturnType<typeof createCommentsModule>;
  readonly router: ReturnType<typeof createCanonicalCommentsRouter>;
  readonly fetch: (grant: CommentsGrant, request: Request) => Promise<Response>;
}

type MountRequest = { req: IncomingMessage; origin: string; target: string; path: string;
  /** Aborts when the client leaves before the answer. */
  signal?: AbortSignal;
  /** When the request arrived (performance.now()). */
  arrived?: number };
type Creation = 'annotation' | 'thread' | 'comment';
type LifecycleCapability = 'shared-archive' | 'shared-restore' | 'personal-archive' | 'tombstone';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const readPath = new RegExp(`^/(?:annotations/|threads/)?${uuid}(/revisions)?$`);
const mountPath = new RegExp(`^/api/comments/(${uuid})(/.*)?$`);
// Issue #1141: POST /threads/:id/lifecycle closes (archive) and reopens (restore) a thread.
// GET /threads/:id/lifecycle reads the thread's lifecycle chain so readers can
// reconstruct the closed flag and the lifecycle head after a reload (PR #53 B1).
const lifecyclePath = new RegExp(`^/threads/(${uuid})/lifecycle$`);
// One comment, on the v1 artifact mount: a new revision (edit) and its tombstone (delete).
const commentWritePath = new RegExp(`^/(${uuid})/(revisions|lifecycle)$`);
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
  principal: string; consented: boolean; canComment: boolean; canModerate?: boolean;
  /** Digest of principal, session, release and rights, set only by the browser authorities. Absent: never shared. */
  shareId?: string;
  resource: ReturnType<typeof pageResource>;
  withContext<T>(run: () => Promise<T>): Promise<T>;
  /** Runs one read of the store, which then decides the rights of the person once instead of for each record. */
  oneRead?<T>(run: () => Promise<T>): Promise<T>;
};

type CommentsAuthority<Actor> = {
  open(actor: Actor, pageId: string, releaseId?: string): Promise<CommentsPage | null>;
  labels(pageId: string, principals: ReadonlySet<string>): Promise<Record<string, string>>;
  /** Title, current version and publication dates of the page, for the comments file. */
  describe?(pageId: string, releaseIds: ReadonlySet<string>): Promise<{ title: string; currentVersion: string; versions: Map<string, string> } | null>;
  /** Page context for an actor whose write permission the caller verified; no session or consent. Reads only, unless `write`. */
  openTrusted?(actor: Actor, pageId: string, write?: boolean): Promise<CommentsPage | null>;
  /** Page context of a stored account with no sign-in at all (the follow reading). Reads only. */
  openAsPrincipal?(principal: string, pageId: string): Promise<CommentsPage | null>;
  readCommentHtml?(pageId: string, releaseId: string, principal: string, signal?: AbortSignal): Promise<string | undefined>;
  currentCommentRelease?(actor: Actor, pageId: string): Promise<string | undefined>;
};

/** One visible comment as the publisher read path reports it. */
export interface ArtifactCommentRow {
  reviewAnchor?: import('../../core/src/review/anchor.ts').ReviewAnchor;
  commentId: string; threadId: string; anchor: string; threadReleaseId: string | null;
  /** Hash of the latest revision, when the reader saw it; approval binds this revision. */
  revision?: string;
  principal: string; isOwner: boolean; attribution: unknown; createdAt: number; editedAt: number | null;
  /** The seen of its thread, set only on a waiting comment of a reading. */
  seen?: string;
  archived: boolean; body: string;
}
export interface ArtifactCommentsRead {
  rows: ArtifactCommentRow[]; truncated: boolean;
  /** The waiting comments alone exceed the bound: whole threads were left out. */
  partial?: boolean;
  /** What a person may see of each author: a display name, never an address or an identifier. */
  names?: ReadonlyMap<string, string>;
}
// Hard bound on the rows one read returns (newest activity kept, oldest dropped; truncated=true when it cuts); the listing is paged in memory.
export const ARTIFACT_COMMENTS_MAX_ROWS = 5000;
/** Bound on the text one read keeps, in characters: 5,000 comments of the maximum size would not fit in the pod. */
export const ARTIFACT_COMMENTS_MAX_CHARS = 4 * 1024 * 1024;
const retainedChars = (row: ArtifactCommentRow) =>
  row.body.length + (row.reviewAnchor ? JSON.stringify(row.reviewAnchor).length : 0);

/**
 * Sort by activity (editedAt ?? createdAt, then commentId) and keep the newest
 * max rows; the oldest are dropped. Rows stamped with a seen are waiting: they
 * are kept first, however old. When they alone exceed the bound, whole threads
 * are kept or left out and the answer is partial.
 */
export function boundArtifactComments(rows: ArtifactCommentRow[], max = ARTIFACT_COMMENTS_MAX_ROWS,
  maxChars = ARTIFACT_COMMENTS_MAX_CHARS): ArtifactCommentsRead {
  const activity = (row: ArtifactCommentRow) => row.editedAt ?? row.createdAt;
  rows.sort((a, b) => activity(a) - activity(b) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
  const waiting = rows.filter((row) => row.seen !== undefined);
  const plain = rows.filter((row) => row.seen === undefined);
  const waitingChars = waiting.reduce((sum, row) => sum + retainedChars(row), 0);
  let kept: ArtifactCommentRow[];
  let partial = false;
  if (waiting.length > max || waitingChars > maxChars) {
    partial = true;
    const threads = new Map<string, ArtifactCommentRow[]>();
    for (const row of waiting) {
      const group = threads.get(row.threadId);
      if (group) group.push(row); else threads.set(row.threadId, [row]);
    }
    const ordered = [...threads.values()].sort((a, b) =>
      Math.max(...b.map(activity)) - Math.max(...a.map(activity)));
    kept = [];
    let chars = 0;
    for (const group of ordered) {
      const groupChars = group.reduce((sum, row) => sum + retainedChars(row), 0);
      if (kept.length && (kept.length + group.length > max || chars + groupChars > maxChars)) continue;
      kept.push(...group); chars += groupChars;
    }
  } else {
    kept = [...waiting];
    let chars = waitingChars;
    for (let index = plain.length - 1; index >= 0 && kept.length < max; index -= 1) {
      const rowChars = retainedChars(plain[index]);
      if (chars + rowChars > maxChars) break;
      kept.push(plain[index]); chars += rowChars;
    }
  }
  kept.sort((a, b) => activity(a) - activity(b) || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0));
  return { rows: kept, truncated: kept.length < rows.length, ...(partial && { partial }) };
}

/**
 * Keeps one thread within the read bounds while it is read. The oldest rows
 * that are neither a comment of the given person nor an AI answer go first:
 * what waits is decided from those two kinds alone.
 */
export function boundThreadRows(rows: ArtifactCommentRow[], person: string, max = ARTIFACT_COMMENTS_MAX_ROWS,
  maxChars = ARTIFACT_COMMENTS_MAX_CHARS): { rows: ArtifactCommentRow[]; truncated: boolean } {
  let count = rows.length;
  let chars = rows.reduce((sum, row) => sum + retainedChars(row), 0);
  if (count <= max && chars <= maxChars) return { rows: [...rows], truncated: false };
  const kept: ArtifactCommentRow[] = [];
  let truncated = false;
  for (const row of rows) {
    const origin = originOf(row.attribution);
    if ((count > max || chars > maxChars) && row.principal !== person && origin !== 'ai' && origin !== 'ai_approved') {
      count -= 1; chars -= retainedChars(row); truncated = true;
    } else kept.push(row);
  }
  return { rows: kept, truncated };
}

/** What an agent signed in as the page owner may do to a thread. `seen` is the exact revision of what waits. */
export type ArtifactThreadCommand = { threadId: string } &
  ({ reply: string; idempotencyKey: string; seen?: string } | { state: 'open' | 'closed'; seen?: string });
export type ArtifactThreadResult = { ok: true; commentId?: string; state: 'open' | 'closed'; changed: boolean } |
  { ok: false; code: 'not_found' | 'thread_closed' | 'conflict' | 'comment_changed' };

// The stored comment says an agent wrote it: the account is the owner's, the words are not.
export const AGENT_ATTRIBUTION = AI_ATTRIBUTION;

export interface PagesComments<Actor> {
  readonly enabled: boolean;
  readonly opened: Promise<OpenedComments> | null;
  readonly route: (request: MountRequest, actor: Actor | null) => Promise<Response>;
  /**
   * Visible comments of an artifact, oldest first, through the browser listing path. null = no access.
   * Throws a CommentsReadError when all places are taken, the time is over or `signal` aborts.
   */
  readonly listArtifactComments: (actor: Actor, pageId: string, signal?: AbortSignal) => Promise<ArtifactCommentsRead | null>;
  /** Same reading for an explicit account (the follow), with no sign-in. null = no access. */
  readonly listArtifactCommentsAsPrincipal: (principal: string, pageId: string, signal?: AbortSignal) => Promise<ArtifactCommentsRead | null>;
  /** Answer, close or reopen a thread as the owner of the page. null = no access. */
  readonly writeArtifactThread: (actor: Actor, pageId: string, command: ArtifactThreadCommand) => Promise<ArtifactThreadResult | null>;
  readonly createArtifactComments?: (actor: Actor, pageId: string, command: ArtifactCreateCommand, signal?: AbortSignal) => Promise<ArtifactCreateResult>;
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

const threadCommentsTail = new RegExp(`^/threads/${uuid}/comments$`);

/**
 * The key under which simultaneous identical listing reads of one reader share one generation, or null
 * when sharing is not allowed: no browser share id (trusted, principal and internal reads), a tail that
 * is not one of the two listings, or a query the listing gate refuses. The member's own page opening,
 * done before this is asked, is what checked that member's rights.
 */
export function shareKeyFor(page: CommentsPage, tail: string, query: string): string | null {
  if (!page.shareId) return null;
  if (tail !== '/threads/by-resource' && !threadCommentsTail.test(tail)) return null;
  if (listingOf(tail, query, page) !== 'valid') return null;
  return JSON.stringify([page.shareId, page.scope.tenantId, page.scope.workspaceId, page.resource, tail, query]);
}

export function openPagesComments<Actor>(
  env: Record<string, string | undefined>,
  ports: CommentsPorts,
  { clock = { now: () => Date.now() }, domainClock = { now: () => new Date().toISOString() },
    assets, authority, readOnly = false, artifactAuthority = false, pageWrites, follow }: {
    clock?: CommentsServiceOptions['clock']; domainClock?: { now(): string }; authority?: CommentsAuthority<Actor>;
    assets?: string; readOnly?: boolean; artifactAuthority?: boolean; pageWrites?: PageWrites; follow?: FollowStatePort;
  } = {},
): PagesComments<Actor> {
  if (!pagesCommentsConfigured(env)) {
    return { enabled: false, opened: null, route: async () => commentsMissing(), close: async () => {},
      listArtifactComments: async () => { throw new Error('comments_unavailable'); },
      listArtifactCommentsAsPrincipal: async () => { throw new Error('comments_unavailable'); },
      writeArtifactThread: async () => { throw new Error('comments_unavailable'); } };
  }
  const { capabilities, resolver, decisions, authorship } = ports;
  // Times follow the order of writing: the store clock never repeats nor goes back.
  const nextMs = monotonicClock(() => clock.now());
  const storeClock = { now: nextMs };
  const nextDomainMs = monotonicClock(() => Date.parse(domainClock.now()) || clock.now());
  const storeDomainClock = { now: () => new Date(nextDomainMs()).toISOString() };
  const secret = cursorSecret(env.COMMENTS_CURSOR_KEY);
  const { driver: pgDriver, close, withAdvisoryLock } = createCommentsPgDriver(env.DATABASE_URL);
  const driver: typeof pgDriver = { transaction: (options, operation) => noteFailure(() => pgDriver.transaction(options, operation)) };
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
      if (!readOnly) await applyCommentsMigrations(driver, 30000, assets);
      const storageRoot = await createCommentsPostgresStorage({
        driver, layout: COMMENTS_LAYOUT, cursorSecret: secret, history: commentsHostHistory(), domainClock: storeDomainClock,
        services: { capacity: COMMENTS_CAPACITY, capabilities, resolver, decisions, clock: storeClock, ...(authorship && { authorship }) },
      });
      const module = createCommentsModule({ storage: storageRoot.adapter(), capacity: COMMENTS_CAPACITY });
      const router = createCanonicalCommentsRouter({ store: module.store, capabilities, resolver, decisions }, { capacity: COMMENTS_CAPACITY });
      return { storageRoot, module, router, fetch: (grant, request) => module.withContext(grant, async () => router.fetch(request)) };
    });
  }
  let opened: Promise<OpenedComments> | undefined;
  const readAll = createReadBudget();
  const readShare = createReadShare();
  const readGate = createReadGate();
  // All comment writes of a page pass one after the other, from a browser or an AI.
  const writeQueue = createKeyMutex();
  const admitCreate = createCommentAdmission(() => clock.now());
  function open() {
    return opened ??= initialize().catch((error) => {
      opened = undefined;
      throw error;
    });
  }
  void open().catch(() => undefined);
  // Tails whose answer comes from the comments store: admitted reads and lifecycle chains, listings included.
  // `/context` and `/labels` answer without it and are never gated; writes and the export return above.
  const storeTail = (tail: string) => tail === '/threads/by-resource' || threadCommentsTail.test(tail) ||
    readPath.test(tail) || lifecyclePath.test(tail);
  return { enabled: true, get opened() { return open(); }, close, listArtifactComments, listArtifactCommentsAsPrincipal, writeArtifactThread, createArtifactComments, route: async (request, actor) => {
    if (actor === null) return Response.json({ code: 'unauthorized' }, { status: 401 });
    const [, pageId, tail = '/'] = mountPath.exec(request.path) ?? [];
    if (!pageId) return commentsMissing();
    const release = artifactAuthority ? request.req.headers['x-pages-release'] : undefined;
    if (release !== undefined && (typeof release !== 'string' || !new RegExp(`^${uuid}$`).test(release))) return invalid();
    const page = await authority?.open(actor, pageId, release);
    if (!page || !authority) return commentsMissing();
    const claimed = request.req.headers['x-pages-person'];
    if (claimed !== undefined) {
      const expected = personMark(page.principal);
      if (typeof claimed !== 'string' || claimed !== expected) return Response.json({ code: 'person_mismatch' }, { status: 403 });
    }
    if (!page.consented) return Response.json({ code: 'forbidden' }, { status: 403 });
    return readerJson(await page.withContext(() => answer(request, tail, page, authority)));
  } };

  // The download makes many reads: each of them comes back here.
  function answer(request: MountRequest, tail: string, page: CommentsPage, authority: CommentsAuthority<Actor>) {
    const run = () => routePage(request, tail, page, authority);
    if (request.req.method !== 'GET' || tail === '/export') return run();
    const attempt = () => page.oneRead ? page.oneRead(run) : run();
    // One gate place per attempt, held until that attempt settles, so the store never runs more than
    // three reads of this pod at once; the wait counts in this request's own bounded time, above.
    const gated = (signal?: AbortSignal, begin?: () => void) => {
      if (!storeTail(tail)) return attempt();
      noteWait('gate');
      return readGate.run(() => { noteWait(undefined); begin?.(); return attempt(); }, signal);
    };
    // Only a browser request (arrived set, bounded by its own time) retries only when the gate is idle; a long
    // reading keeps the gate busy with its own reads, so it retries as before.
    const idleOnly = storeTail(tail) && request.arrived !== undefined ? () => readGate.idle() : undefined;
    const stopped = (error: unknown) => {
      if (request.signal?.aborted) return Response.json({ code: 'incomplete' }, { status: 503 });
      throw error;
    };
    const key = shareKeyFor(page, tail, request.target.slice(request.path.length));
    if (!key) return retryRead(() => gated(request.signal), request.signal, request.arrived, idleOnly).catch(stopped);
    // The generation runs in this (the leader) member's page context and fresh oneRead, on a signal that
    // aborts only when every member has left; a member that left gets the same incomplete answer as a
    // stopped retry. Joiners never run `attempt` themselves.
    noteWait('shared');
    return readShare.run(key, request.signal, (signal, begin) => retryRead(() => gated(signal, begin), signal, request.arrived, idleOnly))
      .catch(stopped);
  }

  // Publisher read path: the same listing routes and visibility rule the
  // browser uses, run under a trusted page context (owner only, enforced by the
  // authority's openTrusted). Rows come out sorted by activity (editedAt ?? createdAt, then commentId).
  async function listArtifactComments(actor: Actor, pageId: string, client?: AbortSignal): Promise<ArtifactCommentsRead | null> {
    const page = await authority?.openTrusted?.(actor, pageId);
    if (!page || !authority) return null;
    return page.withContext(() => readAll(page.principal, client, async (signal) => {
      const read = await readComments(page, authority, signal);
      return { ...read, names: await authorNames(page.pageId, authority, read.rows, signal) };
    }));
  }

  // The follow reading: the stored owner account, no sign-in to rebuild, no author names.
  async function listArtifactCommentsAsPrincipal(principal: string, pageId: string, client?: AbortSignal): Promise<ArtifactCommentsRead | null> {
    const page = await authority?.openAsPrincipal?.(principal, pageId);
    if (!page || !authority) return null;
    return page.withContext(() => readAll(page.principal, client, (signal) => readComments(page, authority, signal)));
  }

  // Creation and replies both write under the same page grant and audit path.
  async function writeArtifactThread(actor: Actor, pageId: string, command: ArtifactThreadCommand): Promise<ArtifactThreadResult | null> {
    if (readOnly) throw new Error('pages_read_only');
    const page = await authority?.openTrusted?.(actor, pageId, true);
    if (!page) return null;
    return writeQueue.runSerialized(pageId, async () => page.withContext(async () => {
      const { scope, principal } = page;
      const { withGrant, head, pinReader } = storeOf(page);
      const { threadId } = command;
      const post = async (capability: 'comment' | LifecycleCapability, tail: string, body: object) => {
        // Only the page owner writes here, as themself or through their AI: a reopening names its thread.
        const ownerAccount = principal === scope.workspaceId.replace(/^personal:/, '');
        const named = (body as { action?: unknown }).action === 'restore' && ownerAccount ? threadId : undefined;
        const response = await withGrant(capability, (runtime, grant) => runtime.fetch(grant, new Request('http://comments.internal' + tail, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })), named);
        // 403 on an answer whose thread was just read: its identifier belongs to an answer deleted since.
        if (response?.ok || response?.status === 409 || (response?.status === 403 && capability === 'comment')) return response.ok;
        throw Object.assign(new Error('comments write failed'), { status: response?.status ?? 403 });
      };
      try {
        // The store refuses a thread of another page ('denied').
        const thread = await pinReader.readThreadHead(threadId);
        if (!thread?.annotationId) return { ok: false, code: 'not_found' };
        const annotation = await pinReader.readAnnotationHead(thread.annotationId);
        if (!annotation || !isDeepStrictEqual(annotation.primary.resource, page.resource)) return { ok: false, code: 'not_found' };
        const event = await head({ kind: 'lifecycle-events', objectKind: 'thread', objectId: threadId });
        const last = event && 'action' in event ? event : null;
        const state = last?.action === 'archive' ? 'closed' : 'open';
        // The seen of what waits in this thread alone, read inside the queue. Ten seconds at most
        // in the queue: past that the write answers comments_unavailable and can be tried again.
        const checkSeen = async (seen?: string): Promise<ArtifactThreadResult | null> => {
          const read = await readComments(page, authority!, AbortSignal.timeout(10_000), threadId);
          const current = threadSeen(read.rows, threadId, clock.now(), principal);
          return (current === null ? seen !== undefined : seen !== current)
            ? { ok: false, code: 'comment_changed' } : null;
        };
        if ('state' in command) {
          if (command.state === state) return { ok: true, state, changed: false };
          if (command.state === 'closed') {
            const refused = await checkSeen(command.seen);
            if (refused) return refused;
          }
          const action = command.state === 'closed' ? 'archive' : 'restore';
          const done = await post(action === 'archive' ? 'shared-archive' : 'shared-restore', `/threads/${threadId}/lifecycle`, {
            scope, objectKind: 'thread', objectId: threadId, action, archiveKind: action === 'archive' ? 'shared' : null, reason: null, decisionRef: '',
            idempotencyKey: `${action}:${threadId}:${last?.hash ?? 'creation'}`,
            expected: last ? { kind: 'revision', revisionHash: last.hash } : { kind: 'creation', aggregateVersion: 0 } });
          return done ? { ok: true, state: command.state, changed: true } : { ok: false, code: 'conflict' };
        }
        // The same key is the same comment: a retry after a lost answer writes nothing more.
        const key = createHash('sha256').update(JSON.stringify(['mcp-reply-v1', principal, pageId, threadId, command.idempotencyKey])).digest('hex');
        const commentId = [key.slice(0, 8), key.slice(8, 12), '8' + key.slice(13, 16), 'a' + key.slice(17, 20), key.slice(20, 32)].join('-');
        const stored = await head({ kind: 'comment-revisions', commentId }).catch((error: { code?: string }) => {
          if (error.code === 'denied' || error.code === 'not-found') return null;
          throw error;
        });
        if (stored && 'body' in stored) return stored.body.text === command.reply
          ? { ok: true, commentId, state, changed: false } : { ok: false, code: 'conflict' };
        if (state === 'closed') return { ok: false, code: 'thread_closed' };
        const refused = await checkSeen(command.seen);
        if (refused) return refused;
        const done = await post('comment', '/', { scope, decisionRef: '', expected: { kind: 'creation', aggregateVersion: 0 }, idempotencyKey: `mcp-reply:${key}`,
          content: { threadId, commentId, parentCommentId: null, structureRevision: { id: threadId, hash: thread.hash },
            annotationPin: { annotationId: thread.annotationId, revisionHash: annotation.hash },
            body: { text: command.reply, codec: BODY_CODEC }, provenance: { attribution: AGENT_ATTRIBUTION } } });
        return done ? { ok: true, commentId, state, changed: true } : { ok: false, code: 'conflict' };
      } catch (error) {
        const { code, status } = error as { code?: string; status?: number };
        if (code === 'denied' || code === 'not-found' || status === 403 || status === 404) return { ok: false, code: 'not_found' };
        throw error;
      }
    }));
  }

  async function createArtifactComments(actor: Actor, pageId: string, command: ArtifactCreateCommand, signal?: AbortSignal): Promise<ArtifactCreateResult> {
    if (readOnly) throw new Error('pages_read_only');
    const page = await authority?.openTrusted?.(actor, pageId, true);
    if (!page || !authority?.currentCommentRelease) return { ok: false, code: 'not_found' };
    return admitCreate(page.principal, () => writeQueue.runSerialized(pageId, () => page.withContext(async () => {
      signal?.throwIfAborted();
      const { withGrant, pinReader } = storeOf(page);
      return createArtifactThreads(page, command, {
        async firstAnnotation(id) {
          const record = await pinReader.readAnnotationHead(id).catch((error: { code?: string }) => {
            if (error.code === 'denied' || error.code === 'not-found') return null;
            throw error;
          });
          const visual = record?.visualAnchors[0];
          if (record && visual?.anchor.kind === 'ui' && isDeepStrictEqual(record.primary.resource, page.resource))
            return { releaseId: visual.anchor.renderVersion, digest: visual.frame.digest };
        },
        html: async (releaseId) => authority.readCommentHtml?.(pageId, releaseId, page.principal, signal),
        current: () => authority.currentCommentRelease!(actor, pageId),
        async post(tail, key, content) {
          const response = await withGrant(tail === '/annotations' ? 'revise' : 'comment',
            (runtime, grant) => runtime.fetch(grant, new Request('http://comments.internal' + tail, {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ scope: page.scope, content, decisionRef: '', idempotencyKey: 'mcp-create:' + key,
                expected: { kind: 'creation', aggregateVersion: 0 } }),
            })));
          if (response?.status === 409) return null;
          if (!response?.ok) throw new Error('Comments creation failed', { cause: response?.status });
          return await response.json() as { hash: string };
        },
      });
    })));
  }
  /** Display names of the authors. A name the page no longer knows, or that is an address, becomes « Membre 1 », « Membre 2 »… */
  async function authorNames(pageId: string, authority: CommentsAuthority<Actor>, rows: readonly ArtifactCommentRow[],
    signal: AbortSignal) {
    const principals = [...new Set(rows.map(({ principal }) => principal))];
    const names = new Map<string, string>();
    let unnamed = 0;
    for (let at = 0; at < principals.length; at += 100) {
      signal.throwIfAborted();
      const chunk = principals.slice(at, at + 100);
      const labels = await authority.labels(pageId, new Set(chunk));
      for (const principal of chunk) {
        const label = labels[principal]?.trim().slice(0, 200);
        names.set(principal, label && label !== 'Membre' && !label.includes('@') ? label : `Membre ${unnamed += 1}`);
      }
    }
    return names;
  }

  // Reads page after page and keeps at most twice the bound in memory, whatever the size of the history;
  // one thread is bounded while it is read too (boundThreadRows).
  // What waits is stamped when a thread ends, before any cut. One thread alone when `onlyThreadId` is given.
  async function readComments(page: CommentsPage, authority: CommentsAuthority<Actor>, signal: AbortSignal,
    onlyThreadId?: string): Promise<ArtifactCommentsRead> {
    const { pageId } = page;
    const call = async (tail: string): Promise<Response> => answer({
      req: { method: 'GET', headers: {} } as IncomingMessage, origin: 'http://comments.internal',
      target: '/api/comments/' + pageId + tail, path: '/api/comments/' + pageId + tail.split('?', 1)[0], signal,
    }, tail.split('?', 1)[0], page, authority);
    const read: ListingReader = async (entry, cursor) => {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      const { resource } = page;
      const response = await call(entry.kind === 'by-resource'
        ? '/threads/by-resource?' + new URLSearchParams({ namespace: resource.namespace, kind: resource.kind, id: resource.id }) + '&' + params
        : '/threads/' + entry.threadId + '/comments?' + params);
      if (!response.ok) throw Object.assign(new Error('comments listing failed'), { status: response.status });
      return await response.json() as ListingPage;
    };
    const ownerId = page.scope.workspaceId.replace(/^personal:/, '');
    let rows: ArtifactCommentRow[] = [];
    let chars = 0;
    let truncated = false;
    let partial = false as boolean;
    const trim = () => {
      const bounded = boundArtifactComments(rows);
      rows = bounded.rows;
      chars = rows.reduce((sum, row) => sum + retainedChars(row), 0);
      truncated ||= bounded.truncated;
      partial ||= bounded.partial === true;
    };
    let currentThread: string | null = null;
    let threadRows: ArtifactCommentRow[] = [];
    const flushThread = () => {
      if (!threadRows.length) return;
      stampWaiting(threadRows, clock.now(), ownerId);
      rows.push(...threadRows);
      chars += threadRows.reduce((sum, row) => sum + retainedChars(row), 0);
      threadRows = [];
      if (rows.length >= 2 * ARTIFACT_COMMENTS_MAX_ROWS || chars >= 2 * ARTIFACT_COMMENTS_MAX_CHARS) trim();
    };
    for await (const { thread, page: listing } of commentPages(read, page, signal, onlyThreadId)) {
      if (thread.threadId !== currentThread) { flushThread(); currentThread = thread.threadId; }
      for (const [index, record] of listing.records.entries()) {
        if (!record || record.kind !== 'comment-revision') continue;
        const registration = record.provenance?.registration as { principal?: unknown; registeredAt?: unknown } | undefined;
        if (typeof registration?.principal !== 'string' || !registration.principal ||
            typeof registration.registeredAt !== 'number' || !Number.isFinite(registration.registeredAt)) continue;
        const state = listing.states?.[index];
        // The head of an edited comment names who edited it: the listing state names the author of the first text.
        const principal = typeof state?.author === 'string' ? state.author : registration.principal;
        threadRows.push({ commentId: record.commentId, threadId: thread.threadId, anchor: thread.sectionKey, threadReleaseId: thread.releaseId,
          revision: record.hash,
          ...(thread.reviewAnchor ? {reviewAnchor:thread.reviewAnchor} : {}),
          principal, isOwner: principal === ownerId, attribution: record.provenance.attribution,
          createdAt: typeof state?.createdAt === 'number' ? state.createdAt : registration.registeredAt,
          editedAt: typeof state?.editedAt === 'number' ? state.editedAt : null,
          archived: state?.archived === true || thread.closed, body: record.body.text });
      }
      const boundedThread = boundThreadRows(threadRows, ownerId);
      threadRows = boundedThread.rows;
      truncated ||= boundedThread.truncated;
    }
    flushThread();
    trim();
    return { rows, truncated, ...(partial && { partial }) };
  }

  async function exportComments(origin: string, format: ExportFormat, page: CommentsPage, authority: CommentsAuthority<Actor>, client?: AbortSignal) {
    try {
      return await readAll(page.principal, client, (signal) => commentsFile(origin, format, page, authority, signal));
    } catch (error) {
      if (error instanceof CommentsReadError) {
        return error.code === 'busy' ? Response.json({ code: 'export_busy' }, { status: 429, headers: { 'Retry-After': '5' } })
          : Response.json({ code: 'export_timeout' }, { status: 503 });
      }
      if ((error as { status?: unknown }).status === 403) return Response.json({ code: 'denied' }, { status: 403 });
      console.error(JSON.stringify({ event: 'comments_export_error', errorClass: error instanceof Error ? error.constructor.name : typeof error }));
      return commentsUnavailable();
    }
  }

  async function commentsFile(origin: string, format: ExportFormat, page: CommentsPage, authority: CommentsAuthority<Actor>, signal: AbortSignal) {
    const { rows, truncated } = await readComments(page, authority, signal);
    signal.throwIfAborted();
    const described = await authority.describe?.(page.pageId, new Set(rows.flatMap(({ threadReleaseId }) => threadReleaseId ?? [])));
    if (!described) return Response.json({ code: 'denied' }, { status: 403 });
    const { title, currentVersion, versions } = described;
    const input = { rows, truncated, versions, names: await authorNames(page.pageId, authority, rows, signal), exportedAt: new Date(clock.now()).toISOString(),
      page: { id: page.pageId, title, url: `${origin}/p/${page.pageId}`, currentVersion } };
    const { type, extension } = EXPORT_FORMATS[format];
    return new Response(format === 'json' ? commentsJson(input) : commentsMarkdown(input), { headers: {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename="commentaires-${page.pageId}.${extension}"`,
    } });
  }

  /** Reads and writes of the comments store under the rights of the person of this page context. */
  function storeOf({ scope, resource, principal, pageId }: CommentsPage) {
    const withGrant = async <T>(capability: 'read' | 'comment' | 'revise' | LifecycleCapability, run: (runtime: OpenedComments, grant: CommentsGrant) => Promise<T>, threadId?: string, reader?: string) => {
      if (!await capabilities.check(principal, capability, [resource])) return null;
      const day = new Date(domainClock.now()).toISOString().slice(0, 10);
      const operations = capability === 'read' ? ['read'] as const : ['read', 'write'] as const;
      const token = 'pages:' + createHash('sha256').update(JSON.stringify(['grant-v1', scope.tenantId, scope.workspaceId, principal, operations, '1', '1', day])).digest('hex');
      const grant: CommentsGrant = { token, moduleId: 'comments', scope, principalId: principal, operations,
        issuer: 'pages', authorityRevision: '1', policyRevision: '1', moduleAuthority: null,
        lifetime: { kind: 'lease', expiresAt: new Date(Date.parse(day) + (24 * 60 + 10) * 60_000).toISOString() } };
      const runtime = await open();
      await runtime.storageRoot.bindNew(grant);
      // Counted once the write has settled, whatever its result: counted before
      // the write, a comment could be missed by the follow until its next reading.
      // The thread name is kept only when the write succeeded.
      try {
        const result = await run(runtime, grant);
        if (capability !== 'read') {
          const refused = result instanceof Response && !result.ok;
          pageWrites?.note(pageId, refused ? undefined : threadId, refused ? undefined : reader);
        }
        return result;
      } catch (error) {
        if (capability !== 'read') pageWrites?.note(pageId);
        throw error;
      }
    };
    const pinReader = {
      async readAnnotationHead(annotationId: string) {
        const record = await head({ kind: 'annotation-revisions', annotationId });
        return record && 'kind' in record && record.kind === 'annotation-revision' ? record : null;
      },
      async readThreadHead(threadId: string) {
        const record = await head({ kind: 'thread-structure-revisions', threadId });
        return record && 'kind' in record && record.kind === 'thread-structure-revision' ? record : null;
      },
    };
    const head = (selection: CommentsReadRequest['selection']) => withGrant('read', ({ module }, grant) =>
      module.withContext(grant, () => module.services.read({ scope, selection })));
    // Who registered a comment of this page first, in which thread, and whether that thread is closed.
    // services.targets refuses a comment of a sibling page and a deleted one alike ('denied').
    const storedComment = (commentId: string) => withGrant('read', ({ module }, grant) => module.withContext(grant, async () => {
      const selection = { kind: 'comment-revisions', commentId } as const;
      const targets = await module.services.targets({ scope, selection, capability: 'read' });
      if (!targets.length || !await capabilities.check(principal, 'read', targets)) return null;
      const chain = await module.services.read({ scope, selection, page: { limit: 1, cursor: null } });
      const first = chain && 'records' in chain ? chain.records[0] : null;
      if (first?.kind !== 'comment-revision') return null;
      const state = await module.services.read({ scope,
        selection: { kind: 'lifecycle-events', objectKind: 'thread', objectId: first.threadId } });
      return { author: first.provenance.registration.principal, threadId: first.threadId, attribution: first.provenance.attribution,
        closed: !!state && 'action' in state && state.action === 'archive' };
    }));
    // Genesis attribution and the words of the revision named by expectedHash,
    // paged (100 at a time) and stopped as soon as that revision is found.
    const approvalBasis = (commentId: string, expectedHash: string) => withGrant('read', ({ module }, grant) =>
      module.withContext(grant, async () => {
        const selection = { kind: 'comment-revisions', commentId } as const;
        let cursor: string | null = null;
        let first: unknown = null;
        let expectedText: string | null = null;
        let expectedAttribution: unknown = null;
        const seen = new Set<string>();
        for (;;) {
          const chainPage = await module.services.read({ scope, selection, page: { limit: 100, cursor } });
          if (!chainPage || !('records' in chainPage)) break;
          for (const record of chainPage.records) {
            if (record.kind !== 'comment-revision') continue;
            first ??= record.provenance.attribution;
            if (record.hash === expectedHash) { expectedText = record.body.text; expectedAttribution = record.provenance.attribution; }
          }
          const next = (chainPage as { nextCursor?: unknown }).nextCursor;
          if (expectedText !== null || typeof next !== 'string' || !next || seen.has(next)) break;
          seen.add(next);
          cursor = next;
        }
        return { first, expectedText, expectedAttribution };
      }));
    return { withGrant, head, pinReader, storedComment, approvalBasis };
  }

  async function threadLifecycle(module: OpenedComments['module'], { scope, principal }: CommentsPage,
    threadId: string, chainPage: { limit: number; cursor: string | null }): Promise<ListingPage | null> {
    const targets = await module.services.targets({ scope,
      selection: { kind: 'thread-structure-revisions', threadId }, capability: 'read' });
    if (!targets.length || !(await capabilities.check(principal, 'read', targets))) return null;
    for (const target of targets) {
      if (!['exact', 'source-changed'].includes(await resolver.resolve(principal, target))) return null;
    }
    const selection = { kind: 'lifecycle-events', objectKind: 'thread', objectId: threadId } as const;
    const chain = await module.services.read({ scope, selection, page: chainPage });
    return (chain as ListingPage | null) ?? { records: [], nextCursor: null };
  }

  async function readBulk(page: CommentsPage, query: string, signal?: AbortSignal) {
    const params = new URLSearchParams(query);
    const cursor = params.get('cursor');
    if ([...params.keys()].some(key => key !== 'cursor') || params.getAll('cursor').length > 1 ||
        (cursor !== null && (cursor.length === 0 || cursor.length > 256))) return invalid();
    const { withGrant } = storeOf(page);
    // Each child holds one of the same gate places used by the individual reads.
    const inStore = <T>(read: () => Promise<T>) => readGate.run(read, signal);
    const seed = await inStore(() => withGrant('read', async (runtime, grant) => {
      const { module } = runtime;
      const listing = await module.withContext(grant, () => module.services.listByResource({
        scope: page.scope, resource: page.resource, page: { limit: BULK_RESOURCE_LIMIT, cursor },
      }));
      return { runtime, grant, listing };
    }));
    if (!seed) return Response.json({ code: 'denied' }, { status: 403 });
    const { runtime, grant, listing } = seed;
    const { module } = runtime;
    const tolerateFailure = <T>(read: () => Promise<T>) => noteFailure(read).catch(() => null);
    const annotations = new Set(listing.records.flatMap(record =>
      record.kind === 'annotation-revision' ? [record.annotationId] : []));
    const bulk = await bulkCommentsPage(listing, (threadId, annotationId) => inStore(() => module.withContext(grant, async () => {
      // Resource cursors order chain keys, so an annotation may be on either side of its thread.
      const annotation = annotationId && !annotations.has(annotationId)
        ? await noteFailure(() => module.services.read({ scope: page.scope, selection: { kind: 'annotation-revisions', annotationId } }))
          .catch((error: { code?: string }) => {
            if (error.code === 'denied' || error.code === 'not-found') return null;
            throw error;
          })
        : null;
      signal?.throwIfAborted();
      const comments = await tolerateFailure(() => module.services.listThreadComments({
        scope: page.scope, threadId, page: { limit: 8, cursor: null },
      }));
      signal?.throwIfAborted();
      const lifecycle = await tolerateFailure(() => threadLifecycle(module, page, threadId, { limit: 16, cursor: null }));
      return { threadId, comments, lifecycle: lifecycle && projectLifecycle(lifecycle),
        ...(annotation && 'kind' in annotation && annotation.kind === 'annotation-revision' &&
          sectionOf(annotation, page.resource) !== null && { annotation }) };
    })), signal);
    return Response.json(bulk);
  }

  async function routePage({ req, origin, target, path, signal }: MountRequest, tail: string, page: CommentsPage, authority: CommentsAuthority<Actor>) {
    const query = target.slice(path.length);
    const { scope, resource, principal, canComment, releaseId } = page;
    const readerHeader = req.headers['x-pages-reader'];
    const reader = typeof readerHeader === 'string' && /^[0-9a-f-]{36}$/.test(readerHeader)
      ? JSON.stringify([principal, readerHeader]) : undefined;
    const isOwner = principal === scope.workspaceId.replace(/^personal:/, '');
    if (req.method === 'GET' && tail === '/context') {
      if (query) return invalid();
      // The follow state comes from memory and the stop row, never from a reading;
      // a stop row that cannot be read leaves the line out instead of failing here.
      // With the sending off the state is null, and no writes mark is sent either:
      // there is nothing to poll.
      const followDisplay = artifactAuthority && isOwner && follow
        ? await follow.stateForDisplay(page.pageId, principal).catch(() => null) : null;
      return Response.json({ scope, resource, principal, canComment: canComment && !readOnly,
        ...(artifactAuthority && { canModerate: page.canModerate === true && !readOnly }),
        ...(artifactAuthority && { follow: followDisplay }),
        ...(artifactAuthority && { bulkRead: true }),
        ...(isOwner && followDisplay && pageWrites ? { writes: pageWrites.mark(page.pageId, reader) } : {}),
        releaseId, bodyCodec: BODY_CODEC, attribution: ATTRIBUTION, lifecycle: artifactAuthority });
    }
    if (artifactAuthority && req.method === 'POST' && tail === '/follow') {
      if (query) return invalid();
      if (!isOwner) return Response.json({ code: 'forbidden' }, { status: 403 });
      if (!follow) return commentsUnavailable();
      const bytes = await readBytes(req);
      if (!bytes) return Response.json({ code: 'body_too_large' }, { status: 413 });
      let body: unknown;
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 ||
          typeof (body as { stopped?: unknown }).stopped !== 'boolean') return invalid();
      const stopped = (body as { stopped: boolean }).stopped;
      await follow.setStopped(page.pageId, principal, stopped);
      return Response.json({ stopped });
    }
    if (req.method === 'GET' && tail === '/labels') {
      const params = new URLSearchParams(query);
      if ([...params.keys()].some((key) => key !== 'principal')) return invalid();
      return Response.json(await authority.labels(page.pageId, new Set(params.getAll('principal'))));
    }
    if (artifactAuthority && req.method === 'GET' && tail === '/export') {
      const format = /^\?format=(json|markdown)$/.exec(query)?.[1] as ExportFormat | undefined;
      return format ? exportComments(origin, format, page, authority, signal) : invalid();
    }
    const bulkRead = artifactAuthority && req.method === 'GET' && tail === THREADS_BULK_TAIL;
    const read = req.method === 'GET' ? readPath.exec(tail) : null;
    const creation = req.method === 'POST' ? creations.get(tail) : undefined;
    // Issue #1141: thread lifecycle (close = archive, reopen = restore) is exposed
    // on the v1 artifact mount only; the canonical router owns the command itself.
    const lifecycle = artifactAuthority && req.method === 'POST' ? lifecyclePath.exec(tail) : null;
    const commentWrite = artifactAuthority && req.method === 'POST' ? commentWritePath.exec(tail) : null;
    // PR #53 B1: the lifecycle chain read is admitted on every mount as a plain
    // 'read' so list() can reconstruct closed state after a reload.
    const lifecycleRead = req.method === 'GET' ? lifecyclePath.exec(tail) : null;
    const listing = req.method === 'GET' ? listingOf(tail, query, page) : null;
    const admitted = bulkRead ? 'bulk' : read ? (read[1] ? 'paged' : 'head') : listing ? 'listing' : creation ? 'creation'
      : lifecycle ? 'lifecycle' : commentWrite ? 'comment-write' : lifecycleRead ? 'lifecycle-read' : null;
    if (!admitted) return commentsMissing();
    // Paged tails (reads and the lifecycle chain read) admit only cursor/limit
    // keys, each at most once — the same hygiene as the listing gate (R2-N4).
    const tailParams = new URLSearchParams(query);
    const tailKeys = [...tailParams.keys()];
    const pagedQuery = tailKeys.length === new Set(tailKeys).size &&
      tailKeys.every((key) => key === 'cursor' || (key === 'limit' && /^\d+$/.test(tailParams.get(key)!)));
    const queryValid = bulkRead || (admitted === 'listing' ? listing === 'valid'
      : !query || ((admitted === 'paged' || admitted === 'lifecycle-read') && pagedQuery));
    if (!queryValid) return invalid();
    const { withGrant, pinReader, storedComment, approvalBasis, head } = storeOf(page);
    const validKey = (key: unknown) => typeof key === 'string' && key.length > 0 && key.length <= 256;
    const isRevision = (expected: unknown) => typeof expected === 'object' && expected !== null &&
      isDeepStrictEqual(Object.keys(expected).sort(), ['kind', 'revisionHash']) &&
      (expected as { kind: unknown }).kind === 'revision' &&
      typeof (expected as { revisionHash: unknown }).revisionHash === 'string' &&
      (expected as { revisionHash: string }).revisionHash.length > 0;
    try {
      if (bulkRead) return await noteFailure(() => readBulk(page, query, signal));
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
          const chain = await threadLifecycle(module, page, threadId, chainPage);
          return chain ? Response.json(chain) : Response.json({ code: 'denied' }, { status: 403 });
        }))) ?? Response.json({ code: 'denied' }, { status: 403 });
      }
      // The earlier texts of an edited comment belong to its author only.
      if (read?.[1] && !/^\/(?:annotations|threads)\//.test(tail)) {
        const stored = await storedComment(tail.split('/')[1]);
        if (!stored) return commentsMissing();
        if (stored.author !== principal) return Response.json({ code: 'not_author' }, { status: 403 });
      }
      let body: Uint8Array<ArrayBuffer> | undefined;
      let dropLength = false;
      let noteThreadId: string | undefined;
      // The checks that read the store, made again inside the write queue: a
      // closing or an answer that settled meanwhile must be seen, never raced.
      let recheck: (() => Promise<Response | undefined>) | undefined;
      let capability: 'read' | 'comment' | 'revise' | LifecycleCapability = 'read';
      if (creation || lifecycle || commentWrite) {
        let bytes = await readBytes(req);
        if (!bytes) return Response.json({ code: 'body_too_large' }, { status: 413 });
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') return invalid();
        let envelope;
        try { envelope = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
        if (creation) {
          if (!envelope || !isDeepStrictEqual(Object.keys(envelope).sort(), ['content', 'decisionRef', 'expected', 'idempotencyKey', 'scope'])) return invalid();
          const { content, decisionRef, expected, idempotencyKey, scope } = envelope;
          if (decisionRef !== '' || !validKey(idempotencyKey) ||
              !isDeepStrictEqual(scope, page.scope) || !isDeepStrictEqual(expected, { kind: 'creation', aggregateVersion: 0 })) return invalid();
          await validateD1Creation(creation, content, page, undefined, pinReader);
          recheck = async () => {
            await validateD1Creation(creation, content, page, undefined, pinReader);
            if (creation === 'comment' && !await storedComment(content.commentId)) {
              const event = await head({ kind: 'lifecycle-events', objectKind: 'thread', objectId: content.threadId });
              if (event && 'action' in event && event.action === 'archive')
                return Response.json({ code: 'thread_closed' }, { status: 409 });
            }
            return undefined;
          };
          capability = creation === 'annotation' ? 'revise' : 'comment';
        } else if (commentWrite) {
          const [, commentId, kind] = commentWrite;
          const edit = kind === 'revisions';
          if (!envelope || !isDeepStrictEqual(Object.keys(envelope).sort(), edit
            ? ['content', 'decisionRef', 'expected', 'idempotencyKey', 'scope']
            : ['action', 'archiveKind', 'decisionRef', 'expected', 'idempotencyKey', 'objectId', 'objectKind', 'reason', 'scope'])) return invalid();
          if (envelope.decisionRef !== '' || !validKey(envelope.idempotencyKey) || !isDeepStrictEqual(envelope.scope, page.scope)) return invalid();
          // A deletion is final and comes first in the comment's lifecycle; nothing else is admitted here.
          if (edit ? !isRevision(envelope.expected) || envelope.content?.commentId !== commentId
            : envelope.objectKind !== 'comment' || envelope.objectId !== commentId || envelope.action !== 'tombstone' ||
              envelope.archiveKind !== null || envelope.reason !== null ||
              !isDeepStrictEqual(envelope.expected, { kind: 'creation', aggregateVersion: 0 })) return invalid();
          capability = edit ? 'revise' : 'tombstone';
          if (!await capabilities.check(principal, capability, [resource])) return Response.json({ code: 'denied' }, { status: 403 });
          const stored = await storedComment(commentId);
          if (!stored) return commentsMissing();
          if (!edit && (originOf(stored.attribution) === 'ai' || originOf(stored.attribution) === 'ai_approved'))
            noteThreadId = stored.threadId;
          // Only the author edits. The author or a platform administrator deletes: never the page owner as such.
          // The authorship port repeats the deletion rule inside the write transaction.
          const own = stored.author === principal;
          if (!own && (edit || !page.canModerate)) return Response.json({ code: 'not_author' }, { status: 403 });
          if (stored.closed && !(!edit && page.canModerate)) return Response.json({ code: 'thread_closed' }, { status: 409 });
          if (edit) {
            if (envelope.content.threadId !== stored.threadId) return invalid();
            // Order matters: validate the body as sent first (validate-d12.ts
            // stays unchanged), then rewrite only the attribution. A forged
            // approved attribution still fails validation above with 400.
            await validateD1Creation('comment', envelope.content, page, undefined, pinReader);
            if (originOf(stored.attribution) === 'ai') {
              const basis = await approvalBasis(commentId, envelope.expected.revisionHash);
              if (!basis) return Response.json({ code: 'denied' }, { status: 403 });
              if (basis.expectedText === null) return Response.json({ code: 'conflict' }, { status: 409 });
              const text = envelope.content.body.text as string;
              if (hasHiddenChars(text)) return Response.json({ code: 'hidden_characters' }, { status: 400 });
              const sameText = sameCommentText(text, basis.expectedText) &&
                (originOf(basis.expectedAttribution) === 'ai' ||
                  isDeepStrictEqual(basis.expectedAttribution, AI_APPROVED_SAME_TEXT_ATTRIBUTION));
              envelope.content.provenance.attribution = sameText
                ? AI_APPROVED_SAME_TEXT_ATTRIBUTION : AI_APPROVED_NEW_TEXT_ATTRIBUTION;
              bytes = Buffer.from(JSON.stringify(envelope), 'utf8');
              dropLength = true;
            }
          }
          recheck = async () => {
            const fresh = await storedComment(commentId);
            if (!fresh) return commentsMissing();
            if (fresh.closed && !(!edit && page.canModerate))
              return Response.json({ code: 'thread_closed' }, { status: 409 });
            if (edit) {
              // The pass above already rewrote an AI attribution as human-approved, which the
              // validation refuses: validate the words as sent, under the site-session attribution.
              await validateD1Creation('comment',
                { ...envelope.content, provenance: { attribution: ATTRIBUTION } }, page, undefined, pinReader);
              if (originOf(fresh.attribution) === 'ai') {
                const basis = await approvalBasis(commentId, envelope.expected.revisionHash);
                if (!basis) return Response.json({ code: 'denied' }, { status: 403 });
                if (basis.expectedText === null) return Response.json({ code: 'conflict' }, { status: 409 });
                const text = envelope.content.body.text as string;
                if (hasHiddenChars(text)) return Response.json({ code: 'hidden_characters' }, { status: 400 });
                const sameText = sameCommentText(text, basis.expectedText) &&
                  (originOf(basis.expectedAttribution) === 'ai' ||
                    isDeepStrictEqual(basis.expectedAttribution, AI_APPROVED_SAME_TEXT_ATTRIBUTION));
                envelope.content.provenance.attribution = sameText
                  ? AI_APPROVED_SAME_TEXT_ATTRIBUTION : AI_APPROVED_NEW_TEXT_ATTRIBUTION;
                bytes = Buffer.from(JSON.stringify(envelope), 'utf8');
                body = new Uint8Array(bytes);
                dropLength = true;
              }
            }
            return undefined;
          };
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
          // A reopening names its thread only when the page owner does it (the AI path above is the same account).
          if (action === 'restore' && isOwner) noteThreadId = threadId;
          capability = action === 'archive' ? (archiveKind === 'personal' ? 'personal-archive' : 'shared-archive') : 'shared-restore';
        }
        body = new Uint8Array(bytes);
      }
      const write = async () => {
        const refused = await recheck?.();
        if (refused) return refused;
        const headers = new Headers();
        for (const [name, value] of Object.entries(req.headers)) {
          if (value === undefined || (dropLength && name.toLowerCase() === 'content-length')) continue;
          headers.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        const sent = new Request(origin + tail + query, { method: req.method, headers, body });
        return withGrant(capability, (runtime, grant) => runtime.fetch(grant, sent), noteThreadId, reader);
      };
      const settled = capability === 'read' ? await write() : await writeQueue.runSerialized(page.pageId, write);
      return settled ?? Response.json({ code: 'denied' }, { status: 403 });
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
