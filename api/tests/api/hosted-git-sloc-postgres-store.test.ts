import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { liveGitSlocBuckets, liveGitSlocCommits, liveGitSlocPrs, liveGitSlocWatermarks } from '../../src/db/live-sloc-schema';
import { PostgresLiveSlocStore } from '../../src/services/cluster-mesh/live-sloc-postgres-store';
import { createCursorCodec, CursorGenerationExpired, keysetPage } from '../../src/services/product/cursor';
import { slocCursorDomain } from '../../src/services/product/git-sloc';

const tenantA = 'tenant-sloc-pg-a';
const tenantB = 'tenant-sloc-pg-b';
const cloneId = 'clone:pg-repo';
const rulesVersion = 'sloc-rules/1';
const scopeA = { tenantId: tenantA, workspaceId: 'ws-a' };
const scopeB = { tenantId: tenantB, workspaceId: 'ws-b' };
const byClass = (prodAdded: number) => ({
  prod: { added: prodAdded, deleted: 2, net: prodAdded - 2, churn: prodAdded + 2, files: 1, binary: 0 },
  test: { added: 5, deleted: 0, net: 5, churn: 5, files: 1, binary: 0 },
  docs: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
  generated: { added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 },
});

describe('SLOC-7c PostgresLiveSlocStore', () => {
  const store = new PostgresLiveSlocStore(db);

  afterEach(async () => {
    for (const t of [tenantA, tenantB]) {
      await db.delete(liveGitSlocCommits).where(eq(liveGitSlocCommits.tenantId, t));
      await db.delete(liveGitSlocBuckets).where(eq(liveGitSlocBuckets.tenantId, t));
      await db.delete(liveGitSlocPrs).where(eq(liveGitSlocPrs.tenantId, t));
      await db.delete(liveGitSlocWatermarks).where(eq(liveGitSlocWatermarks.tenantId, t));
    }
  });

  it('persists_and_reads_generation_pinned_day_week_month_and_pr_sloc', async () => {
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [],
      buckets: [
        { basis: 'default_branch', granularity: 'day', bucketStart: '2026-12-18', commitCount: 2, prCount: 0, byClass: byClass(40), coverageState: 'current', coverageReason: null, updatedAt: '2026-12-18T12:00:00.000Z' },
        { basis: 'default_branch', granularity: 'week', bucketStart: '2026-12-14', commitCount: 2, prCount: 0, byClass: byClass(40), coverageState: 'current', coverageReason: null, updatedAt: '2026-12-18T12:00:00.000Z' },
        { basis: 'default_branch', granularity: 'month', bucketStart: '2026-12-01', commitCount: 2, prCount: 0, byClass: byClass(40), coverageState: 'current', coverageReason: null, updatedAt: '2026-12-18T12:00:00.000Z' },
      ],
      prs: [{
        repoOwner: 'rhanka', repoName: 'sentropic', prNumber: 99, headOid: 'a'.repeat(40),
        baseOid: 'b'.repeat(40), mergeOid: 'c'.repeat(40), state: 'merged', isDraft: false,
        mergeStrategy: 'merge', updatedAt: '2026-12-18T12:00:00.000Z', mergedAt: '2026-12-18T12:00:00.000Z',
        attributionStatus: 'complete', derivation: 'branch_comparison', byClass: byClass(40),
        reclassifiedFiles: 1, coverageState: 'current', coverageReason: null,
      }],
    });

    for (const granularity of ['day', 'week', 'month'] as const) {
      const page = await store.readSeries({ scope: scopeA, cloneId, rulesVersion, basis: 'default_branch', granularity, limit: 10 });
      expect(page.generationId).toBe('gen:0000000001');
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.byClass.prod.added).toBe(40);
    }
    const detail = await store.readPrDetail({ scope: scopeA, cloneId, rulesVersion, prNumber: 99 });
    expect(detail?.byClass?.prod.added).toBe(40);
    expect(detail?.reclassifiedFiles).toBe(1);
    expect(await store.readSummary({ scope: scopeB, cloneId, rulesVersion, basis: 'default_branch' })).toBeNull();
  });

  it('cursor_rejects_expired_or_cross_tenant_pin', () => {
    const codec = createCursorCodec('pg-sloc-cursor-secret-0123456789');
    const domainA = slocCursorDomain('series', tenantA, 'u-1', [cloneId, 'day']);
    const domainB = slocCursorDomain('series', tenantB, 'u-1', [cloneId, 'day']);
    const page1 = keysetPage({
      items: [{ bucketStart: '2026-12-17' }, { bucketStart: '2026-12-18' }],
      sortKeyOf: (x) => x.bucketStart, codec, domain: domainA, pinnedGenerationId: 'gen:0000000001', limit: 1,
    });
    expect(page1.page.nextCursor).toBeTruthy();
    expect(() => keysetPage({
      items: [{ bucketStart: '2026-12-17' }, { bucketStart: '2026-12-18' }],
      sortKeyOf: (x) => x.bucketStart, codec, domain: domainA, pinnedGenerationId: 'gen:0000000002',
      limit: 1, cursor: page1.page.nextCursor,
    })).toThrow(CursorGenerationExpired);
    expect(codec.decode(domainB, page1.page.nextCursor!).ok).toBe(false);
  });
});
