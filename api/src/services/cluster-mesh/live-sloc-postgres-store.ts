import { and, eq, sql } from 'drizzle-orm';
import type { StorageScope } from '../../../../packages/cluster-mesh/src/storage/contracts';
import type {
  LiveSlocPrDetailQuery, LiveSlocPrRecord, LiveSlocPrsPage, LiveSlocPrsQuery, LiveSlocSeriesPage,
  LiveSlocSeriesQuery, LiveSlocStorePort, LiveSlocSummaryQuery, LiveSlocSummaryResult,
  LiveSlocWatermarkRecord, SlocCoverageState, WriteGenerationSlocInput,
} from '../../../../packages/cluster-mesh/src/live/sloc-port';
import { db } from '../../db/client';
import { liveGitSlocBuckets, liveGitSlocCommits, liveGitSlocPrs, liveGitSlocWatermarks } from '../../db/live-sloc-schema';
import { addByClass, COV_RANK, emptyByClass, mapPgBucket, mapPgPr, toIso, toOptIso } from './live-sloc-mappers';

export class PostgresLiveSlocStore implements LiveSlocStorePort {
  constructor(private readonly database = db) {}

  async writeGenerationSloc(input: WriteGenerationSlocInput): Promise<LiveSlocWatermarkRecord> {
    const tenantId = input.scope.tenantId;
    const now = new Date();
    return this.database.transaction(async (tx) => {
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
        })));
      }
      if (input.buckets.length) {
        await tx.insert(liveGitSlocBuckets).values(input.buckets.map((b) => ({
          tenantId, cloneId: input.cloneId, generationId: input.generationId, basis: b.basis,
          granularity: b.granularity, bucketStart: b.bucketStart, rulesVersion: input.rulesVersion,
          commitCount: b.commitCount, prCount: b.prCount, byClass: b.byClass,
          coverageState: b.coverageState, coverageReason: b.coverageReason, updatedAt: new Date(b.updatedAt),
        })));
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
        })));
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
    return { tenantId: scope.tenantId, target, floor: wm && target >= wm.floorGenerationId ? wm.floorGenerationId : '' };
  }

  async readSeries(q: LiveSlocSeriesQuery): Promise<LiveSlocSeriesPage> {
    const w = await this.resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const { rows } = await this.database.execute(sql`
      WITH latest AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY basis, granularity, bucket_start ORDER BY generation_id DESC) AS rn
        FROM control.live_git_sloc_buckets
        WHERE tenant_id = ${w.tenantId} AND clone_id = ${q.cloneId} AND rules_version = ${q.rulesVersion}
          AND basis = ${q.basis} AND granularity = ${q.granularity} AND generation_id >= ${w.floor} AND generation_id <= ${w.target}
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
    const afterTs = q.after?.updatedAt ?? null;
    const afterPr = q.after?.prNumber ?? 0;
    const { rows } = await this.database.execute(sql`
      WITH latest AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY repo_owner, repo_name, pr_number, head_oid ORDER BY generation_id DESC) AS rn
        FROM control.live_git_sloc_prs WHERE tenant_id = ${w.tenantId} AND clone_id = ${q.cloneId}
          AND rules_version = ${q.rulesVersion} AND generation_id >= ${w.floor} AND generation_id <= ${w.target}
      ) SELECT * FROM latest WHERE rn = 1 AND (${st}::text IS NULL OR state = ${st})
        AND (${q.from ?? null}::timestamptz IS NULL OR updated_at >= ${q.from ?? null}::timestamptz)
        AND (${q.to ?? null}::timestamptz IS NULL OR updated_at <= ${q.to ?? null}::timestamptz)
        AND (${afterTs}::timestamptz IS NULL OR updated_at < ${afterTs}::timestamptz OR (updated_at = ${afterTs}::timestamptz AND pr_number > ${afterPr}))
      ORDER BY updated_at DESC, pr_number ASC LIMIT ${q.limit + 1}`);
    const list = rows as Array<Record<string, unknown>>;
    return { generationId: w.target, items: list.slice(0, q.limit).map(mapPgPr), hasMore: list.length > q.limit };
  }

  async readPrDetail(q: LiveSlocPrDetailQuery): Promise<LiveSlocPrRecord | null> {
    const w = await this.resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return null;
    const { rows } = await this.database.execute(sql`
      SELECT * FROM control.live_git_sloc_prs WHERE tenant_id = ${w.tenantId} AND clone_id = ${q.cloneId}
        AND rules_version = ${q.rulesVersion} AND pr_number = ${q.prNumber}
        AND (${q.headOid ?? null}::text IS NULL OR head_oid = ${q.headOid ?? null})
        AND generation_id >= ${w.floor} AND generation_id <= ${w.target}
      ORDER BY generation_id DESC, updated_at DESC LIMIT 1`);
    return rows.length ? mapPgPr(rows[0] as Record<string, unknown>) : null;
  }

  async readSummary(q: LiveSlocSummaryQuery): Promise<LiveSlocSummaryResult | null> {
    const series = await this.readSeries({ ...q, granularity: 'day', limit: 100_000 });
    if (!series.generationId) return null;
    const prs = await this.readPrs({ scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, pinnedGenerationId: series.generationId, limit: 100_000 });
    let commitCount = 0; let byClass = emptyByClass(); let coverageState: SlocCoverageState = 'current'; let coverageReason: string | null = null;
    for (const b of series.items) {
      commitCount += b.commitCount; byClass = addByClass(byClass, b.byClass);
      if (COV_RANK[b.coverageState] > COV_RANK[coverageState]) { coverageState = b.coverageState; coverageReason = b.coverageReason; }
    }
    const prCounts = { open: 0, merged: 0, closed: 0 };
    for (const pr of prs.items) prCounts[pr.state] += 1;
    return { cloneId: q.cloneId, rulesVersion: q.rulesVersion, generationId: series.generationId, basis: q.basis, commitCount, prCounts, byClass, coverageState, coverageReason };
  }
}
