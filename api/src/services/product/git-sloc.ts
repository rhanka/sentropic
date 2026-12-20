import { createHash } from 'node:crypto';
import type { LiveSlocStorePort } from '../../../../packages/cluster-mesh/src/live/sloc-port';
import { rollupMultiRepoSummary, TooManySlocReposError } from '../cluster-mesh/live-sloc-rollup';
import { cursorPage, CURSOR_DEFAULT_LIMIT, CURSOR_MAX_LIMIT, type CursorCodec } from './cursor';
import { probe200, productResponse } from './envelope';
import { disabled, pending, refuse, type GitCaller } from './git-declarations';
import { permittedWorkspaces } from './git-reads';
import { SLOC_BASIS_NOTE, SLOC_RULES_VERSION_LABEL, slocWindowRange, type GitSlocInput } from './git-sloc-input';

export type GitSlocCaller = GitCaller & { readonly slocStore?: LiveSlocStorePort };

export const slocCursorDomain = (
  op: 'series' | 'prs', tenant: string, principal: string, filters: readonly unknown[],
): string => `git.sloc.${op}.` + createHash('sha256')
  .update(JSON.stringify([tenant, principal, ...filters])).digest('base64url');

export const decodeSlocCursor = (codec: CursorCodec, domain: string, cursor: string | undefined) => {
  if (cursor === undefined) return { ok: true as const, state: null };
  const decoded = codec.decode(domain, cursor);
  return decoded.ok ? { ok: true as const, state: decoded.state } : { ok: false as const };
};

const unsupportedPayload = (capability: string, hasDeclaredWorkspaces: boolean) => ({
  code: 'UNSUPPORTED_CAPABILITY' as const,
  capability,
  reason: 'gl6_storage_pending' as const,
  detail: 'Hosted SLOC storage is unavailable.',
  plannedLot: 'GL6' as const,
  remediation: hasDeclaredWorkspaces ? 'Check indexing with stp doctor.' : 'Run stp git init to declare a repository.',
});

async function checkDeclarationScope(
  caller: GitCaller, tenantId: string, workspaceId: string | undefined, cloneId: string | undefined,
): Promise<{ ok: true; hasDeclaredWorkspaces: boolean } | { ok: false; response: ReturnType<typeof refuse> }> {
  const { tenant, principal, store } = caller;
  const workspaceIds = workspaceId ? [workspaceId] : await permittedWorkspaces(tenantId, principal);
  const { items } = await store.listPage({ tenant, principal, workspaceIds, workspaceId, cloneId, limit: 1 });
  if (workspaceId && items.length === 0) {
    return { ok: false, response: refuse(404, 'WORKSPACE_NOT_DECLARED', 'Run `stp git init` to declare this repository.') };
  }
  return { ok: true, hasDeclaredWorkspaces: items.length > 0 };
}

// Lists every declaration page (keyset pagination) so multi-worktree tenants are
// never silently truncated by a single capped page; dedup happens downstream.
async function listAllDeclarationRefs(
  caller: GitCaller, tenantId: string, workspaceId: string | undefined, cloneId: string | undefined,
): Promise<Array<{ workspaceId: string; cloneId: string }>> {
  const workspaceIds = workspaceId ? [workspaceId] : await permittedWorkspaces(tenantId, caller.principal);
  const refs: Array<{ workspaceId: string; cloneId: string }> = [];
  let after: { updatedAt: string; declarationKey: string } | undefined;
  for (;;) {
    const { items, next } = await caller.store.listPage({
      tenant: caller.tenant, principal: caller.principal, workspaceIds, workspaceId, cloneId,
      limit: CURSOR_MAX_LIMIT, after,
    });
    for (const row of items) {
      if (row.payload.serverWorkspaceId) refs.push({ workspaceId: row.payload.serverWorkspaceId, cloneId: row.payload.cloneId });
    }
    if (!next) return refs;
    after = next;
  }
}

