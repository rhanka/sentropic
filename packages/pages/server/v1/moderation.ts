import { createHash, randomUUID } from 'node:crypto';
import { createPostgresManagementUnit } from '@sentropic/artifacts/adapters/postgres-management';
import type { ArtifactCommitCoordinator, AuthorizeCommit, FinalizeRequest, FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { byLastPublished, type PageSummary } from '../../core/src/ports/pages.ts';
import type { SiteActor } from '../ports.ts';
import { RequestError } from '../request-error.ts';
import { listedVisibility, pageCheckColumns, pageCheckJoins, windowState, type PageCheckRow } from './public-pages.ts';
import { rulesRevision } from './public-rules.ts';
import { pageDisplayTitle } from './reader.ts';
import { auditAccess, finalizeClient, principalOf, transaction, type PagesSharingOptions } from './sharing.ts';

export type PagesModerationOptions = PagesSharingOptions & {
  coordinator: ArtifactCommitCoordinator;
  authorizeCommit(actor: SiteActor): AuthorizeCommit;
};

export function createPagesModeration(options: PagesModerationOptions, publicPagesEnabled = false) {
  const { pool, storageScopeId, approved, coordinator, policyRevision } = options;

  async function admin(actor: SiteActor, tx?: FinalizeTxClient) {
    if (!actor.admin || !actor.emailVerified || !await approved(principalOf(actor), tx)) {
      throw new RequestError(403, 'forbidden');
    }
  }

  async function list(ownerId: string | null, viewerId = ownerId) {
    const { rows } = await pool.query<PageCheckRow & {
      id: string; title: string | null; display_title: string | null; created_at: Date; published_at: Date | null;
      owner_id?: string; lifecycle_state?: string;
    }>(
      `SELECT a.id, a.metadata->>'title' AS title, i.display_title, a.created_at, r.created_at AS published_at
         ${publicPagesEnabled ? `, a.owner_id, a.lifecycle_state, ${pageCheckColumns}` : ''}
         FROM artifacts.artifacts a
         LEFT JOIN artifacts.artifact_current c ON c.artifact_id=a.id
         LEFT JOIN artifacts.releases r ON r.id=c.release_id
         LEFT JOIN pages_app.v0_imports i
           ON i.artifact_id=a.id AND i.storage_scope_id=a.storage_scope_id AND a.binding_name='v0/' || a.id::text
         ${publicPagesEnabled ? pageCheckJoins : ''}
         WHERE a.storage_scope_id=$1 AND a.terminal_deleted_at IS NULL
           AND (($2::text IS NULL AND a.lifecycle_state IN ('active','withdrawn'))
              OR (a.owner_id=$2 AND a.lifecycle_state='active'))`,
      publicPagesEnabled ? [storageScopeId, ownerId, rulesRevision] : [storageScopeId, ownerId]);
    return rows.map((row): PageSummary => {
      const { id, title, display_title, created_at, published_at } = row;
      const access = publicPagesEnabled ? listedVisibility(row) : undefined;
      const ownActivePage = row.owner_id === viewerId && row.lifecycle_state === 'active';
      return {
        id, title: pageDisplayTitle(title ?? '', display_title), createdAt: created_at.toISOString(),
        ...(published_at && { lastPublishedAt: published_at.toISOString() }),
        ...(access && { ...access, ...(ownerId && { state: windowState(access.publicState) }), ...(ownActivePage && { isOwner: true }) }),
      };
    }).sort(byLastPublished);
  }

  return {
    async list(actor: SiteActor) {
      await admin(actor);
      return list(null, principalOf(actor));
    },
    async listOwned(actor: SiteActor) {
      const principal = principalOf(actor);
      return actor.emailVerified && await approved(principal) ? list(principal) : [];
    },
    async withdraw(id: string, actor: SiteActor) {
      await admin(actor);
      const actorId = principalOf(actor);
      const read = async (tx: FinalizeTxClient) => {
        const target = await createPostgresManagementUnit(tx).read(id);
        if (target?.acl.storageScopeId !== storageScopeId) throw new RequestError(404, 'page_not_found');
        return target;
      };
      const head = (await transaction(pool, (client) => read(finalizeClient(client)))).currentReleaseId;
      const commandHash = createHash('sha256').update(JSON.stringify(['pages-admin-withdraw', storageScopeId, actorId, id, head])).digest('hex');
      const receipt = { artifactId: id, withdrawn: true };
      const authorize = options.authorizeCommit(actor);
      const request: FinalizeRequest = {
        scopeId: storageScopeId, actorId, artifactId: id, operation: 'delete', invocationId: randomUUID(),
        commandHash, codecVersion: 'artifacts-command/v1', internalKey: commandHash as FinalizeRequest['internalKey'],
        policyRevision: await policyRevision(), receiptData: receipt,
        locks: { 'artifact-lifecycle': [async (tx) => {
          await createPostgresManagementUnit(tx).lock(id);
          await admin(actor, tx);
          if ((await read(tx)).currentReleaseId !== head) throw new RequestError(409, 'page_changed');
        }] },
        async provisional(tx) {
          const target = await read(tx);
          if (target.terminal) throw new RequestError(410, 'gone');
          await createPostgresManagementUnit(tx).delete(id, new Date().toISOString());
          await auditAccess(tx, id, actorId, 'withdraw');
        },
        guard: authorize,
      };
      const result = await coordinator.finalizePrepared(request);
      if (!result.ok) {
        if (result.failure.cause instanceof RequestError) throw result.failure.cause;
        throw new RequestError(result.failure.httpStatus, result.failure.publicCode);
      }
    },
  };
}
