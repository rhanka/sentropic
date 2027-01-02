import { encodePin, readPin, type ReviewAnchor } from '../../../core/src/review/anchor.ts';
import type { CommentRevisionRecord, ThreadStructureRevisionRecord } from '@sentropic/comments';
export type ReaderRow = ReviewComment & { reviewAnchor?: ReviewAnchor; threadRegisteredAt?: number } & ReaderOriginMetadata;
export type ReaderPost = CommentLayerCreatePayload & { reviewAnchor?: ReviewAnchor; draftKey?: string };

/** Retry-map key of a dialog or whole-page draft, shared with the capture view that moves it. */
export function createRetryKey(draftKey: string): string {
  return JSON.stringify(['create', draftKey]);
}
/** The account a reader follows: a resynced site account replaces the legacy one read at load. */
export function readerAccount<T>(siteAccount: T | null | undefined, legacyAccount: T | null | undefined): T | null | undefined {
  return siteAccount ?? legacyAccount;
}
/** An absent person keeps the listing and its retry ids; retry ids are forgotten only when a different definite person replaces the definite person at open. */
export function personTransition(person: string | undefined, personAtOpen: string | undefined): { reset: boolean; forgetRetry: boolean } {
  if (!person || person === personAtOpen) return { reset: false, forgetRetry: false };
  return { reset: true, forgetRetry: !!personAtOpen };
}
// Reader-side comments client for a published page (CP3b/CP4).
// `list()` is the production caller of the server assembler: it performs the
// admitted LST1/LST2 GETs (with the x-pages-release header the mount expects)
// and feeds them to fetchThreads, then maps the surviving threads to flat
// ReviewComment rows (D1 + D13). Writes are human-submit only: create is the
// three-post sequence (annotation, thread, comment), reply pins the listing
// heads, and close/reopen drive the thread lifecycle endpoint.
import { get } from 'svelte/store';
import { decodeAnchor, resolveAuthorshipFromFallback, type Comment, type CommentState, type ReviewComment } from '@sentropic/design-system-review-core';
import type { CommentLayerCreatePayload } from '@sentropic/design-system-svelte';
import { assembleThreads, fetchThreads, type AssembledThread, type CommentsHead, type ListingPage, type ListingReader } from '../../../server/comments/assemble.ts';
import { THREADS_BULK_TAIL, projectLifecycle, type BulkCommentsPage, type BulkThreadPage, type LifecyclePage } from '../../../server/comments/bulk-read.ts';
import { approvalOf, originOf, type CommentApproval, type CommentOrigin } from '../../../core/src/review/origin.ts';
import { translate } from './locale.ts';
import type { FollowWrites, ReaderFollowState } from './reader-follow.ts';

type ReaderOriginMetadata = {
  revision?: string;
  origin?: CommentOrigin;
  approval?: CommentApproval | null;
};

export interface CommentsScope { tenantId: string; workspaceId: string }
export interface CommentsResource { scope: CommentsScope; namespace: string; kind: string; id: string }
export interface CommentsContext {
  scope: CommentsScope;
  resource: CommentsResource;
  principal: string;
  /** 16-character mark of the signed-in person, sent on comment requests when known. */
  person?: string;
  /** The signed-in reader's own display name (session account), when known.
   *  Fills the own-author label when /labels omits the own principal, so the
   *  avatar shows the initials of the name instead of the « Moi »/« You »
   *  fallback. An e-mail-shaped value is never used as a name. */
  principalLabel?: string;
  canComment: boolean;
  /** A platform administrator: may delete the comments of others. Absent on older servers. */
  canModerate?: boolean;
  releaseId: string;
  bodyCodec: { format: string; codecId: string; specDigest: string; extensions: readonly string[] };
  attribution: Record<string, unknown>;
  // True when the serving mount admits the thread lifecycle tail (v1 artifact
  // mount); the legacy mount answers 404 there, so the UI must hide
  // Resolve/Reopen for it (PR #53 M3).
  lifecycle: boolean;
  bulkRead?: boolean;
  /** The listener line and the writes mark, for the page owner only. */
  follow?: ReaderFollowState | null;
  writes?: FollowWrites;
}

export class CommentsRequestError extends Error {
  readonly status: number; readonly code?: string;
  constructor(status: number, code?: string) { super(`Comments request failed (${status}).`); this.status = status; this.code = code; }
}

/** Waits before the second and the third try of a request that the comments database refused for a moment. */
const RETRY_AFTER_MS = [500, 1000];
/** The two forms of a 503 of the comments storage: from the canonical router, and from the routes of Pages. */
const refusedByDatabase = async (response: Response) => {
  if (response.status !== 503) return false;
  const error = await response.clone().json().catch(() => null) as { code?: string; cause?: string | null } | null;
  return error?.code === 'incomplete' || (error?.code === 'comments_unavailable' && error.cause === 'unavailable');
};

const CREATION = { kind: 'creation', aggregateVersion: 0 } as const;
// `hash` is the comment's current revision: an edit pins it, so a text changed elsewhere is never overwritten unseen.
type CommentMeta = {
  principal: string; registeredAt: number; editedAt: number | null; hash: string;
  attribution: unknown; headRegisteredAt: number;
};