export async function slocSummary(caller: GitSlocCaller, tenantId: string, input: GitSlocInput<'slocSummary'>) {
  if (!caller.enabled) return disabled();
  const basis = input.basis ?? 'default_branch';
  const window = input.window ?? '30d';
  if (caller.slocStore) {
    const refs = await listAllDeclarationRefs(caller, tenantId, input.workspaceId, input.cloneId);
    if (input.workspaceId && refs.length === 0) {
      return refuse(404, 'WORKSPACE_NOT_DECLARED', 'Run `stp git init` to declare this repository.');
    }
    const range = slocWindowRange(window);
    try {
      const rolled = await rollupMultiRepoSummary(caller.slocStore, tenantId, refs,
        { rulesVersion: SLOC_RULES_VERSION_LABEL, basis, from: range.from ?? undefined, to: range.to ?? undefined });
      return productResponse(200, {
        status: 'ok', rulesVersion: SLOC_RULES_VERSION_LABEL, window, basis, basisNote: SLOC_BASIS_NOTE,
        totals: rolled.totals, commitCount: rolled.commitCount, prCounts: rolled.prCounts,
        repositories: rolled.repositories, freshness: rolled.freshness,
      });
    } catch (error) {
      if (error instanceof TooManySlocReposError) {
        return refuse(400, error.code, 'Filter by workspaceId or paginate with groupBy=repo.');
      }
      throw error;
    }
  }
  const scope = await checkDeclarationScope(caller, tenantId, input.workspaceId, input.cloneId);
  if (!scope.ok) return scope.response;
  return probe200({
    status: 'unsupported', freshness: pending(), payload: {
      rulesVersion: SLOC_RULES_VERSION_LABEL, window, basis, basisNote: SLOC_BASIS_NOTE,
      totals: null, commitCount: null, prCounts: { open: null, merged: null, closed: null },
      repositories: [], hasDeclaredWorkspaces: scope.hasDeclaredWorkspaces,
      unsupported: unsupportedPayload('git.live.sloc.summary', scope.hasDeclaredWorkspaces),
    },
  });
}

export async function slocSeries(caller: GitCaller, tenantId: string, input: GitSlocInput<'slocSeries'>, codec: CursorCodec) {
  if (!caller.enabled) return disabled();
  const limit = input.limit ?? CURSOR_DEFAULT_LIMIT;
  const basis = input.basis ?? 'default_branch';
  const groupBy = input.groupBy ?? 'total';
  const domain = slocCursorDomain('series', caller.tenant, caller.principal,
    [input.workspaceId, input.cloneId, input.granularity, basis, groupBy, input.from, input.to]);
  if (!decodeSlocCursor(codec, domain, input.cursor).ok) return refuse(400, 'INVALID_CURSOR');
  const scope = await checkDeclarationScope(caller, tenantId, input.workspaceId, input.cloneId);
  if (!scope.ok) return scope.response;
  return probe200({
    status: 'unsupported', freshness: pending(), payload: {
      rulesVersion: SLOC_RULES_VERSION_LABEL, granularity: input.granularity, basis, groupBy,
      basisNote: SLOC_BASIS_NOTE, items: [], hasDeclaredWorkspaces: scope.hasDeclaredWorkspaces,
      page: cursorPage({ limit, cursor: input.cursor ?? null, nextCursor: null, hasMore: false, pinnedGenerationId: null }),
      unsupported: unsupportedPayload('git.live.sloc.series', scope.hasDeclaredWorkspaces),
    },
  });
}

export async function slocPrs(caller: GitCaller, tenantId: string, input: GitSlocInput<'slocPrs'>, codec: CursorCodec) {
  if (!caller.enabled) return disabled();
  const limit = input.limit ?? CURSOR_DEFAULT_LIMIT;
  const state = input.state ?? 'all';
  const domain = slocCursorDomain('prs', caller.tenant, caller.principal,
    [input.workspaceId, input.cloneId, state, input.from, input.to]);
  if (!decodeSlocCursor(codec, domain, input.cursor).ok) return refuse(400, 'INVALID_CURSOR');
  const scope = await checkDeclarationScope(caller, tenantId, input.workspaceId, input.cloneId);
  if (!scope.ok) return scope.response;
  return probe200({
    status: 'unsupported', freshness: pending(), payload: {
      rulesVersion: SLOC_RULES_VERSION_LABEL, state, items: [], hasDeclaredWorkspaces: scope.hasDeclaredWorkspaces,
      page: cursorPage({ limit, cursor: input.cursor ?? null, nextCursor: null, hasMore: false, pinnedGenerationId: null }),
      unsupported: unsupportedPayload('git.live.sloc.prs', scope.hasDeclaredWorkspaces),
    },
  });
}

export async function slocPrDetail(caller: GitCaller, tenantId: string, input: GitSlocInput<'slocPrDetail'>) {
  if (!caller.enabled) return disabled();
  const scope = await checkDeclarationScope(caller, tenantId, input.workspaceId, input.cloneId);
  if (!scope.ok) return scope.response;
  return probe200({
    status: 'unsupported', freshness: pending(), payload: {
      rulesVersion: SLOC_RULES_VERSION_LABEL, workspaceId: input.workspaceId, prNumber: input.prNumber,
      pr: null, unsupported: unsupportedPayload('git.live.sloc.pr_detail', true),
    },
  });
}
