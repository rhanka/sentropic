import { describe, expect, it, vi } from 'vitest';
import type { LiveSlocStorePort, SlocCoverageState } from '../../../../packages/cluster-mesh/src/live/sloc-port';
import { slocSummary, type GitSlocCaller } from '../../src/services/product/git-sloc';

vi.mock('../../src/services/identity/cm-tenancy', () => ({
  listCmWorkspaceMembershipsForUser: vi.fn(async () => [{ workspaceId: 'ws-a', role: 'viewer' }, { workspaceId: 'ws-b', role: 'viewer' }]),
  listCmWorkspacesForTenant: vi.fn(async () => [{ workspaceId: 'ws-a' }, { workspaceId: 'ws-b' }, { workspaceId: 'ws-secret' }]),
}));

const counts = (prodAdded: number) => ({
  prod: { added: prodAdded, deleted: 0, net: prodAdded, churn: prodAdded, files: 1, binary: 0 },
  test: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
  docs: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
  generated: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
});

const makeFakeStore = (byClone: Record<string, { added: number; coverageState: SlocCoverageState }>): LiveSlocStorePort => ({
  writeGenerationSloc: () => { throw new Error('unused'); },
  readWatermark: () => null,
  readSeries: () => ({ generationId: null, items: [], hasMore: false }),
  readPrs: () => ({ generationId: null, items: [], hasMore: false }),
  readPrDetail: () => null,
  readSummary: (q) => {
    const entry = byClone[q.cloneId];
    if (!entry) return null;
    return {
      cloneId: q.cloneId, rulesVersion: q.rulesVersion, generationId: 'gen:0000000001',
      basis: q.basis, commitCount: 2, prCounts: { open: 1, merged: 1, closed: 0 },
      byClass: counts(entry.added), coverageState: entry.coverageState,
      coverageReason: entry.coverageState === 'current' ? null : 'lagging',
    };
  },
});

const makeCaller = (rows: Array<{ workspaceId: string; cloneId: string }>, slocStore: LiveSlocStorePort): GitSlocCaller => ({
  tenant: 't-1', principal: 'u-1', enabled: true, issuer: () => 'https://issuer.example.org',
  authorizer: {} as GitSlocCaller['authorizer'],
  store: {
    listPage: vi.fn(async (q: { workspaceIds: string[] }) => ({
      items: rows
        .filter((r) => q.workspaceIds.includes(r.workspaceId))
        .map((r) => ({ payload: { declarationId: `decl:${r.workspaceId}`, cloneId: r.cloneId, worktreeId: 'wt:1', serverWorkspaceId: r.workspaceId } })),
      next: null,
    })),
  } as unknown as GitSlocCaller['store'],
  slocStore,
});

describe('SLOC-7d multi-repo SLOC rollup and Phase B wiring', () => {
  it('multi_repo_rollup_excludes_unauthorized_workspaces_and_deduplicates_clones', async () => {
    const store = makeFakeStore({
      'clone:shared': { added: 50, coverageState: 'current' },
      'clone:secret': { added: 999, coverageState: 'current' },
    });
    const caller = makeCaller([
      { workspaceId: 'ws-a', cloneId: 'clone:shared' },
      { workspaceId: 'ws-b', cloneId: 'clone:shared' },
      { workspaceId: 'ws-secret', cloneId: 'clone:secret' },
    ], store);
    const res = await slocSummary(caller, 't-1', {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok', commitCount: 2,
      totals: { prod: { added: 50 }, total: { added: 50 }, prodShare: 1 },
      freshness: { state: 'current', degradedReason: null },
    });
    expect((res.body as { repositories: unknown[] }).repositories).toHaveLength(1);
  });

  it('worst_freshness_propagates_when_one_repo_is_stale', async () => {
    const store = makeFakeStore({
      'clone:fresh': { added: 10, coverageState: 'current' },
      'clone:stale': { added: 20, coverageState: 'stale' },
    });
    const caller = makeCaller([
      { workspaceId: 'ws-a', cloneId: 'clone:fresh' },
      { workspaceId: 'ws-b', cloneId: 'clone:stale' },
    ], store);
    const res = await slocSummary(caller, 't-1', {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok', totals: { prod: { added: 30 } },
      freshness: { state: 'stale', degradedReason: 'indexer_catching_up' },
    });
  });

  it('refuses_multi_repo_fanout_over_50_clones', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ workspaceId: 'ws-a', cloneId: `clone:r${i}` }));
    const caller = makeCaller(rows, makeFakeStore({}));
    const res = await slocSummary(caller, 't-1', {});
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: { code: 'TOO_MANY_REPOS' } });
  });
});
