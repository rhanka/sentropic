import { CanonicalCommandError } from '@sentropic/comments';
import type { CanonicalLifecycleRequest, CanonicalReadSelection, ArchiveKind, LifecycleEventRecord, ResourceRef } from '@sentropic/comments';
import type { PgInstalledContext } from '../storage/postgres/installed-contracts.js';
import type { CommentsServiceOptions } from './lifecycle-contracts.js';
import { objectSelection } from './lifecycle-io.js';
import { chainIdentity, decodeRecord } from './storage-schema.js';
// The principal who registered the first revision of one object's content chain.
const firstRegistrant = async (context: PgInstalledContext, selection: CanonicalReadSelection): Promise<string | null> => {
  const page = await context.readPage(chainIdentity(selection).key, 1, null, 1048576);
  const stored = page.outcome === 'page' ? page.records[0] : undefined;
  const first = stored ? decodeRecord(stored.bytes, stored.hash) : null;
  return first && 'provenance' in first ? first.provenance.registration.principal : null;
};
// The archive a restore would undo: its kind and the principal who set it. A
// personal archive carries no shared state, so restoring it never reopens the
// shared listing; a shared one does, whoever archived it.
const headArchive = (head: LifecycleEventRecord | null): { archiveKind: ArchiveKind | null; archivedBy: string | null } =>
  head?.action === 'archive' ? { archiveKind: head.archiveKind, archivedBy: head.actor.principal } : { archiveKind: null, archivedBy: null };
// Without an authorship port nothing changes. With one, archive, restore and
// tombstone pass it the first registrant; a refusal or a missing author is denied.
export const authorizeCommentsLifecycleAuthorship = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  request: CanonicalLifecycleRequest,
  targets: readonly ResourceRef[],
  head: LifecycleEventRecord | null,
): Promise<void> => {
  const port = options.authorship;
  if (!port || (request.action !== 'archive' && request.action !== 'restore' && request.action !== 'tombstone')) return;
  const author = await firstRegistrant(context, objectSelection(request));
  const undo = request.action === 'restore' ? headArchive(head) : null;
  const check = async () => {
    const granted =
      author !== null &&
      (await port.check({
        principal: context.grant.principalId,
        author,
        objectKind: request.objectKind,
        objectId: request.objectId,
        action: request.action as 'archive' | 'restore' | 'tombstone',
        archiveKind: undo ? undo.archiveKind : (request.archiveKind ?? null),
        ...(undo ? { archivedBy: undo.archivedBy } : {}),
        targets,
      }));
    if (granted !== true) throw new CanonicalCommandError('denied', 'Comments authorship is not granted');
  };
  await check();
  context.revalidate(check);
};
