import { and, eq, sql } from 'drizzle-orm';
import type { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import type { StorageScope } from '../../../../packages/cluster-mesh/src/storage/contracts';
import type {
  LiveSlocPrDetailQuery, LiveSlocPrRecord, LiveSlocPrsPage, LiveSlocPrsQuery, LiveSlocSeriesPage,
  LiveSlocSeriesQuery, LiveSlocStorePort, LiveSlocSummaryQuery, LiveSlocSummaryResult,
  LiveSlocWatermarkRecord, SlocCoverageState, WriteGenerationSlocInput,
} from '../../../../packages/cluster-mesh/src/live/sloc-port';
import { db } from '../../db/client';
import { liveGitSlocBuckets, liveGitSlocCommits, liveGitSlocGenerations, liveGitSlocPrs, liveGitSlocWatermarks } from '../../db/live-sloc-schema';
import { addByClass, COV_RANK, emptyByClass, mapPgBucket, mapPgPr, normalizeFromBound, normalizeToBound, toIso, toOptIso } from './live-sloc-mappers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyPgTx = PgTransaction<NodePgQueryResultHKT, any, any>;

export class PostgresLiveSlocStore implements LiveSlocStorePort {
  constructor(private readonly database = db) {}

  // Generation ids are random (gen-<hex>); ordering must use the allocated write
  // sequence, never lexicographic text comparison.
  private async generationSeq(tx: AnyPgTx, tenantId: string, cloneId: string, rulesVersion: string, generationId: string): Promise<number> {
    // Serialize seq allocation per (tenant, clone, rules_version) inside the tx so
    // concurrent writers for distinct generation_ids cannot collide on seq unique.
    const lockKey = `live-sloc-gen:${JSON.stringify([tenantId, cloneId, rulesVersion])}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`);
    const [existing] = await tx.select({ seq: liveGitSlocGenerations.seq })
      .from(liveGitSlocGenerations)
      .where(and(eq(liveGitSlocGenerations.tenantId, tenantId), eq(liveGitSlocGenerations.cloneId, cloneId),
        eq(liveGitSlocGenerations.rulesVersion, rulesVersion), eq(liveGitSlocGenerations.generationId, generationId)));
    if (existing) return existing.seq;
    const [max] = await tx.select({ maxSeq: sql<number>`COALESCE(MAX(${liveGitSlocGenerations.seq}), 0)` })
      .from(liveGitSlocGenerations)
      .where(and(eq(liveGitSlocGenerations.tenantId, tenantId), eq(liveGitSlocGenerations.cloneId, cloneId),
        eq(liveGitSlocGenerations.rulesVersion, rulesVersion)));
    const seq = Number(max?.maxSeq ?? 0) + 1;
    await tx.insert(liveGitSlocGenerations)
      .values({ tenantId, cloneId, rulesVersion, generationId, seq })
      .onConflictDoNothing({
        target: [liveGitSlocGenerations.tenantId, liveGitSlocGenerations.cloneId,
          liveGitSlocGenerations.rulesVersion, liveGitSlocGenerations.generationId],
      });
    const [row] = await tx.select({ seq: liveGitSlocGenerations.seq })
      .from(liveGitSlocGenerations)
      .where(and(eq(liveGitSlocGenerations.tenantId, tenantId), eq(liveGitSlocGenerations.cloneId, cloneId),
        eq(liveGitSlocGenerations.rulesVersion, rulesVersion), eq(liveGitSlocGenerations.generationId, generationId)));
    return row.seq;
  }

  private async seqOf(tenantId: string, cloneId: string, rulesVersion: string, generationId: string): Promise<number | null> {
    const [row] = await this.database.select({ seq: liveGitSlocGenerations.seq })
      .from(liveGitSlocGenerations)
      .where(and(eq(liveGitSlocGenerations.tenantId, tenantId), eq(liveGitSlocGenerations.cloneId, cloneId),
        eq(liveGitSlocGenerations.rulesVersion, rulesVersion), eq(liveGitSlocGenerations.generationId, generationId)));
    return row ? row.seq : null;
  }

  async writeGenerationSloc(input: WriteGenerationSlocInput): Promise<LiveSlocWatermarkRecord> {
    const tenantId = input.scope.tenantId;
    const now = new Date();
    return this.database.transaction(async (tx) => {
      // Allocates the write-sequence row for this generation inside the transaction.
      await this.generationSeq(tx, tenantId, input.cloneId, input.rulesVersion, input.generationId);
      const [prior] = await tx.select({ floor: liveGitSlocWatermarks.floorGenerationId })
        .from(liveGitSlocWatermarks)
        .where(and(eq(liveGitSlocWatermarks.tenantId, tenantId), eq(liveGitSlocWatermarks.cloneId, input.cloneId),
          eq(liveGitSlocWatermarks.rulesVersion, input.rulesVersion)));
      const floor = input.mode === 'incremental' && prior ? prior.floor : input.generationId;
      if (input.commits.length) {
        await tx.insert(liveGitSlocCommits).values(input.commits.map((c) => ({
          tenantId, cloneId: input.cloneId, generationId: input.generationId, commitOid: c.commitOid,
          rulesVersion: input.rulesVersion, committerUtc: new Date(c.committerUtc), dayKey: c.dayKey,
          weekKey: c.weekKey, monthKey: c.monthKey, isDefaultFirstParent: c.isDefaultFirstParent,
          byClass: c.byClass, reclassifiedFiles: c.reclassifiedFiles,
        }))).onConflictDoUpdate({
          target: [liveGitSlocCommits.tenantId, liveGitSlocCommits.cloneId, liveGitSlocCommits.generationId,
            liveGitSlocCommits.commitOid, liveGitSlocCommits.rulesVersion],
          set: { committerUtc: sql`excluded.committer_utc`, dayKey: sql`excluded.day_key`, weekKey: sql`excluded.week_key`,
            monthKey: sql`excluded.month_key`, isDefaultFirstParent: sql`excluded.is_default_first_parent`,
            byClass: sql`excluded.by_class`, reclassifiedFiles: sql`excluded.reclassified_files` },
        });
      }
      if (input.buckets.length) {
        await tx.insert(liveGitSlocBuckets).values(input.buckets.map((b) => ({
          tenantId, cloneId: input.cloneId, generationId: input.generationId, basis: b.basis,
          granularity: b.granularity, bucketStart: b.bucketStart, rulesVersion: input.rulesVersion,
          commitCount: b.commitCount, prCount: b.prCount, byClass: b.byClass,
          coverageState: b.coverageState, coverageReason: b.coverageReason, updatedAt: new Date(b.updatedAt),
        }))).onConflictDoUpdate({
          target: [liveGitSlocBuckets.tenantId, liveGitSlocBuckets.cloneId, liveGitSlocBuckets.generationId,
            liveGitSlocBuckets.basis, liveGitSlocBuckets.granularity, liveGitSlocBuckets.bucketStart, liveGitSlocBuckets.rulesVersion],
          set: { commitCount: sql`excluded.commit_count`, prCount: sql`excluded.pr_count`, byClass: sql`excluded.by_class`,
            coverageState: sql`excluded.coverage_state`, coverageReason: sql`excluded.coverage_reason`, updatedAt: sql`excluded.updated_at` },
        });
      }
      if (input.prs.length) {
        await tx.insert(liveGitSlocPrs).values(input.prs.map((p) => ({
          tenantId, cloneId: input.cloneId, generationId: input.generationId, repoOwner: p.repoOwner,
          repoName: p.repoName, prNumber: p.prNumber, headOid: p.headOid, rulesVersion: input.rulesVersion,
          baseOid: p.baseOid, mergeOid: p.mergeOid, state: p.state, isDraft: p.isDraft,
          mergeStrategy: p.mergeStrategy, updatedAt: new Date(p.updatedAt),
          mergedAt: p.mergedAt ? new Date(p.mergedAt) : null, attributionStatus: p.attributionStatus,
          derivation: p.derivation, byClass: p.byClass, reclassifiedFiles: p.reclassifiedFiles,
          coverageState: p.coverageState, coverageReason: p.coverageReason,
        }))).onConflictDoUpdate({
          target: [liveGitSlocPrs.tenantId, liveGitSlocPrs.cloneId, liveGitSlocPrs.generationId, liveGitSlocPrs.repoOwner,
            liveGitSlocPrs.repoName, liveGitSlocPrs.prNumber, liveGitSlocPrs.headOid, liveGitSlocPrs.rulesVersion],
          set: { baseOid: sql`excluded.base_oid`, mergeOid: sql`excluded.merge_oid`, state: sql`excluded.state`,
            isDraft: sql`excluded.is_draft`, mergeStrategy: sql`excluded.merge_strategy`, updatedAt: sql`excluded.updated_at`,
            mergedAt: sql`excluded.merged_at`, attributionStatus: sql`excluded.attribution_status`, derivation: sql`excluded.derivation`,
            byClass: sql`excluded.by_class`, reclassifiedFiles: sql`excluded.reclassified_files`,
            coverageState: sql`excluded.coverage_state`, coverageReason: sql`excluded.coverage_reason` },
        });
      }
      await tx.insert(liveGitSlocWatermarks).values({
        tenantId, cloneId: input.cloneId, rulesVersion: input.rulesVersion, activeGenerationId: input.generationId,
        floorGenerationId: floor, defaultTipOid: input.defaultTipOid,
        maxCommitterUtc: input.maxCommitterUtc ? new Date(input.maxCommitterUtc) : null, updatedAt: now,
      }).onConflictDoUpdate({
        target: [liveGitSlocWatermarks.tenantId, liveGitSlocWatermarks.cloneId, liveGitSlocWatermarks.rulesVersion],
        set: { activeGenerationId: input.generationId, floorGenerationId: floor, defaultTipOid: input.defaultTipOid,
          maxCommitterUtc: input.maxCommitterUtc ? new Date(input.maxCommitterUtc) : null, updatedAt: now },
      });
      return { cloneId: input.cloneId, rulesVersion: input.rulesVersion, activeGenerationId: input.generationId,
        floorGenerationId: floor, defaultTipOid: input.defaultTipOid, maxCommitterUtc: input.maxCommitterUtc, updatedAt: now.toISOString() };
    });
  }

  async readWatermark(scope: StorageScope, cloneId: string, rulesVersion: string): Promise<LiveSlocWatermarkRecord | null> {
    const [r] = await this.database.select().from(liveGitSlocWatermarks).where(and(
      eq(liveGitSlocWatermarks.tenantId, scope.tenantId), eq(liveGitSlocWatermarks.cloneId, cloneId),
      eq(liveGitSlocWatermarks.rulesVersion, rulesVersion)));
    return r ? { cloneId: r.cloneId, rulesVersion: r.rulesVersion, activeGenerationId: r.activeGenerationId,
      floorGenerationId: r.floorGenerationId, defaultTipOid: r.defaultTipOid,
      maxCommitterUtc: toOptIso(r.maxCommitterUtc), updatedAt: toIso(r.updatedAt) } : null;
  }

  private async resolveWindow(scope: StorageScope, cloneId: string, rulesVersion: string, pinned?: string) {
    const wm = await this.readWatermark(scope, cloneId, rulesVersion);
    const target = pinned ?? wm?.activeGenerationId ?? null;
    if (!target) return null;
    const targetSeq = await this.seqOf(scope.tenantId, cloneId, rulesVersion, target);
    if (targetSeq === null) return null;
    let floorSeq = 0;
    if (wm) {
      const floor = await this.seqOf(scope.tenantId, cloneId, rulesVersion, wm.floorGenerationId);
      if (floor !== null && floor <= targetSeq) floorSeq = floor;
    }
    return { tenantId: scope.tenantId, target, targetSeq, floorSeq };
  }

  async readSeries(q: LiveSlocSeriesQuery): Promise<LiveSlocSeriesPage> {
    const w = await this.resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const { rows } = await this.database.execute(sql`
      WITH latest AS (
        SELECT b.*, ROW_NUMBER() OVER (PARTITION BY basis, granularity, bucket_start ORDER BY g.seq DESC) AS rn
        FROM control.live_git_sloc_buckets b
        JOIN control.live_git_sloc_generations g
          ON g.tenant_id = b.tenant_id AND g.clone_id = b.clone_id AND g.rules_version = b.rules_version AND g.generation_id = b.generation_id
        WHERE b.tenant_id = ${w.tenantId} AND b.clone_id = ${q.cloneId} AND b.rules_version = ${q.rulesVersion}
          AND b.basis = ${q.basis} AND b.granularity = ${q.granularity} AND g.seq >= ${w.floorSeq} AND g.seq <= ${w.targetSeq}
      ) SELECT * FROM latest WHERE rn = 1
        AND (${q.from ?? null}::text IS NULL OR bucket_start >= ${q.from ?? null})
        AND (${q.to ?? null}::text IS NULL OR bucket_start <= ${q.to ?? null})
        AND (${q.afterBucketStart ?? null}::text IS NULL OR bucket_start > ${q.afterBucketStart ?? null})
      ORDER BY bucket_start ASC LIMIT ${q.limit + 1}`);
    const list = rows as Array<Record<string, unknown>>;
    return { generationId: w.target, items: list.slice(0, q.limit).map(mapPgBucket), hasMore: list.length > q.limit };
  }

  async readPrs(q: LiveSlocPrsQuery): Promise<LiveSlocPrsPage> {
    const w = await this.resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const st = q.state && q.state !== 'all' ? q.state : null;
    const fromBound = normalizeFromBound(q.from);
    const toBound = normalizeToBound(q.to);
    const afterTs = q.after?.updatedAt ?? null;
    const afterPr = q.after?.prNumber ?? 0;
    const { rows } = await this.database.execute(sql`
      WITH latest AS (
        SELECT p.*, ROW_NUMBER() OVER (PARTITION BY repo_owner, repo_name, pr_number ORDER BY g.seq DESC, p.updated_at DESC, p.head_oid DESC) AS rn
        FROM control.live_git_sloc_prs p
        JOIN control.live_git_sloc_generations g
          ON g.tenant_id = p.tenant_id AND g.clone_id = p.clone_id AND g.rules_version = p.rules_version AND g.generation_id = p.generation_id
        WHERE p.tenant_id = ${w.tenantId} AND p.clone_id = ${q.cloneId}
          AND p.rules_version = ${q.rulesVersion} AND g.seq >= ${w.floorSeq} AND g.seq <= ${w.targetSeq}
      ) SELECT * FROM latest WHERE rn = 1 AND (${st}::text IS NULL OR state = ${st})
        AND (${fromBound}::timestamptz IS NULL OR updated_at >= ${fromBound}::timestamptz)
        AND (${toBound.exclusive}::timestamptz IS NULL OR updated_at < ${toBound.exclusive}::timestamptz)
        AND (${toBound.inclusive}::timestamptz IS NULL OR updated_at <= ${toBound.inclusive}::timestamptz)
        AND (${afterTs}::timestamptz IS NULL OR updated_at < ${afterTs}::timestamptz OR (updated_at = ${afterTs}::timestamptz AND pr_number > ${afterPr}))
      ORDER BY updated_at DESC, pr_number ASC LIMIT ${q.limit + 1}`);
    const list = rows as Array<Record<string, unknown>>;
    return { generationId: w.target, items: list.slice(0, q.limit).map(mapPgPr), hasMore: list.length > q.limit };
  }

  async readPrDetail(q: LiveSlocPrDetailQuery): Promise<LiveSlocPrRecord | null> {
    const w = await this.resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return null;
    const { rows } = await this.database.execute(sql`
      SELECT p.* FROM control.live_git_sloc_prs p
      JOIN control.live_git_sloc_generations g
        ON g.tenant_id = p.tenant_id AND g.clone_id = p.clone_id AND g.rules_version = p.rules_version AND g.generation_id = p.generation_id
      WHERE p.tenant_id = ${w.tenantId} AND p.clone_id = ${q.cloneId}
        AND p.rules_version = ${q.rulesVersion} AND p.pr_number = ${q.prNumber}
        AND (${q.headOid ?? null}::text IS NULL OR p.head_oid = ${q.headOid ?? null})
        AND g.seq >= ${w.floorSeq} AND g.seq <= ${w.targetSeq}
      ORDER BY g.seq DESC, p.updated_at DESC, p.head_oid DESC LIMIT 1`);
    return rows.length ? mapPgPr(rows[0] as Record<string, unknown>) : null;
  }

  async readSummary(q: LiveSlocSummaryQuery): Promise<LiveSlocSummaryResult | null> {
    const base = { scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, basis: q.basis, from: q.from, to: q.to };
    const first = await this.readSeries({ ...base, granularity: 'day', limit: 100 });
    if (!first.generationId) return null;
    const pinned = first.generationId;
    let commitCount = 0; let byClass = emptyByClass(); let coverageState: SlocCoverageState = 'current'; let coverageReason: string | null = null;
    let afterBucketStart: string | undefined;
    for (;;) {
      const page = afterBucketStart === undefined
        ? first
        : await this.readSeries({ ...base, granularity: 'day', pinnedGenerationId: pinned, afterBucketStart, limit: 100 });
      for (const b of page.items) {
        commitCount += b.commitCount; byClass = addByClass(byClass, b.byClass);
        if (COV_RANK[b.coverageState] > COV_RANK[coverageState]) { coverageState = b.coverageState; coverageReason = b.coverageReason; }
      }
      if (!page.hasMore) break;
      afterBucketStart = page.items[page.items.length - 1]!.bucketStart;
    }
    const prCounts = { open: 0, merged: 0, closed: 0 };
    let after: { updatedAt: string; prNumber: number } | undefined;
    for (;;) {
      const page = await this.readPrs({ scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, pinnedGenerationId: pinned, from: q.from, to: q.to, after, limit: 100 });
      for (const pr of page.items) prCounts[pr.state] += 1;
      if (!page.hasMore) break;
      const last = page.items[page.items.length - 1]!;
      after = { updatedAt: last.updatedAt, prNumber: last.prNumber };
    }
    return { cloneId: q.cloneId, rulesVersion: q.rulesVersion, generationId: pinned, basis: q.basis, commitCount, prCounts, byClass, coverageState, coverageReason };
  }
}
