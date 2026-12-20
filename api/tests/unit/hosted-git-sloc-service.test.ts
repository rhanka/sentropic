import { describe, expect, it, vi } from 'vitest';
import { createCursorCodec } from '../../src/services/product/cursor';
import type { GitCaller } from '../../src/services/product/git-declarations';
import { gitSlocInputs } from '../../src/services/product/git-sloc-input';
import { slocCursorDomain, slocPrDetail, slocPrs, slocSeries, slocSummary } from '../../src/services/product/git-sloc';

vi.mock('../../src/services/identity/cm-tenancy', () => ({
  listCmWorkspaceMembershipsForUser: vi.fn(async () => [{ workspaceId: 'ws-1', role: 'viewer' }]),
  listCmWorkspacesForTenant: vi.fn(async () => [{ workspaceId: 'ws-1' }, { workspaceId: 'ws-2' }]),
}));

const codec = createCursorCodec('test-sloc-cursor-secret-0123456789');

const makeCaller = (opts: { enabled?: boolean; declared?: boolean } = {}) => {
  const listPage = vi.fn(async () => ({
    items: opts.declared === false ? [] : [{ payload: { declarationId: 'decl:1', cloneId: 'clone:1', worktreeId: 'wt:1' } }],
    next: null,
  }));
  const caller = {
    tenant: 'tenant-1',
    principal: 'user-1',
    enabled: opts.enabled ?? true,
    store: { listPage },
    authorizer: {},
    issuer: () => 'https://issuer.example.org',
  } as unknown as GitCaller;
  return { caller, listPage };
};

describe('SLOC-4a hosted-git-sloc service', () => {
  it('returns_501_when_live_git_disabled', async () => {
    const { caller } = makeCaller({ enabled: false });
    const res = await slocSummary(caller, 'tenant-1', { workspaceId: 'ws-1' });
    expect(res.status).toBe(501);
    expect(res.body).toMatchObject({ status: 'unsupported', unsupported: { reason: 'live_git_storage_disabled' } });
  });

  it('returns_404_workspace_not_declared_for_explicit_undeclared_workspace', async () => {
    const { caller } = makeCaller({ declared: false });
    for (const res of [
      await slocSummary(caller, 'tenant-1', { workspaceId: 'ws-1' }),
      await slocSeries(caller, 'tenant-1', { workspaceId: 'ws-1', granularity: 'day' }, codec),
      await slocPrs(caller, 'tenant-1', { workspaceId: 'ws-1' }, codec),
      await slocPrDetail(caller, 'tenant-1', { workspaceId: 'ws-1', prNumber: 7 }),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: { code: 'WORKSPACE_NOT_DECLARED' } });
    }
  });

  it('returns_probe200_pending_for_declared_single_workspace_and_multi_workspace_without_fanout', async () => {
    const { caller, listPage } = makeCaller({ declared: true });
    const single = await slocSummary(caller, 'tenant-1', { workspaceId: 'ws-1' });
    expect(single.status).toBe(200);
    expect(single.body).toMatchObject({
      status: 'unsupported', rulesVersion: 'sloc-rules/1', totals: null, basis: 'default_branch',
      freshness: { state: 'unsupported', degradedReason: 'gl6_storage_pending', dirtyIncluded: false },
      unsupported: { capability: 'git.live.sloc.summary', reason: 'gl6_storage_pending', plannedLot: 'GL6' },
    });
    const multi = await slocSeries(caller, 'tenant-1', { granularity: 'week' }, codec);
    expect(multi.status).toBe(200);
    expect(multi.body).toMatchObject({ status: 'unsupported', items: [], hasDeclaredWorkspaces: true });
    expect(listPage).toHaveBeenCalledTimes(2);
    expect(listPage).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1 }));
  });

  it('rejects_unknown_query_keys_and_oversize_date_windows', () => {
    expect(gitSlocInputs.slocSummary.safeParse({ workspaceId: 'ws-1', unknownKey: 1 }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2025-01-01', to: '2026-01-05' }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'week', from: '2020-01-01', to: '2026-12-31' }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'month', from: '2010-01-01', to: '2026-12-31' }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2026-01-01', to: '2026-12-31' }).success).toBe(true);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'month', from: '2026-01-01', to: '2026-12-31' }).success).toBe(true);
  });

  it('binds_sloc_cursor_to_tenant_principal_and_filter_domain', async () => {
    const { caller } = makeCaller({ declared: true });
    const validDomain = slocCursorDomain('series', 'tenant-1', 'user-1',
      ['ws-1', undefined, 'day', 'default_branch', 'total', undefined, undefined]);
    const validCursor = codec.encode({ v: 1, domain: validDomain, pinnedGenerationId: null, sortKey: '2026-12-18' });
    expect((await slocSeries(caller, 'tenant-1', { workspaceId: 'ws-1', granularity: 'day', cursor: validCursor }, codec)).status).toBe(200);
    const wrongFilter = await slocSeries(caller, 'tenant-1', { workspaceId: 'ws-1', granularity: 'week', cursor: validCursor }, codec);
    expect(wrongFilter.status).toBe(400);
    expect(wrongFilter.body).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
    const otherTenantCursor = codec.encode({
      v: 1,
      domain: slocCursorDomain('series', 'tenant-2', 'user-1', ['ws-1', undefined, 'day', 'default_branch', 'total', undefined, undefined]),
      pinnedGenerationId: null, sortKey: '2026-12-18',
    });
    expect((await slocSeries(caller, 'tenant-1', { workspaceId: 'ws-1', granularity: 'day', cursor: otherTenantCursor }, codec)).status).toBe(400);
  });

  it('rejects_invalid_calendar_dates_without_rollover', () => {
    // Date.parse silently rolls 2026-02-31 over to 2026-03-03; strict validation must refuse it.
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2026-02-31' }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', to: '2026-02-31' }).success).toBe(false);
    expect(gitSlocInputs.slocPrs.safeParse({ from: '2026-04-31' }).success).toBe(false);
    expect(gitSlocInputs.slocPrs.safeParse({ from: '2026-13-01' }).success).toBe(false);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2024-02-29' }).success).toBe(true);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2026-02-28' }).success).toBe(true);
    expect(gitSlocInputs.slocSeries.safeParse({ granularity: 'day', from: '2026-12-18', to: '2026-12-18' }).success).toBe(true);
  });

  it('maps_summary_window_to_utc_day_range', async () => {
    const { slocWindowRange } = await import('../../src/services/product/git-sloc-input');
    const now = new Date('2026-12-18T15:00:00.000Z');
    expect(slocWindowRange('7d', now)).toEqual({ from: '2026-12-12', to: '2026-12-18' });
    expect(slocWindowRange('30d', now)).toEqual({ from: '2026-11-19', to: '2026-12-18' });
    expect(slocWindowRange('all', now)).toEqual({ from: null, to: null });
  });
});
