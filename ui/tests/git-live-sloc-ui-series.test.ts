import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fetchSlocSeries, fetchSlocSummary, formatSlocCell } from '../src/lib/git-sloc-client';

const layoutSrc = readFileSync(resolve(__dirname, '../src/routes/+layout.svelte'), 'utf8');
const pageSrc = readFileSync(resolve(__dirname, '../src/routes/workspaces/[id]/sloc/+page.svelte'), 'utf8');
const clientSrc = readFileSync(resolve(__dirname, '../src/lib/git-sloc-client.ts'), 'utf8');

vi.mock('../src/lib/utils/api', () => ({
  apiFetchResponse: vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => url.includes('/summary')
      ? {
        status: 'unsupported', rulesVersion: 'sloc-rules/1', window: '30d', basis: 'default_branch',
        basisNote: 'default_branch and merged_prs totals can legitimately differ.',
        totals: null, commitCount: null, prCounts: { open: null, merged: null, closed: null },
        freshness: { state: 'unsupported', degradedReason: 'gl6_storage_pending', dirtyIncluded: false },
        unsupported: { code: 'UNSUPPORTED_CAPABILITY', capability: 'git.live.sloc.summary', reason: 'gl6_storage_pending', detail: 'Unavailable', plannedLot: 'GL6', remediation: 'Check indexing with stp doctor.' },
      }
      : {
        status: 'unsupported', rulesVersion: 'sloc-rules/1', granularity: new URLSearchParams(url.split('?')[1]).get('granularity'),
        basis: new URLSearchParams(url.split('?')[1]).get('basis'),
        basisNote: 'default_branch and merged_prs totals can legitimately differ.',
        items: [], page: { limit: 20, cursor: null, nextCursor: null, hasMore: false, pinnedGenerationId: null },
        freshness: { state: 'unsupported', degradedReason: 'gl6_storage_pending', dirtyIncluded: false },
      },
  })),
}));

describe('SLOC-8a UI SLOC series page', () => {
  it('protects_workspaces_sloc_route_in_root_layout_auth_guard', () => {
    expect(layoutSrc).toContain("'/workspaces'");
    expect(layoutSrc).toContain("path.startsWith('/workspaces/')");
  });

  it('renders_unsupported_gl6_pending_state_honestly_without_zeros', async () => {
    const res = await fetchSlocSummary('ws-code-1', 'default_branch');
    expect(res.status).toBe('unsupported');
    expect(res.totals).toBeNull();
    expect(formatSlocCell(res.totals?.prod.added)).toBe('—');
    expect(pageSrc).toContain('Hosted SLOC storage pending (GL6)');
    expect(pageSrc).toContain('formatSlocCell(');
  });

  it('switches_day_week_month_and_displays_basis_divergence_note', async () => {
    for (const g of ['day', 'week', 'month'] as const) {
      const ser = await fetchSlocSeries('ws-code-1', g, 'merged_prs');
      expect(ser.granularity).toBe(g);
      expect(ser.basis).toBe('merged_prs');
      expect(ser.basisNote).toContain('default_branch and merged_prs');
    }
    expect(pageSrc).toContain("(['day', 'week', 'month'] as const)");
    expect(pageSrc).toContain("(['default_branch', 'merged_prs'] as const)");
    expect(pageSrc).toContain('Calendar basis note');
  });

  it('static_build_contains_zero_workspace_sloc_data', () => {
    expect(clientSrc).toContain("cache: 'no-store'");
    expect(pageSrc).not.toContain('export const prerender = true');
    expect(pageSrc).not.toMatch(/clone:[a-z0-9-]+/iu);
    expect(pageSrc).not.toContain('authorEmail');
  });
});
