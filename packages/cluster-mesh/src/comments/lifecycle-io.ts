import { CanonicalCommandError, canonicalJson, createOperationAuditEvent } from '@sentropic/comments';
import type {
  ArchiveKind,
  CanonicalChainRecord,
  CanonicalReadSelection,
  CanonicalLifecycleRequest,
  AnnotationRevisionRecord,
  ThreadStructureRevisionRecord,
  CommentRevisionRecord,
  LifecycleEventRecord,
  OperationAuditEventRecord,
} from '@sentropic/comments';
import type { PgInstalledContext } from '../storage/postgres/installed-contracts.js';
import { emptyEffects } from '../storage/staged-preparation.js';
import type { CommentsServiceOptions, CommentsLifecycleControl } from './lifecycle-contracts.js';
import { lifecycleControlKey } from './lifecycle-contracts.js';
import { chainIdentity, decodeRecord, invalid } from './storage-schema.js';
import { installedLifecycleStore } from './installed-store.js';
import { readCommentsPgRecord } from './postgres-records.js';
export const retainedHead = async <T extends CanonicalChainRecord>(
  context: PgInstalledContext,
  selection: CanonicalReadSelection,
): Promise<T | null> => {
  const found = await context.head(chainIdentity(selection).key);
  return found ? (decodeRecord(found.bytes, found.hash) as T) : null;
};
// A personal archive never hides a shared one, but the chain of them is
// history a caller could lengthen: the walk is bounded and a longer chain
// returns null, which every caller fails closed on.
export const PERSONAL_ARCHIVE_WALK_LIMIT = 8;
// The archive a restore would really undo: the one beneath any consecutive
// personal archives on top of the head. A shared archive down there reopens
// the shared listing, whoever archived it; `null` means the walk hit its
// bound (or a missing record) and the answer must fail closed.
export const underlyingArchive = async (
  context: PgInstalledContext,
  selection: CanonicalReadSelection,
  head: LifecycleEventRecord | null,
): Promise<{ archiveKind: ArchiveKind | null; archivedBy: string | null } | null> => {
  let event = head;
  let walked = 0;
  while (event?.action === 'archive' && event.archiveKind === 'personal') {
    if (!event.link.previousHash) break;
    walked += 1;
    if (walked >= PERSONAL_ARCHIVE_WALK_LIMIT) return null;
    const previous = (await readCommentsPgRecord(context, selection, event.link.previousHash)) as LifecycleEventRecord | null;
    if (!previous) return null;
    event = previous;
  }
  if (event && event.action === 'archive') return { archiveKind: event.archiveKind, archivedBy: event.actor.principal };
  return { archiveKind: null, archivedBy: null };
};
export const objectSelection = (
  request: Pick<CanonicalLifecycleRequest, 'objectKind' | 'objectId'>,
): CanonicalReadSelection => {
  if (request.objectKind === 'annotation') return { kind: 'annotation-revisions', annotationId: request.objectId };
  if (request.objectKind === 'thread') return { kind: 'thread-structure-revisions', threadId: request.objectId };
  if (request.objectKind === 'comment') return { kind: 'comment-revisions', commentId: request.objectId };
  return invalid('invalid lifecycle object kind');
};
export const lifecycleResources = async (context: PgInstalledContext, request: CanonicalLifecycleRequest) => {
  const record = await retainedHead<AnnotationRevisionRecord | ThreadStructureRevisionRecord | CommentRevisionRecord>(
    context,
    objectSelection(request),
  );
  if (!record) throw new CanonicalCommandError('not-found', 'Comments object is absent');
  if (record.kind === 'annotation-revision')
    return [record.primary, ...record.secondary].map((target) => target.resource);
  if (record.kind === 'thread-structure-revision') return [record.primary.resource];
  const thread = await retainedHead<ThreadStructureRevisionRecord>(context, {
    kind: 'thread-structure-revisions',
    threadId: record.threadId,
  });
  if (!thread) return invalid('comment thread is missing');
  return [thread.primary.resource];
};
export const readLifecycleControl = async (context: PgInstalledContext, target: string) => {
  const stored = await context.aggregate(lifecycleControlKey(target));
  return {
    version: stored?.version ?? 0,
    value: stored ? (JSON.parse(stored.value.data) as CommentsLifecycleControl) : null,
  };
};
export const writeLifecycleControl = async (
  context: PgInstalledContext,
  target: string,
  version: number,
  value: CommentsLifecycleControl,
): Promise<void> => {
  const key = lifecycleControlKey(target);
  await context.apply({
    ...emptyEffects(),
    guards: version ? [{ kind: 'aggregate-version', key, version }] : [],
    updates: [{ key, version: version + 1, value: { format: 'utf8', data: canonicalJson(value) } }],
  });
};
export const appendLifecycleAudit = async (
  context: PgInstalledContext,
  options: CommentsServiceOptions,
  target: string,
  request: CanonicalLifecycleRequest,
): Promise<void> => {
  const subjectId = JSON.stringify(['comments-object', request.objectKind, request.objectId]);
  const selection = { kind: 'operation-audit-events' as const, subject: 'archive' as const, subjectId };
  const previous = await retainedHead<OperationAuditEventRecord>(context, selection);
  const record = createOperationAuditEvent(
    previous ? [previous] : [],
    {
      scope: request.scope,
      subject: selection.subject,
      subjectId,
      operation: request.action,
      principal: context.grant.principalId,
      audience: [context.grant.principalId],
      detail: null,
    },
    options.capacity,
  );
  await installedLifecycleStore(context).appendOperationAuditEvent(
    request.scope,
    selection.subject,
    subjectId,
    record,
    previous ? { kind: 'revision', revisionHash: previous.hash } : { kind: 'creation', aggregateVersion: 0 },
  );
  await context.apply({
    ...emptyEffects(),
    relationships: [{ kind: 'add', relation: 'coverage-parent-v1', from: target, to: chainIdentity(selection).key }],
  });
};