export interface PreparedCreate {
  kind: 'create';
  person?: string;
  pageId: string;
  releaseId: string;
  scope: CommentsScope;
  resource: CommentsResource;
  annotationId: string;
  threadId: string;
  commentId: string;
  text: string;
  quote?: string;
  annotationBody: string;
  threadBody: string;
  commentTemplate: {
    scope: CommentsScope;
    decisionRef: '';
    expected: typeof CREATION;
    idempotencyKey: string;
    threadId: string;
    commentId: string;
    body: { text: string; codec: CommentsContext['bodyCodec'] };
    provenance: { attribution: Record<string, unknown> };
  };
}

export interface PreparedReply {
  kind: 'reply';
  person?: string;
  pageId: string;
  releaseId: string;
  scope: CommentsScope;
  resource: CommentsResource;
  threadId: string;
  commentId: string;
  text: string;
  commentBody: string;
}

export type PreparedComment = PreparedCreate | PreparedReply;

export interface ReaderComments {
  readonly context: CommentsContext;
  /** `progress` receives the available rows after each bulk resource page. */
  list(awaited?: () => boolean, answered?: () => void, incomplete?: () => void, progress?: (rows: ReaderRow[]) => void): Promise<ReaderRow[]>;
  create(payload: ReaderPost): Promise<ReaderRow | undefined>;
  reply(threadId: string, body: string): Promise<ReaderRow | undefined>;
  prepareCreate(payload: ReaderPost): Promise<PreparedCreate | undefined>;
  prepareReply(threadId: string, body: string): PreparedReply | undefined;
  acceptReceipt(prepared: PreparedComment, body: string, receipt: Record<string, unknown>): ReaderRow | undefined;
  /** New text for one's own comment, with the accepted row. The server refuses anybody but the author. */
  edit(commentId: string, body: string): Promise<ReaderRow | undefined>;
  /** Final deletion of one comment; the replies of its thread stay. */
  remove(commentId: string): Promise<void>;
  setClosed(threadId: string, closed: boolean): Promise<boolean>;
  approve(commentId: string, revision: string, body: string): Promise<ReaderRow | undefined>;
  /** Stops or resumes the sending of the waiting comments to a session. */
  setFollowStopped(stopped: boolean): Promise<void>;
}

