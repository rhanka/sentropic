import { CanonicalCommandError } from '@sentropic/comments';
import type { CanonicalLifecycleRequest, CanonicalReadSelection, ResourceRef } from '@sentropic/comments';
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
// Without an authorship port nothing changes. With one, archive, restore and
// tombstone pass it the first registrant; a refusal or a missing author is denied.
export const authorizeCommentsLifecycleAuthorship = async (
  options: CommentsServiceOptions,
  context: PgInstalledContext,
  request: CanonicalLifecycleRequest,
  targets: readonly ResourceRef[],
): Promise<void> => {
  const port = options.authorship;
  if (!port || (request.action !== 'archive' && request.action !== 'restore' && request.action !== 'tombstone')) return;
  const author = await firstRegistrant(context, objectSelection(request));
  const check = async () => {
    const granted =
      author !== null &&
      (await port.check({
        principal: context.grant.principalId,
        author,
        objectKind: request.objectKind,
        objectId: request.objectId,
        action: request.action as 'archive' | 'restore' | 'tombstone',
        archiveKind: request.archiveKind ?? null,
        targets,
      }));
    if (granted !== true) throw new CanonicalCommandError('denied', 'Comments authorship is not granted');
  };
  await check();
  context.revalidate(check);
};
