import { createHash } from 'node:crypto';
import { z } from 'zod';
import { listCmWorkspaceMembershipsForUser, listCmWorkspacesForTenant } from '../identity/cm-tenancy';
import { cursorPage, CURSOR_DEFAULT_LIMIT, type CursorCodec } from './cursor';
import { probe200, productResponse } from './envelope';
import { disabled, pending, projectDeclaration, refuse, type GitCaller } from './git-declarations';
import type { GitInput } from './git-input';

const position = z.strictObject({
  updatedAt: z.iso.datetime({ precision: 6 }),
  declarationKey: z.string().min(1),
});

export async function permittedWorkspaces(tenantId: string, principal: string) {
  const memberships = await listCmWorkspaceMembershipsForUser(principal);
  const ids = new Set(memberships.filter(row => ['viewer', 'commenter', 'editor', 'admin'].includes(row.role))
    .map(row => row.workspaceId));
  return (await listCmWorkspacesForTenant(tenantId)).map(row => row.workspaceId).filter(id => ids.has(id));
}

/** The caller has already authorized any explicit workspace as a visible code workspace. */
export async function listDeclarations(caller: GitCaller, tenantId: string,
  input: GitInput<'list'>, codec: CursorCodec) {
  if (!caller.enabled) return disabled();
  const { tenant, principal, store } = caller;
  const { limit = CURSOR_DEFAULT_LIMIT, cursor = null, workspaceId, cloneId, includeWithdrawn = false } = input;
  const domain = 'git.declarations.' + createHash('sha256')
    .update(JSON.stringify([tenant, principal, workspaceId, cloneId, includeWithdrawn])).digest('base64url');
  let after;
  if (cursor !== null) {
    const decoded = codec.decode(domain, cursor);
    if (!decoded.ok || decoded.state.pinnedGenerationId !== null) return refuse(400, 'INVALID_CURSOR');
    try {
      after = position.parse(JSON.parse(decoded.state.sortKey));
    } catch {
      return refuse(400, 'INVALID_CURSOR');
    }
  }
  const workspaceIds = workspaceId ? [workspaceId] : await permittedWorkspaces(tenantId, principal);
  const { items, next } = await store.listPage({
    tenant, principal, workspaceIds, workspaceId, cloneId, includeWithdrawn, limit, after,
  });
  const nextCursor = next ? codec.encode({ v: 1, domain, pinnedGenerationId: null,
    sortKey: JSON.stringify(next) }) : null;
  return productResponse(200, {
    status: 'ok', items: items.map(row => projectDeclaration(row.payload, row.updatedAt, row.status)),
    page: cursorPage({ limit, cursor, nextCursor, hasMore: next !== null, pinnedGenerationId: null }),
    freshness: pending(),
  });
}

export async function gitStatus(caller: GitCaller, input: GitInput<'status'>) {
  const { tenant, principal, store } = caller;
  const { workspaceId } = input;
  const { items: [row] } = await store.listPage({ ...input, tenant, principal, workspaceIds: [workspaceId], limit: 1 });
  if (!row) return refuse(404, 'WORKSPACE_NOT_DECLARED', 'Run `stp git init` to declare this repository.');
  // Only Engram can supply these facts. No dirty data, receipts or counts are inferred from a declaration.
  const { declarationId, cloneId, worktreeId } = row.payload;
  return probe200({ status: 'unsupported', freshness: pending(), payload: {
    workspaceId, repository: {
      declarationId, cloneId, worktreeId, defaultBranch: null, headRef: null, headCommitSha: null,
      indexedCommitCount: null, receipt: null,
      dirtySummary: { available: false, protectionState: 'unavailable',
        stagedCount: null, unstagedCount: null, conflictCount: null, withheldCount: null },
    },
    unsupported: { code: 'UNSUPPORTED_CAPABILITY', capability: 'git.live.status',
      reason: 'gl6_storage_pending', detail: 'Hosted indexing is unavailable.', plannedLot: 'GL6',
      remediation: 'Check indexing with stp doctor.' },
  } });
}
