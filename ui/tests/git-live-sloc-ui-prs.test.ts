import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fetchSlocPrDetail, fetchSlocPrs, formatSlocCell } from '../src/lib/git-sloc-client';

const tableSrc = readFileSync(resolve(__dirname, '../src/lib/components/SlocPrTable.svelte'), 'utf8');
const drawerSrc = readFileSync(resolve(__dirname, '../src/lib/components/SlocPrDrawer.svelte'), 'utf8');

vi.mock('../src/lib/utils/api', () => ({
  apiFetchResponse: vi.fn(async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => url.includes('/prs/42')
      ? {
        status: 'ok', rulesVersion: 'sloc-rules/1', workspaceId: 'ws-1', prNumber: 42,
        pr: {
          cloneId: 'clone:1', repository: { owner: 'rhanka', repo: 'sentropic' }, prNumber: 42,
          headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), mergeOid: 'c'.repeat(40),
          state: 'merged', isDraft: false, mergeStrategy: 'merge',
          updatedAt: '2026-12-18T10:00:00.000Z', mergedAt: '2026-12-18T10:00:00.000Z',
          attributionStatus: 'complete', derivation: 'merge_commit_first_parent',
          byClass: null, reclassifiedFiles: 2, coverage: { state: 'partial', reason: 'pr_range_commits_missing' },
        },
        freshness: { state: 'partial', degradedReason: 'indexer_catching_up', dirtyIncluded: false },
      }
      : {
        status: 'ok', rulesVersion: 'sloc-rules/1', state: 'all',
        items: [{
          cloneId: 'clone:1', repository: { owner: 'rhanka', repo: 'sentropic' }, prNumber: 42,
          headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), mergeOid: null,
          state: 'open', isDraft: false, mergeStrategy: null,
          updatedAt: '2026-12-18T10:00:00.000Z', mergedAt: null,
          attributionStatus: 'partial', derivation: 'unavailable',
          byClass: null, reclassifiedFiles: 0, coverage: { state: 'partial', reason: 'partial_attr' },
        }],
        page: { limit: 20, cursor: null, nextCursor: 'cur-2', hasMore: true, pinnedGenerationId: null },
        freshness: { state: 'partial', degradedReason: 'indexer_catching_up', dirtyIncluded: false },
      },
  })),
}));

describe('SLOC-8b UI PR table and detail drawer', () => {
  it('renders_paginated_pr_table_and_null_coverage_without_fake_zeros', async () => {
    const res = await fetchSlocPrs('ws-1', 'all');
    expect(res.page.hasMore).toBe(true);
    expect(res.items[0]?.byClass).toBeNull();
    expect(formatSlocCell(res.items[0]?.byClass?.prod.added)).toBe('—');
    expect(tableSrc).toContain("(['all', 'open', 'merged', 'closed'] as const)");
    expect(tableSrc).toContain('formatSlocCell(item.byClass?.prod.added)');
    expect(tableSrc).toContain('Load next page');
  });

  it('opens_pr_detail_drawer_with_derivation_reclassified_files_and_rules_version', async () => {
    const detail = await fetchSlocPrDetail('ws-1', 42);
    expect(detail.pr?.derivation).toBe('merge_commit_first_parent');
    expect(detail.pr?.reclassifiedFiles).toBe(2);
    expect(detail.rulesVersion).toBe('sloc-rules/1');
    expect(drawerSrc).toContain('{pr.derivation}');
    expect(drawerSrc).toContain('{pr.reclassifiedFiles}');
    expect(drawerSrc).toContain('{rulesVersion}');
    expect(drawerSrc).not.toContain('authorEmail');
  });
});
