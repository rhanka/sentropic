import { CanonicalCommandError, isCommandCapability, isResourceRef } from '@sentropic/comments';
import type {
  CanonicalReadSelection,
  CanonicalStoreScope,
  CanonicalPageRequest,
  CanonicalReadPage,
  CanonicalChainRecord,
  LifecycleEventRecord,
  LifecycleObjectKind,
} from '@sentropic/comments';
import type { PgInstalledContext } from '../storage/postgres/installed-contracts.js';
import type { CommentsServiceOptions } from './lifecycle-contracts.js';
import { assertCommentsAuthority, authorizeComments } from './authority.js';
import { chainIdentity, decodeRecord, invalid, sameScope } from './storage-schema.js';
import { readCommentsAuthorityTargets } from './authority-projection.js';
import { commentsRecordResources } from './export-readers.js';
import { readCommentsPgRecord } from './postgres-records.js';
import { commentsPgValue } from './postgres-records.js';
import { canonicalRecordKey } from './storage-schema.js';
import type { CommandCapability, ResourceRef } from '@sentropic/comments';
import { assertCommentsReadAudience } from './read-audience.js';
import { commentsPgQuery, COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES } from './postgres-queries.js';
import { retainedHead } from './lifecycle-io.js';
import { listThreadOrder } from './thread-order.js';
export interface CommentsReadRequest {
  readonly scope: CanonicalStoreScope;
  readonly selection: CanonicalReadSelection;
  readonly page?: CanonicalPageRequest;
}
export interface CommentsTargetsRequest {
  readonly scope: CanonicalStoreScope;
  readonly selection: CanonicalReadSelection;
  readonly capability: CommandCapability;
  readonly hash?: string;
}
export const executeCommentsTargets = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  supplied: unknown,
): Promise<readonly ResourceRef[]> => {
  const request = supplied as CommentsTargetsRequest;
  if (!request || !sameScope(request.scope, context.grant.scope))
    throw new CanonicalCommandError('denied', 'Comments target scope is unavailable');
  if (!isCommandCapability(request.capability)) return invalid('invalid comments target capability');
  const chain = chainIdentity(request.selection).key;
  const metadata = await context.headMetadata(chain);
  if (!metadata) {
    context.replayed();
    return [];
  }
  if (request.hash && !(await commentsPgValue(context, 'record', canonicalRecordKey(chain, request.hash))))
    throw new CanonicalCommandError('not-found', 'Comments reference is unavailable');
  const targets = await readCommentsAuthorityTargets(context, request.selection, request.hash ?? metadata.head);
  await authorizeComments(options, context, request.capability, targets);
  context.replayed();
  return targets;
};
export interface CommentsListByResourceRequest {
  readonly scope: CanonicalStoreScope;
  readonly resource: ResourceRef;
  readonly page?: CanonicalPageRequest;
}
/** Shared archive state of one listed object; personal archives never show here. */
export interface CommentsListedState {
  readonly archived: boolean;
  readonly author?: string;
  readonly createdAt?: number;
  readonly editedAt?: number | null;
}
export interface CommentsListingPage {
  readonly records: readonly CanonicalChainRecord[];
  /** Aligned with `records`, one entry per listed object. */
  readonly states: readonly CommentsListedState[];
  readonly nextCursor: string | null;
}
type ListedHeader = { readonly chainId: string; readonly selection: CanonicalReadSelection; readonly availability: string };
const listingBounds = (page: CanonicalPageRequest | undefined) => {
  const limit = page?.limit ?? 50;
  const cursor = page?.cursor ?? null;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || (cursor !== null && typeof cursor !== 'string'))
    return invalid('invalid comments listing page bounds');
  return { limit, cursor };
};
const listedState = async (context: PgInstalledContext, record: CanonicalChainRecord): Promise<CommentsListedState> => {
  const objectKind: LifecycleObjectKind | null = record.kind === 'annotation-revision' ? 'annotation' : record.kind === 'thread-structure-revision' ? 'thread' : record.kind === 'comment-revision' ? 'comment' : null;
  if (!objectKind) return { archived: false };
  const objectId = record.kind === 'annotation-revision' ? record.annotationId : record.kind === 'thread-structure-revision' ? record.threadId : (record as { commentId: string }).commentId;
  const selection = { kind: 'lifecycle-events' as const, objectKind, objectId };
  let event = await retainedHead<LifecycleEventRecord>(context, selection);
  while (event?.action === 'archive' && event.archiveKind === 'personal' && event.link.previousHash)
    event = (await readCommentsPgRecord(context, selection, event.link.previousHash)) as LifecycleEventRecord | null;
  return { archived: event?.action === 'archive' && event.archiveKind === 'shared' };
};
const readListedChains = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  headers: readonly ListedHeader[],
): Promise<Pick<CommentsListingPage, 'records' | 'states'>> => {
  const records: CanonicalChainRecord[] = [];
  const states: CommentsListedState[] = [];
  for (const header of headers) {
    if (header.availability !== 'available') continue;
    const metadata = await context.headMetadata(header.chainId);
    if (!metadata) continue;
    const targets = await readCommentsAuthorityTargets(context, header.selection, metadata.head);
    try {
      await assertCommentsAuthority(options, context.grant, 'read', targets);
    } catch (error) {
      if (!(error instanceof CanonicalCommandError) || error.code !== 'denied') throw error;
      continue;
    }
    let record: CanonicalChainRecord | null;
    try {
      const head = await context.head(header.chainId);
      record = head ? decodeRecord(head.bytes, head.hash) : null;
      if (record) assertCommentsReadAudience(context.grant.principalId, record);
    } catch (error) {
      if (!(error instanceof CanonicalCommandError) || error.code !== 'denied') throw error;
      continue;
    }
    if (!record) continue;
    context.revalidate(() => assertCommentsAuthority(options, context.grant, 'read', targets));
    records.push(record);
    states.push(await listedState(context, record));
  }
  return { records, states };
};
export const executeCommentsListByResource = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  supplied: unknown,
): Promise<CommentsListingPage> => {
  const request = supplied as CommentsListByResourceRequest;
  if (!request || !sameScope(request.scope, context.grant.scope))
    throw new CanonicalCommandError('denied', 'Comments listing scope is unavailable');
  if (!isResourceRef(request.resource) || !sameScope(request.resource.scope, request.scope))
    throw new CanonicalCommandError('denied', 'Comments listing target is unavailable');
  await authorizeComments(options, context, 'read', [request.resource]);
  const { limit, cursor } = listingBounds(request.page);
  const result = await commentsPgQuery('by-resource')(
    { resource: request.resource },
    { ...context, currentRoot: context.root, cursor, limit, maxEncodedBytes: COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES },
  );
  const listed = await readListedChains(options, context, result.records as readonly ListedHeader[]);
  context.replayed();
  return { ...listed, nextCursor: typeof result.nextCursor === 'string' ? result.nextCursor : null };
};
export interface CommentsListThreadCommentsRequest {
  readonly scope: CanonicalStoreScope;
  readonly threadId: string;
  readonly page?: CanonicalPageRequest;
}
export const executeCommentsListThreadComments = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  supplied: unknown,
): Promise<CommentsListingPage | null> => {
  const request = supplied as CommentsListThreadCommentsRequest;
  if (!request || typeof request.threadId !== 'string' || !request.threadId || !sameScope(request.scope, context.grant.scope))
    throw new CanonicalCommandError('denied', 'Comments listing scope is unavailable');
  const selection: CanonicalReadSelection = { kind: 'thread-structure-revisions', threadId: request.threadId };
  const metadata = await context.headMetadata(chainIdentity(selection).key);
  if (!metadata) {
    context.replayed();
    return null;
  }
  await authorizeComments(options, context, 'read', await readCommentsAuthorityTargets(context, selection, metadata.head));
  const { limit, cursor } = listingBounds(request.page);
  const order = await listThreadOrder(context, request.threadId, limit, cursor);
  const listed = await readListedChains(
    options,
    context,
    order.entries.map((e) => ({ chainId: e.chainId, selection: e.selection, availability: e.availability })),
  );
  const byComment = new Map(order.entries.map((e) => [e.commentId, e]));
  const states = listed.states.map((state, i) => {
    const rec = listed.records[i] as { kind?: string; commentId?: string };
    if (rec?.kind !== 'comment-revision' || typeof rec.commentId !== 'string') return state;
    const ent = byComment.get(rec.commentId);
    if (!ent) return state;
    return { ...state, author: ent.author, createdAt: ent.createdAt, editedAt: ent.editedAt };
  });
  context.replayed();
  return { records: listed.records, states, nextCursor: order.nextCursor };
};
export const executeCommentsRead = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  supplied: unknown,
): Promise<CanonicalChainRecord | CanonicalReadPage | null> => {
  const request = supplied as CommentsReadRequest;
  if (!request || !sameScope(request.scope, context.grant.scope))
    throw new CanonicalCommandError('denied', 'Comments read scope is unavailable');
  const chain = chainIdentity(request.selection).key;
  if (!(await context.available(chain))) throw new CanonicalCommandError('denied', 'Comments content is unavailable');
  const metadata = await context.headMetadata(chain);
  if (!metadata) return null;
  const targets = await readCommentsAuthorityTargets(context, request.selection, metadata.head);
  await authorizeComments(options, context, 'read', targets);
  if (request.page) {
    const page = request.page;
    if (
      !Number.isSafeInteger(page.limit) ||
      page.limit < 1 ||
      page.limit > 100 ||
      (page.cursor !== null && typeof page.cursor !== 'string')
    )
      return invalid('invalid comments page bounds');
    const stored = await context.readPage(chain, page.limit, page.cursor, 1048576);
    const records = stored.records.map((record) => decodeRecord(record.bytes, record.hash));
    for (const record of records) {
      assertCommentsReadAudience(context.grant.principalId, record);
      const direct = await commentsRecordResources(record, (selection, hash) =>
        readCommentsPgRecord(context, selection, hash),
      );
      await authorizeComments(
        options,
        context,
        'read',
        direct.length ? direct : await readCommentsAuthorityTargets(context, request.selection, record.hash),
      );
    }
    context.replayed();
    return { outcome: stored.outcome, records, nextCursor: stored.nextCursor };
  }
  const head = await context.head(chain);
  const record = head ? decodeRecord(head.bytes, head.hash) : null;
  if (record) assertCommentsReadAudience(context.grant.principalId, record);
  context.replayed();
  return record;
};