export async function fetchCommentsContext(pageId: string, releaseId: string, person?: string, readerId?: string): Promise<CommentsContext> {
  const response = await fetch(`/api/comments/${encodeURIComponent(pageId)}/context`, {
    credentials: 'same-origin', headers: { 'x-pages-release': releaseId, ...(person ? { 'x-pages-person': person } : {}),
      ...(readerId ? { 'x-pages-reader': readerId } : {}) },
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new CommentsRequestError(response.status, error?.code ?? error?.error?.code);
  }
  return await response.json() as CommentsContext;
}

/** A failed context or listing is made once more if the reader still needs it. */
export async function retryCommentRead<T>(read: () => Promise<T>, awaited: () => boolean): Promise<T> {
  try { return await read(); } catch (cause) {
    if (cause instanceof CommentsRequestError && cause.status < 500) throw cause;
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (!awaited()) throw cause;
    return read();
  }
}

export function openReaderComments(pageId: string, releaseId: string, context: CommentsContext & { readerId?: () => string },
  keptDrafts: Map<string, object> = new Map(), timeoutMs = 20_000): ReaderComments {
  const mount = `/api/comments/${encodeURIComponent(pageId)}`;
  const releaseHeaders = { 'x-pages-release': releaseId, ...(context.person ? { 'x-pages-person': context.person } : {}) };
  const resource = context.resource;
  const source = { variant: 'observed', sourceVersion: context.releaseId, evidence: 'reader-consent' } as const;
  // Lifecycle knowledge per thread: the head hash and the closed flag are
  // reconstructed from the server lifecycle chain on every list() (PR #53 B1),
  // so a reload or a second reader sees the same state; our own POST answers
  // refresh the maps for the action just taken.
  const lifecycleHeads = new Map<string, string>();
  const closedThreads = new Map<string, boolean>();
  let unreadLifecycle = new Set<string>();
  let threads = new Map<string, AssembledThread>();
  let comments = new Map<string, CommentMeta>();
  // Labels cache: a failed /labels read keeps the last good names instead of
  // relabelling every author (PR #53 MINOR 5).
  let labelCache: Record<string, string> = {};

  // A refused write is sent again as it was, with its idempotency key: the server records it once.
  async function request(path: string, body?: object): Promise<Response> {
    const readerId = body === undefined ? undefined : context.readerId?.();
    const send = () => fetch(mount + path, {
      credentials: 'same-origin',
      // A silent connection drop must end the send (keeping its retry ids)
      // instead of locking the dialog until a reload loses the text.
      signal: AbortSignal.timeout(timeoutMs),
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...releaseHeaders, ...(body === undefined ? {} : { 'Content-Type': 'application/json',
        ...(readerId ? { 'x-pages-reader': readerId } : {}) }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (body === undefined) return send();
    for (const wait of RETRY_AFTER_MS) {
      const response = await send();
      if (!await refusedByDatabase(response)) return response;
      await new Promise((resolve) => { setTimeout(resolve, wait); });
    }
    return send();
  }

  async function expectOk<T = Record<string, unknown>>(response: Response): Promise<T> {
    if (response.ok) return (response.status === 204 ? {} : await response.json()) as T;
    const error = await response.json().catch(() => null);
    throw new CommentsRequestError(response.status, (error as { code?: string } | null)?.code);
  }

  async function post(tail: string, body: object): Promise<Record<string, unknown>> {
    return expectOk(await request(tail, body));
  }

  const envelope = (kind: string, id: string, content: object) => ({
    scope: context.scope, content, decisionRef: '', expected: CREATION, idempotencyKey: `${kind}:${id}:1`,
  });

  async function sha256(text: string): Promise<string | null> {
    if (typeof crypto === 'undefined' || !crypto.subtle) return null;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  const frameDigest = async (width: number, height: number) =>
    await sha256(JSON.stringify(['pages-frame-v1', pageId, context.releaseId, width, height])) ??
      `pages-frame-v1:${width}x${height}`;

  // Fail-closed lifecycle projection for one thread: page its lifecycle chain
  // to exhaustion, then derive the closed flag and the head hash the next
  // close/reopen must pin its `expected` to. Unknown actions leave the prior
  // state; tombstoned threads read closed.
  async function readLifecycle(threadId: string, answered: () => void, initial?: LifecyclePage): Promise<{ closed: boolean; head: string | null }> {
    let closed = false;
    let head: string | null = null;
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (;;) {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      let state = initial;
      if (!state) {
        const page = await expectOk<ListingPage>(await request(`/threads/${encodeURIComponent(threadId)}/lifecycle?${params}`));
        answered();
        if (!page || !Array.isArray(page.records)) throw new CommentsRequestError(503);
        state = projectLifecycle(page);
      }
      initial = undefined;
      closed = state.closed ?? closed;
      head = state.head ?? head;
      if (typeof state.nextCursor !== 'string' || seen.has(state.nextCursor)) break;
      seen.add(state.nextCursor);
      cursor = state.nextCursor;
    }
    return { closed, head };
  }

  // Two listings can run at once, and the older one end last: what writes pin comes from the last one asked for.
  let lastList = 0;

  async function list(answered: () => void, incomplete: () => void, awaited?: () => boolean,
    progress?: (rows: ReaderRow[]) => void): Promise<ReaderRow[]> {
    const turn = awaited ? ++lastList : lastList;
    const current = () => turn === lastList && (awaited?.() ?? true);
    const commentMeta = new Map<string, CommentMeta>();
    const bulk = new Map<string, BulkThreadPage>();
    const resourceHeads: CommentsHead[] = [];
    const closed = new Map(closedThreads);
    const ctx = { scope: context.scope, pageId, releaseId: context.releaseId };
    const unavailableStates = new Set<string>();
    let useBulk = context.bulkRead === true;
    let partial = false;
    const recoverable = (error: unknown) => !(error instanceof CommentsRequestError) || error.status >= 500;
    const missing = () => { partial = true; return { records: [], nextCursor: null }; };
    const resourceTail = `/threads/by-resource?${new URLSearchParams({ namespace: resource.namespace, kind: resource.kind, id: resource.id })}`;
    const readPage: ListingReader = async (entry, cursor) => {
      const params = new URLSearchParams({ limit: '100' });
      if (cursor) params.set('cursor', cursor);
      if (entry.kind === 'by-resource' && useBulk) {
        const response = await request(THREADS_BULK_TAIL + (cursor ? `?${new URLSearchParams({ cursor })}` : ''));
        if (response.status === 404 && !cursor) useBulk = false;
        else {
          const page = await expectOk<BulkCommentsPage>(response);
          if (!Array.isArray(page.records) || !Array.isArray(page.threads)) throw new CommentsRequestError(503);
          const annotations = page.threads.flatMap(thread => thread.annotation ? [thread.annotation] : []);
          for (const thread of page.threads) bulk.set(thread.threadId, thread);
          answered();
          if (page.threads.some(thread => !thread.comments || !thread.lifecycle)) partial = true;
          const records = [...page.records, ...annotations];
          if (progress && current()) showPage(records, page.threads);
          return { ...page, records };
        }
      }
      if (entry.kind === 'by-thread' && !cursor && useBulk) return bulk.get(entry.threadId)?.comments ?? missing();
      const tail = entry.kind === 'by-resource' ? `${resourceTail}&${params}`
        : `/threads/${encodeURIComponent(entry.threadId)}/comments?${params}`;
      const page = await expectOk<ListingPage>(await request(tail));
      answered();
      return page;
    };
    // The production listing reader: LST1 by-resource, then LST2 by-thread,
    // paged by the assembler itself. Comment head metadata (author, first
    // registration time) is captured from the same LST2 records; a malformed
    // head never breaks the listing, it is skipped (PR #53 MINOR 6).
    const read: ListingReader = async (entry, cursor) => {
      let page: ListingPage;
      try {
        page = await readPage(entry, cursor);
        if (!Array.isArray(page.records)) throw new CommentsRequestError(503);
      } catch (error) {
        if ((entry.kind === 'by-thread' || cursor !== null) && recoverable(error)) return missing();
        throw error;
      }
      if (entry.kind === 'by-thread') captureMeta(page);
      return page;
    };
    function captureMeta(page: ListingPage) {
      for (const [index, record] of page.records.entries()) {
        if (!record || record.kind !== 'comment-revision') continue;
        const registration = record.provenance?.registration;
        if (!registration || typeof registration !== 'object') continue;
        const { principal, registeredAt } = registration as { principal?: unknown; registeredAt?: unknown };
        if (typeof principal !== 'string' || principal.length === 0) continue;
        if (typeof registeredAt !== 'number' || !Number.isFinite(registeredAt)) continue;
        // The head record of an edited comment carries the edit's own date and principal: the listing
        // state names the author and the date of the first text.
        const state = page.states?.[index];
        commentMeta.set(record.commentId, { principal: state?.author ?? principal, registeredAt: state?.createdAt ?? registeredAt,
          editedAt: state?.editedAt ?? null, hash: record.hash,
          attribution: record.provenance?.attribution, headRegisteredAt: registeredAt });
      }
    }
    function publish(assembled: AssembledThread[], replace: boolean) {
      if (replace) {
        threads = new Map();
        comments = new Map();
        unreadLifecycle = new Set();
      }
      for (const thread of assembled) {
        threads.set(thread.threadId, thread);
        for (const row of thread.rows) {
          const meta = commentMeta.get(row.commentId);
          if (meta) comments.set(row.commentId, meta);
        }
      }
    }
    function rememberLifecycle(threadId: string, state: { closed: boolean; head: string | null }) {
      closed.set(threadId, state.closed);
      if (!current()) return;
      unreadLifecycle.delete(threadId);
      closedThreads.set(threadId, state.closed);
      if (state.head !== null) lifecycleHeads.set(threadId, state.head);
      else lifecycleHeads.delete(threadId);
    }
    function showPage(records: readonly CommentsHead[], children: BulkThreadPage[]) {
      resourceHeads.push(...records.filter(record => record?.kind !== 'comment-revision'));
      for (const { threadId, comments: page, lifecycle } of children) {
        if (page && Array.isArray(page.records)) captureMeta(page);
        if (lifecycle && lifecycle.nextCursor === null) {
          rememberLifecycle(threadId, { closed: lifecycle.closed ?? false, head: lifecycle.head });
        } else {
          unreadLifecycle.add(threadId);
        }
      }
      const heads = [...bulk.values()].flatMap(thread => thread.comments?.records ?? []);
      const assembled = assembleThreads([...resourceHeads, ...heads], ctx);
      publish(assembled, false);
      progress?.(rowsFor(assembled, commentMeta, closed));
    }
    const assembled = await fetchThreads(read, ctx);
    // Complete lifecycle chains that did not fit in the bulk page, or read them
    // individually when the server did not advertise bulk reads.
    for (let i = 0; i < assembled.length; i += 8) {
      const states = await Promise.all(assembled.slice(i, i + 8).map(async ({ threadId }) => {
        const initial = bulk.get(threadId)?.lifecycle;
        try {
          if (useBulk && !initial) throw new CommentsRequestError(503);
          return { threadId, state: await readLifecycle(threadId, answered, initial ?? undefined) };
        } catch (error) {
          if (!recoverable(error)) throw error;
          partial = true;
          unavailableStates.add(threadId);
          return { threadId, state: null };
        }
      }));
      for (const { threadId, state } of states) if (state) rememberLifecycle(threadId, state);
    }
    // labels read: once per list(), for the distinct principals of the rows.
    const principals = [...new Set([...commentMeta.values()].map((meta) => meta.principal).filter((p) => p.length > 0))];
    if (principals.length) {
      const query = principals.map((principal) => `principal=${encodeURIComponent(principal)}`).join('&');
      const response = await request(`/labels?${query}`).catch(() => null);
      if (response?.ok) {
        labelCache = { ...labelCache, ...(await response.json() as Record<string, string>) };
        answered();
      }
      if (!response || response.status >= 500) partial = true;
    }
    const rows = rowsFor(assembled, commentMeta, closed);
    if (partial && !rows.length) throw new CommentsRequestError(503);
    if (current()) {
      publish(assembled, !partial);
      for (const threadId of unavailableStates) unreadLifecycle.add(threadId);
    }
    if (partial) incomplete();
    return rows;
  }

  function listAgain(awaited = () => true, answered = () => {}, incomplete = () => {},
    progress?: (rows: ReaderRow[]) => void): Promise<ReaderRow[]> {
    let attempt = 0;
    return retryCommentRead(() => {
      const mine = ++attempt;
      // A failed attempt leaves calls behind: their answers say nothing about the next one.
      return list(() => { if (mine === attempt) answered(); }, incomplete, awaited, progress);
    }, awaited);
  }

  function rowsFor(assembled: AssembledThread[], commentMeta: Map<string,CommentMeta>, states = closedThreads) {
    const labels = labelCache;
    const selfName = context.principalLabel?.trim();
    const ownFallback = selfName && !selfName.includes('@') ? selfName : get(translate)('Moi', 'You');
    const unknownLabel = get(translate)('Ancien participant', 'Former participant');
    const rows: ReaderRow[] = [];
    for (const thread of assembled) {
      const state: CommentState = states.get(thread.threadId) === true ? 'closed' : 'open';
      for (const row of thread.rows) {
        const meta = commentMeta.get(row.commentId);
        if (!meta) continue;
        let createdAt: string;
        let updatedAt: string | undefined;
        let headAt: string;
        try {
          createdAt = new Date(meta.registeredAt).toISOString();
          if (meta.editedAt !== null) updatedAt = new Date(meta.editedAt).toISOString();
          headAt = new Date(meta.headRegisteredAt).toISOString();
        } catch {
          continue;
        }
        const wire: Comment = {
          id: row.commentId,
          tenant: { workspaceId: context.scope.workspaceId, tenantId: context.scope.tenantId },
          target: { kind: 'artifact', id: pageId, sectionKey: row.sectionKey },
          threadId: row.threadId,
          author: { id: meta.principal, kind: 'human' },
          state,
          body: row.text,
          createdAt,
          ...(updatedAt && { updatedAt }),
        };
        rows.push({
          ...wire,
          revision: meta.hash,
          origin: originOf(meta.attribution),
          approval: approvalOf(meta.attribution, meta.principal, headAt),
          ...(thread.registeredAt !== undefined && { threadRegisteredAt: thread.registeredAt }),
          ...(thread.reviewAnchor ? { reviewAnchor: thread.reviewAnchor } : {}),
          authorship: resolveAuthorshipFromFallback(wire, {
            resolveHumanActor: (principal) => {
              const named = labels[principal];
              const own = principal === context.principal;
              return {
                actorId: principal,
                kind: 'human',
                // Own name from the session when /labels omits the own
                // principal (or names it by an e-mail, never shown).
                displayLabel: named && !(own && named.includes('@')) ? named
                  : own ? ownFallback : unknownLabel,
                color: '#64748b',
              };
            },
          }),
        });
      }
    }
    return rows;
  }

  // The mount refuses bodies over 8192 UTF-8 bytes with 400; fail fast with a
  // precise error so the reader keeps their draft and learns the real limit
  // (PR #53 MINOR 1). The 413 path stays for the 64 KiB whole-envelope bound.
  function checkBodySize(body: string): void {
    if (new TextEncoder().encode(body).length > 8192) throw new CommentsRequestError(400, 'body_too_large');
  }

  // What a draft sends is kept until a definitive answer, with the content
  // of its first request. When the connection is lost, the comment may be
  // recorded or not: posted again with identical content, the same draft
  // replays its ids and the server records it once. When the content has
  // changed (new version, new frame size, moved block, edited text), the
  // server would refuse those ids as a conflict, so the listing decides
  // first: a kept commentId already there reads as sent, an absent one is
  // posted with fresh ids, and an unreadable listing sends nothing, keeps
  // the entry (`keepRetry`) and surfaces the ordinary failure message.
  // The map belongs to the Reader, not to this client, so a lost answer
  // followed by a republication stays covered.
  const drafts = keptDrafts;
  type KeptCreate = { annotationId: string; threadId: string; commentId: string; width: number; height: number; content?: string };
  type KeptReply = { commentId: string; content: string };
  async function once<T>(draft: string, send: () => Promise<T>): Promise<T> {
    try {
      const result = await send();
      drafts.delete(draft);
      return result;
    } catch (error) {
      if ((error as { keepRetry?: boolean })?.keepRetry) throw error;
      if (error instanceof CommentsRequestError && error.status < 500) drafts.delete(draft);
      throw error;
    }
  }

  async function landedRow(commentId: string): Promise<ReaderRow | undefined> {
    try {
      let partial = false;
      const rows = await list(() => {}, () => { partial = true; });
      if (partial && !rows.some(row => row.id === commentId)) throw new CommentsRequestError(503);
      return rows.find(row => row.id === commentId);
    } catch (cause) {
      const failure = cause instanceof Error ? cause : new CommentsRequestError(503);
      Object.assign(failure, { keepRetry: true });
      throw failure;
    }
  }

  // Fallback retry identity for payloads that carry no draft key (the legacy
  // capture): version and frame size are stripped so a republication or a
  // rotation still finds the kept entry; the stored content fingerprint
  // then decides between replay and the listing check above.
  function stableCreateDraft(payload: ReaderPost): string {
    let sectionKey: unknown = payload.sectionKey;
    try {
      const decoded = decodeAnchor(payload.sectionKey);
      if (decoded?.t === 'element') sectionKey = ['element', decoded.sel, decoded.aid ?? null];
    } catch { /* Keep the raw key for a form the codec does not read. */ }
    const anchor = payload.reviewAnchor
      ? { ...payload.reviewAnchor, context: { ...payload.reviewAnchor.context, version: '', width: 0, height: 0 } } : undefined;
    return JSON.stringify(['create-fallback', sectionKey, anchor]);
  }

  // Use only a committed, matching revision. Old servers without the full
  // receipt fall back to the ordinary list, never a second creation.
  async function commit(thread: AssembledThread, content: {commentId:string;body:{text:string}}) {
    const saved = await post('/',envelope('comment',content.commentId,content));
    return appendReceipt(thread, content, saved as unknown as CommentRevisionRecord);
  }

  function appendReceipt(thread: AssembledThread, content: {commentId:string;body:{text:string}}, saved: CommentRevisionRecord) {
    const registration = saved?.provenance?.registration;
    if (saved?.kind !== 'comment-revision' || saved.commentId !== content.commentId ||
        saved.threadId !== thread.threadId || saved.body?.text !== content.body.text || saved.parentCommentId !== null ||
        saved.link?.sequence !== 1 || saved.link?.previousHash !== null ||
        saved.body?.codec?.format !== context.bodyCodec.format || saved.body?.codec?.codecId !== context.bodyCodec.codecId ||
        saved.body?.codec?.specDigest !== context.bodyCodec.specDigest ||
        JSON.stringify(saved.body?.codec?.extensions) !== JSON.stringify(context.bodyCodec.extensions) ||
        saved.scope?.tenantId !== context.scope.tenantId || saved.scope.workspaceId !== context.scope.workspaceId ||
        !thread.structureHash || !thread.annotationHash || saved.structureRevision?.id !== thread.threadId ||
        saved.structureRevision.hash !== thread.structureHash || saved.annotationPin?.annotationId !== thread.annotationId ||
        saved.annotationPin.revisionHash !== thread.annotationHash || typeof saved.hash !== 'string' || !saved.hash ||
        registration?.principal !== context.principal || !Number.isFinite(registration.registeredAt)) return;
    const row = {commentId:saved.commentId,threadId:saved.threadId,parentCommentId:saved.parentCommentId,
      sectionKey:thread.sectionKey,text:saved.body.text,annotationHash:thread.annotationHash,structureHash:thread.structureHash};
    const meta = {principal:registration.principal,registeredAt:registration.registeredAt,editedAt:null,hash:saved.hash,
      attribution:saved.provenance.attribution,headRegisteredAt:registration.registeredAt};
    const [result] = rowsFor([{...thread,rows:[row]}],new Map([[row.commentId,meta]]));
    if (!result) return;
    // An older listing must not discard the new reply and edit pins.
    lastList++;
    comments.set(row.commentId,meta);
    const previous = threads.get(thread.threadId)?.rows ?? [];
    threads.set(thread.threadId,{...thread,rows:[...previous.filter(r=>r.commentId!==row.commentId),row]});
    return result;
  }

  function acceptReceipt(prepared: PreparedComment, body: string, receipt: Record<string, unknown>) {
    if (prepared.releaseId !== releaseId || prepared.person !== context.person) return;
    const { content } = JSON.parse(body);
    let thread = threads.get(prepared.threadId);
    if (prepared.kind === 'create' && !thread) {
      const visual = JSON.parse(prepared.annotationBody).content.visualAnchors[0];
      thread = {
        threadId: prepared.threadId, annotationId: prepared.annotationId, sectionKey: visual.anchor.surfaceKey,
        releaseId: context.releaseId, rows: [], reviewAnchor: readPin(visual.shapeId, context.releaseId),
        annotationHash: content.annotationPin.revisionHash, structureHash: content.structureRevision.hash,
      };
    }
    if (thread) return appendReceipt(thread, content, receipt as unknown as CommentRevisionRecord);
  }

  async function create(payload: ReaderPost, draft: string) {
    const buildAnnotation = async ({ annotationId, width, height }: KeptCreate) => ({
      annotationId,
      primary: { resource, source },
      secondary: [],
      visualAnchors: [{
        anchor: { kind: 'ui', resource, source, surfaceKey: payload.sectionKey, renderVersion: context.releaseId },
        frame: { width, height, digest: await frameDigest(width, height) },
        shape: { kind: 'box', x: 0, y: 0, width, height },
        shapeId: payload.reviewAnchor ? encodePin(payload.reviewAnchor) : 'pick',
      }],
      body: { text: 'pin', codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    });
    let entry = drafts.get(draft) as KeptCreate | undefined;
    if (entry && entry.content !== JSON.stringify([await buildAnnotation(entry), payload.body])) {
      const landed = await landedRow(entry.commentId);
      if (landed?.body === payload.body) return landed;
      entry = undefined;
    }
    checkBodySize(payload.body);
    entry ??= {
      annotationId: crypto.randomUUID(), threadId: crypto.randomUUID(), commentId: crypto.randomUUID(),
      width: Math.max(1, payload.reviewAnchor?.context.width ?? Math.floor(window.innerWidth)), height: Math.max(1, payload.reviewAnchor?.context.height ?? Math.floor(window.innerHeight)),
    };
    const { annotationId, threadId, commentId } = entry;
    const annotation = await buildAnnotation(entry);
    entry.content = JSON.stringify([annotation, payload.body]);
    drafts.set(draft, entry);
    const annotationRecord = await post('/annotations', envelope('annotation', annotationId, annotation));
    const thread = {
      threadId, trigger: 'initial-registration', primary: { resource, source }, annotationId,
      provenance: { attribution: context.attribution },
    };
    const threadRecord = await post('/threads', envelope('thread', threadId, thread));
    const registration = (threadRecord as Partial<ThreadStructureRevisionRecord>).provenance?.registration;
    const comment = {
      threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: String(threadRecord.hash ?? '') },
      annotationPin: { annotationId, revisionHash: String(annotationRecord.hash ?? '') },
      body: { text: payload.body, codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    return commit({threadId,annotationId,sectionKey:payload.sectionKey,releaseId:context.releaseId,rows:[],
      registeredAt: registration?.registeredAt,
      annotationHash:comment.annotationPin.revisionHash,structureHash:comment.structureRevision.hash,
      reviewAnchor:payload.reviewAnchor},comment);
  }

  async function reply(threadId: string, body: string, draft: string) {
    const thread = threads.get(threadId);
    if (!thread) {
      const failure = new CommentsRequestError(404, 'not_found');
      Object.assign(failure, { keepRetry: true });
      throw failure;
    }
    const build = (commentId: string) => ({
      threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: thread.structureHash },
      annotationPin: { annotationId: thread.annotationId, revisionHash: thread.annotationHash },
      body: { text: body, codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    });
    let entry = drafts.get(draft) as KeptReply | undefined;
    if (entry && entry.content !== JSON.stringify(build(entry.commentId))) {
      const landed = await landedRow(entry.commentId);
      if (landed?.body === body) return landed;
      entry = undefined;
    }
    checkBodySize(body);
    entry ??= { commentId: crypto.randomUUID(), content: '' };
    const comment = build(entry.commentId);
    entry.content = JSON.stringify(comment);
    drafts.set(draft, entry);
    return commit(thread,comment);
  }

  async function edit(commentId: string, body: string): Promise<ReaderRow | undefined> {
    checkBodySize(body);
    const meta = comments.get(commentId);
    const thread = [...threads.values()].find(({ rows }) => rows.some((row) => row.commentId === commentId));
    const row = thread?.rows.find((entry) => entry.commentId === commentId);
    if (!meta || !thread || !row) throw new CommentsRequestError(404, 'not_found');
    if (row.text === body) return rowsFor([thread], new Map([[commentId, meta]]))[0];
    const saved = await post(`/${encodeURIComponent(commentId)}/revisions`, {
      scope: context.scope, decisionRef: '', expected: { kind: 'revision', revisionHash: meta.hash },
      // The same text on the same revision replays; another text is another command.
      idempotencyKey: `edit:${commentId}:${meta.hash}:${await sha256(body) ?? crypto.randomUUID()}`,
      content: {
        threadId: thread.threadId, commentId, parentCommentId: null,
        structureRevision: { id: thread.threadId, hash: thread.structureHash },
        annotationPin: { annotationId: thread.annotationId, revisionHash: thread.annotationHash },
        body: { text: body, codec: context.bodyCodec },
        provenance: { attribution: context.attribution },
      },
    });
    if (typeof saved?.hash !== 'string' || !saved.hash) return;
    return applyRevision(threads.get(thread.threadId) ?? thread, meta, commentId, body, saved);
  }

  function applyRevision(thread: AssembledThread, meta: CommentMeta, commentId: string, body: string, saved: Record<string, unknown>) {
    const provenance = saved?.provenance as { attribution?: unknown; registration?: { registeredAt?: unknown } } | undefined;
    const registeredAt = provenance?.registration?.registeredAt;
    const headRegisteredAt = typeof registeredAt === 'number' && Number.isFinite(registeredAt) ? registeredAt : undefined;
    const nextMeta: CommentMeta = {
      ...meta,
      editedAt: headRegisteredAt ?? Date.now(),
      headRegisteredAt: headRegisteredAt ?? meta.headRegisteredAt,
      attribution: provenance?.attribution ?? meta.attribution,
      ...(typeof saved?.hash === 'string' && saved.hash ? { hash: saved.hash } : {}),
    };
    lastList++;
    comments.set(commentId, nextMeta);
    const nextThread = { ...thread, rows: thread.rows.map((entry) => entry.commentId === commentId ? { ...entry, text: body } : entry) };
    threads.set(thread.threadId, nextThread);
    const [result] = rowsFor([nextThread], new Map([[commentId, nextMeta]]));
    return result;
  }

  async function remove(commentId: string): Promise<void> {
    await post(`/${encodeURIComponent(commentId)}/lifecycle`, {
      scope: context.scope, objectKind: 'comment', objectId: commentId, action: 'tombstone', archiveKind: null,
      reason: null, decisionRef: '', idempotencyKey: `delete:${commentId}`, expected: CREATION,
    });
    lastList++;
    comments.delete(commentId);
    for (const [id, thread] of threads) {
      if (thread.rows.some((row) => row.commentId === commentId))
        threads.set(id, { ...thread, rows: thread.rows.filter((row) => row.commentId !== commentId) });
    }
  }

  // The site revision route records an unchanged AI revision as an approval.
  // Keep the server contract here and send the site's ordinary attribution.
  async function approve(commentId: string, revision: string, body: string): Promise<ReaderRow | undefined> {
    const meta = comments.get(commentId);
    const thread = [...threads.values()].find(({ rows }) => rows.some(row => row.commentId === commentId));
    const row = thread?.rows.find(entry => entry.commentId === commentId);
    if (!meta || !thread || !row || meta.hash !== revision || row.text !== body) {
      throw new CommentsRequestError(409, 'conflict');
    }
    if (!context.canComment || meta.principal !== context.principal || originOf(meta.attribution) !== 'ai') {
      throw new CommentsRequestError(403, 'denied');
    }
    if (closedThreads.get(thread.threadId)) throw new CommentsRequestError(409, 'thread_closed');
    checkBodySize(body);
    const saved = await post(`/${encodeURIComponent(commentId)}/revisions`, {
      scope: context.scope, decisionRef: '', expected: { kind: 'revision', revisionHash: revision },
      idempotencyKey: `approve:${commentId}:${revision}`,
      content: {
        commentId, threadId: thread.threadId, parentCommentId: null,
        structureRevision: { id: thread.threadId, hash: thread.structureHash },
        annotationPin: { annotationId: thread.annotationId, revisionHash: thread.annotationHash },
        body: { text: body, codec: context.bodyCodec },
        provenance: { attribution: context.attribution },
      },
    });
    return applyRevision(thread, meta, commentId, body, saved);
  }

  async function setFollowStopped(stopped: boolean): Promise<void> {
    await post('/follow', { stopped });
  }

  async function setClosed(threadId: string, closed: boolean): Promise<boolean> {
    if (unreadLifecycle.has(threadId)) throw new CommentsRequestError(503);
    const action = closed ? 'archive' : 'restore';
    const head = lifecycleHeads.get(threadId);
    const body = {
      scope: context.scope,
      objectKind: 'thread',
      objectId: threadId,
      action,
      archiveKind: closed ? 'shared' : null,
      reason: null,
      decisionRef: '',
      // Keyed by the pinned head: a retry on the same head replays idempotently
      // instead of conflicting, while a later head mints a fresh key
      // (PR #53 MINOR 7).
      idempotencyKey: `${action}:${threadId}:${head ?? 'creation'}`,
      expected: head ? { kind: 'revision', revisionHash: head } : CREATION,
    };
    const event = await post(`/threads/${encodeURIComponent(threadId)}/lifecycle`, body);
    if (typeof event?.hash !== 'string' || !event.hash) return false;
    lastList++;
    lifecycleHeads.set(threadId, event.hash);
    closedThreads.set(threadId, closed);
    return true;
  }

  const createDraft = (payload: ReaderPost) => payload.draftKey ? createRetryKey(payload.draftKey) : stableCreateDraft(payload);
  const replyDraft = (threadId: string) => JSON.stringify(['reply', threadId]);

  async function prepareCreate(payload: ReaderPost): Promise<PreparedCreate | undefined> {
    if (drafts.has(createDraft(payload))) return;
    checkBodySize(payload.body);
    const annotationId = crypto.randomUUID();
    const threadId = crypto.randomUUID();
    const commentId = crypto.randomUUID();
    const width = Math.max(1, payload.reviewAnchor?.context.width ?? (typeof window === 'undefined' ? 1 : Math.floor(window.innerWidth)));
    const height = Math.max(1, payload.reviewAnchor?.context.height ?? (typeof window === 'undefined' ? 1 : Math.floor(window.innerHeight)));
    const annotation = {
      annotationId,
      primary: { resource, source },
      secondary: [],
      visualAnchors: [{
        anchor: { kind: 'ui', resource, source, surfaceKey: payload.sectionKey, renderVersion: context.releaseId },
        frame: { width, height, digest: await frameDigest(width, height) },
        shape: { kind: 'box', x: 0, y: 0, width, height },
        shapeId: payload.reviewAnchor ? encodePin(payload.reviewAnchor) : 'pick',
      }],
      body: { text: 'pin', codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    const thread = {
      threadId, trigger: 'initial-registration', primary: { resource, source }, annotationId,
      provenance: { attribution: context.attribution },
    };
    return {
      kind: 'create', person: context.person, pageId, releaseId, scope: context.scope, resource, annotationId, threadId, commentId,
      text: payload.body, ...(payload.reviewAnchor?.quote ? { quote: payload.reviewAnchor.quote } : {}),
      annotationBody: JSON.stringify(envelope('annotation', annotationId, annotation)),
      threadBody: JSON.stringify(envelope('thread', threadId, thread)),
      commentTemplate: {
        scope: context.scope, decisionRef: '', expected: CREATION, idempotencyKey: `comment:${commentId}:1`,
        threadId, commentId, body: { text: payload.body, codec: context.bodyCodec },
        provenance: { attribution: context.attribution },
      },
    };
  }

  function prepareReply(threadId: string, body: string): PreparedReply | undefined {
    if (drafts.has(replyDraft(threadId))) return;
    const thread = threads.get(threadId);
    if (!thread) throw new CommentsRequestError(404, 'not_found');
    checkBodySize(body);
    const commentId = crypto.randomUUID();
    const comment = {
      threadId, commentId, parentCommentId: null,
      structureRevision: { id: threadId, hash: thread.structureHash },
      annotationPin: { annotationId: thread.annotationId, revisionHash: thread.annotationHash },
      body: { text: body, codec: context.bodyCodec },
      provenance: { attribution: context.attribution },
    };
    return {
      kind: 'reply', person: context.person, pageId, releaseId, scope: context.scope, resource, threadId, commentId, text: body,
      commentBody: JSON.stringify(envelope('comment', commentId, comment)),
    };
  }

  return {
    approve,
    context, list: listAgain, edit, remove, setClosed, setFollowStopped, prepareCreate, prepareReply, acceptReceipt,
    create: (payload) => {
      const draft = createDraft(payload);
      return once(draft, () => create(payload, draft));
    },
    reply: (threadId, body) => {
      const draft = replyDraft(threadId);
      // Check the thread before once(): without a known thread no request
      // is made, so the kept ids must survive for the next press instead
      // of being dropped with a synthetic 404.
      if (!threads.get(threadId)) return Promise.reject(new CommentsRequestError(404, 'not_found'));
      return once(draft, () => reply(threadId, body, draft));
    },
  };
}
