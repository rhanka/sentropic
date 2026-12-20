import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { liveGitSlocBuckets, liveGitSlocCommits, liveGitSlocGenerations, liveGitSlocPrs, liveGitSlocWatermarks } from '../../src/db/live-sloc-schema';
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
      await db.delete(liveGitSlocGenerations).where(eq(liveGitSlocGenerations.tenantId, t));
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

  const prRow = (prNumber: number, prodAdded: number, headOid: string, updatedAt: string) => ({
    repoOwner: 'rhanka', repoName: 'sentropic', prNumber, headOid,
    baseOid: 'b'.repeat(40), mergeOid: 'c'.repeat(40), state: 'merged', isDraft: false,
    mergeStrategy: 'merge', updatedAt, mergedAt: updatedAt,
    attributionStatus: 'complete', derivation: 'branch_comparison', byClass: byClass(prodAdded),
    reclassifiedFiles: 0, coverageState: 'current', coverageReason: null,
  });

  const bucketRow = (bucketStart: string, prodAdded: number) => ({
    basis: 'default_branch', granularity: 'day', bucketStart, commitCount: 1, prCount: 0,
    byClass: byClass(prodAdded), coverageState: 'current', coverageReason: null, updatedAt: '2026-12-18T12:00:00.000Z',
  });

  it('replaying_the_same_generation_write_is_idempotent_upsert', async () => {
    const input = {
      scope: scopeA, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject' as const,
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [bucketRow('2026-12-18', 40)], prs: [prRow(99, 40, 'a'.repeat(40), '2026-12-18T12:00:00.000Z')],
    };
    await store.writeGenerationSloc(input);
    await expect(store.writeGenerationSloc(input)).resolves.toMatchObject({ activeGenerationId: 'gen:0000000001' });
    const summary = await store.readSummary({ scope: scopeA, cloneId, rulesVersion, basis: 'default_branch' });
    expect(summary?.byClass.prod.added).toBe(40);
    expect(summary?.prCounts.merged).toBe(1);
  });

  it('head_oid_change_across_generations_never_duplicates_the_pr', async () => {
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [], prs: [prRow(99, 40, 'a'.repeat(40), '2026-12-18T12:00:00.000Z')],
    });
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:0000000002', rulesVersion, mode: 'incremental',
      defaultTipOid: '2'.repeat(40), maxCommitterUtc: '2026-12-18T13:00:00.000Z',
      commits: [], buckets: [], prs: [prRow(99, 55, 'd'.repeat(40), '2026-12-18T13:00:00.000Z')],
    });
    const page = await store.readPrs({ scope: scopeA, cloneId, rulesVersion, limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.headOid).toBe('d'.repeat(40));
    expect(page.items[0]?.byClass?.prod.added).toBe(55);
    const summary = await store.readSummary({ scope: scopeA, cloneId, rulesVersion, basis: 'default_branch' });
    expect(summary?.prCounts.merged).toBe(1);
  });

  it('orders_generations_by_write_sequence_not_lexicographic_id', async () => {
    // 'gen:zzz...' sorts after 'gen:aaa...' lexicographically but is written FIRST (seq 1).
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:zzzzzzzzzzzzzzzzzzzz', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-17T12:00:00.000Z',
      commits: [], buckets: [bucketRow('2026-12-17', 10)], prs: [prRow(99, 10, 'a'.repeat(40), '2026-12-17T12:00:00.000Z')],
    });
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:aaaaaaaaaaaaaaaaaaaa', rulesVersion, mode: 'incremental',
      defaultTipOid: '2'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [bucketRow('2026-12-18', 20)], prs: [prRow(99, 20, 'a'.repeat(40), '2026-12-18T12:00:00.000Z')],
    });
    const series = await store.readSeries({ scope: scopeA, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day', limit: 10 });
    expect(series.items.map((b) => [b.bucketStart, b.byClass.prod.added])).toEqual([['2026-12-17', 10], ['2026-12-18', 20]]);
    const prs = await store.readPrs({ scope: scopeA, cloneId, rulesVersion, limit: 10 });
    expect(prs.items).toHaveLength(1);
    expect(prs.items[0]?.byClass?.prod.added).toBe(20);
    const pinnedOld = await store.readSeries({
      scope: scopeA, cloneId, rulesVersion, basis: 'default_branch', granularity: 'day',
      pinnedGenerationId: 'gen:zzzzzzzzzzzzzzzzzzzz', limit: 10,
    });
    expect(pinnedOld.items.map((b) => b.bucketStart)).toEqual(['2026-12-17']);
  });

  it('readSummary_honours_from_to_window_filters', async () => {
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-31T23:59:59.000Z',
      commits: [],
      buckets: [bucketRow('2026-12-01', 10), bucketRow('2026-12-15', 20), bucketRow('2026-12-31', 40)],
      prs: [
        prRow(1, 10, '1'.repeat(40), '2026-12-09T23:59:59.999Z'),
        prRow(2, 10, '2'.repeat(40), '2026-12-10T00:00:00.000Z'),
        prRow(3, 10, '3'.repeat(40), '2026-12-20T18:30:00.000Z'),
        prRow(4, 10, '4'.repeat(40), '2026-12-20T23:59:59.999Z'),
        prRow(5, 10, '5'.repeat(40), '2026-12-21T00:00:00.000Z'),
      ],
    });
    const ranged = await store.readSummary({
      scope: scopeA, cloneId, rulesVersion, basis: 'default_branch', from: '2026-12-10', to: '2026-12-20',
    });
    expect(ranged?.byClass.prod.added).toBe(20);
    expect(ranged?.commitCount).toBe(1);
    expect(ranged?.prCounts.merged).toBe(3);
    const rangedPrs = await store.readPrs({
      scope: scopeA, cloneId, rulesVersion, from: '2026-12-10', to: '2026-12-20', limit: 10,
    });
    expect(rangedPrs.items.map((p) => p.prNumber)).toEqual([4, 3, 2]);
    const exactUpper = await store.readPrs({
      scope: scopeA, cloneId, rulesVersion, from: '2026-12-20T00:00:00.000Z', to: '2026-12-20T18:30:00.000Z', limit: 10,
    });
    expect(exactUpper.items.map((p) => p.prNumber)).toEqual([3]);
    const all = await store.readSummary({ scope: scopeA, cloneId, rulesVersion, basis: 'default_branch' });
    expect(all?.byClass.prod.added).toBe(70);
    expect(all?.prCounts.merged).toBe(5);
  });

  it('readPrs_breaks_same_generation_head_oid_ties_deterministically', async () => {
    await store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId: 'gen:0000000001', rulesVersion, mode: 'full_reproject',
      defaultTipOid: '1'.repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [],
      prs: [
        prRow(42, 10, '1'.repeat(40), '2026-12-18T10:00:00.000Z'),
        prRow(42, 20, '2'.repeat(40), '2026-12-18T11:00:00.000Z'),
        prRow(42, 30, 'f'.repeat(40), '2026-12-18T11:00:00.000Z'),
      ],
    });
    const page = await store.readPrs({ scope: scopeA, cloneId, rulesVersion, limit: 10 });
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.headOid).toBe('f'.repeat(40));
    expect(page.items[0]?.byClass?.prod.added).toBe(30);
    const detail = await store.readPrDetail({ scope: scopeA, cloneId, rulesVersion, prNumber: 42 });
    expect(detail?.headOid).toBe('f'.repeat(40));
  });

  it('concurrent_distinct_generation_writes_do_not_collide_on_seq', async () => {
    const ids = ['gen:concurrent-1', 'gen:concurrent-2', 'gen:concurrent-3', 'gen:concurrent-4'];
    await Promise.all(ids.map((generationId, idx) => store.writeGenerationSloc({
      scope: scopeA, cloneId, generationId, rulesVersion, mode: 'incremental',
      defaultTipOid: String(idx + 1).repeat(40), maxCommitterUtc: '2026-12-18T12:00:00.000Z',
      commits: [], buckets: [bucketRow(`2026-12-1${idx + 1}`, (idx + 1) * 10)], prs: [],
    })));
    const rows = await db.select({ generationId: liveGitSlocGenerations.generationId, seq: liveGitSlocGenerations.seq })
      .from(liveGitSlocGenerations)
      .where(eq(liveGitSlocGenerations.tenantId, tenantA));
    expect(rows).toHaveLength(ids.length);
    expect(rows.map((r) => r.seq).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(new Set(rows.map((r) => r.generationId))).toEqual(new Set(ids));
  });
});
