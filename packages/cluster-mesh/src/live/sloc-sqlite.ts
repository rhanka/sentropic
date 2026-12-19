// SQLite companion tables for Git Live SLOC projections (DESIGN-r4 SLOC-3b).
import type { StorageScope } from '../storage/contracts.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import { backendScopeKey } from '../storage/backend.js';
import type { SqliteEngine } from '../storage/sqlite/engine.js';
import type {
  LiveSlocPrDetailQuery, LiveSlocPrRecord, LiveSlocPrsPage, LiveSlocPrsQuery, LiveSlocSeriesPage,
  LiveSlocSeriesQuery, LiveSlocStorePort, LiveSlocSummaryQuery, LiveSlocSummaryResult,
  LiveSlocWatermarkRecord, SlocCoverageState, WriteGenerationSlocInput,
} from './sloc-port.js';
import { COV_RANK, emptyByClass, LIVE_SLOC_SQLITE_DDL, mapBucketRow, mapPrRow, sumTotals } from './sloc-sqlite-schema.js';
const isBusy = (e: unknown): boolean => /busy|locked/i.test((e as Error)?.message ?? '');

export class LiveSqliteSlocStore implements LiveSlocStorePort {
  constructor(private readonly engine: SqliteEngine, private readonly clock: () => string = () => new Date().toISOString()) {
    this.engine.db.exec(LIVE_SLOC_SQLITE_DDL);
  }

  #inImmediateTx<T>(fn: () => T): T {
    const db = this.engine.db;
    try { db.exec('BEGIN IMMEDIATE'); } catch (e) {
      if (!isBusy(e)) throw e;
      throw new CanonicalOwnershipError('instance-busy', `SQLite SLOC tx busy: ${(e as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      const result = fn();
      this.engine.assertOwnership();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }

  #resolveWindow(scope: StorageScope, cloneId: string, rulesVersion: string, pinned?: string) {
    const wm = this.readWatermark(scope, cloneId, rulesVersion);
    const target = pinned ?? wm?.activeGenerationId ?? null;
    if (!target) return null;
    const floor = wm && target >= wm.floorGenerationId ? wm.floorGenerationId : '';
    return { scopeKey: backendScopeKey(scope), target, floor };
  }

  writeGenerationSloc(input: WriteGenerationSlocInput): LiveSlocWatermarkRecord {
    const scopeKey = backendScopeKey(input.scope);
    const now = this.clock();
    return this.#inImmediateTx(() => {
      const db = this.engine.db;
      const prior = db.prepare(
        `SELECT floor_generation_id FROM cm_live_sloc_watermarks WHERE scope_key = ? AND clone_id = ? AND rules_version = ?`,
      ).get(scopeKey, input.cloneId, input.rulesVersion) as { floor_generation_id: string } | undefined;
      const floor = input.mode === 'incremental' && prior ? prior.floor_generation_id : input.generationId;
      const insC = db.prepare(`INSERT INTO cm_live_sloc_commits VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const c of input.commits) {
        insC.run(scopeKey, input.cloneId, input.generationId, c.commitOid, input.rulesVersion, c.committerUtc,
          c.dayKey, c.weekKey, c.monthKey, c.isDefaultFirstParent ? 1 : 0, JSON.stringify(c.byClass), c.reclassifiedFiles);
      }
      const insB = db.prepare(`INSERT INTO cm_live_sloc_buckets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const b of input.buckets) {
        insB.run(scopeKey, input.cloneId, input.generationId, b.basis, b.granularity, b.bucketStart, input.rulesVersion,
          b.commitCount, b.prCount, JSON.stringify(b.byClass), b.coverageState, b.coverageReason, b.updatedAt);
      }
      const insP = db.prepare(`INSERT INTO cm_live_sloc_prs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const p of input.prs) {
        insP.run(scopeKey, input.cloneId, input.generationId, p.repoOwner, p.repoName, p.prNumber, p.headOid,
          input.rulesVersion, p.baseOid, p.mergeOid, p.state, p.isDraft ? 1 : 0, p.mergeStrategy, p.updatedAt, p.mergedAt,
          p.attributionStatus, p.derivation, p.byClass ? JSON.stringify(p.byClass) : null, p.reclassifiedFiles, p.coverageState, p.coverageReason);
      }
      db.prepare(`INSERT INTO cm_live_sloc_watermarks VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(scope_key, clone_id, rules_version) DO UPDATE SET active_generation_id=excluded.active_generation_id,
          floor_generation_id=excluded.floor_generation_id, default_tip_oid=excluded.default_tip_oid,
          max_committer_utc=excluded.max_committer_utc, updated_at=excluded.updated_at`)
        .run(scopeKey, input.cloneId, input.rulesVersion, input.generationId, floor, input.defaultTipOid, input.maxCommitterUtc, now);
      return { cloneId: input.cloneId, rulesVersion: input.rulesVersion, activeGenerationId: input.generationId, floorGenerationId: floor, defaultTipOid: input.defaultTipOid, maxCommitterUtc: input.maxCommitterUtc, updatedAt: now };
    });
  }

  readWatermark(scope: StorageScope, cloneId: string, rulesVersion: string): LiveSlocWatermarkRecord | null {
    this.engine.assertOwnership();
    const r = this.engine.db.prepare(
      `SELECT * FROM cm_live_sloc_watermarks WHERE scope_key = ? AND clone_id = ? AND rules_version = ?`,
    ).get(backendScopeKey(scope), cloneId, rulesVersion) as Record<string, string | null> | undefined;
    return r ? { cloneId: r.clone_id!, rulesVersion: r.rules_version!, activeGenerationId: r.active_generation_id!, floorGenerationId: r.floor_generation_id!, defaultTipOid: r.default_tip_oid, maxCommitterUtc: r.max_committer_utc, updatedAt: r.updated_at! } : null;
  }

  readSeries(q: LiveSlocSeriesQuery): LiveSlocSeriesPage {
    this.engine.assertOwnership();
    const w = this.#resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const rows = this.engine.db.prepare(`WITH latest AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY basis, granularity, bucket_start ORDER BY generation_id DESC) AS rn
      FROM cm_live_sloc_buckets WHERE scope_key=? AND clone_id=? AND rules_version=? AND basis=? AND granularity=? AND generation_id>=? AND generation_id<=?
    ) SELECT * FROM latest WHERE rn=1 AND (? IS NULL OR bucket_start>=?) AND (? IS NULL OR bucket_start<=?) AND (? IS NULL OR bucket_start>?)
      ORDER BY bucket_start ASC LIMIT ?`).all(w.scopeKey, q.cloneId, q.rulesVersion, q.basis, q.granularity, w.floor, w.target,
      q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null, q.afterBucketStart ?? null, q.afterBucketStart ?? null, q.limit + 1) as Array<Record<string, unknown>>;
    return { generationId: w.target, items: rows.slice(0, q.limit).map(mapBucketRow), hasMore: rows.length > q.limit };
  }

  readPrs(q: LiveSlocPrsQuery): LiveSlocPrsPage {
    this.engine.assertOwnership();
    const w = this.#resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const st = q.state && q.state !== 'all' ? q.state : null;
    const rows = this.engine.db.prepare(`WITH latest AS (
      SELECT *, ROW_NUMBER() OVER (PARTITION BY repo_owner, repo_name, pr_number, head_oid ORDER BY generation_id DESC) AS rn
      FROM cm_live_sloc_prs WHERE scope_key=? AND clone_id=? AND rules_version=? AND generation_id>=? AND generation_id<=?
    ) SELECT * FROM latest WHERE rn=1 AND (? IS NULL OR state=?) AND (? IS NULL OR updated_at>=?) AND (? IS NULL OR updated_at<=?)
      AND (? IS NULL OR updated_at<? OR (updated_at=? AND pr_number>?)) ORDER BY updated_at DESC, pr_number ASC LIMIT ?`)
      .all(w.scopeKey, q.cloneId, q.rulesVersion, w.floor, w.target, st, st, q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null,
        q.after?.updatedAt ?? null, q.after?.updatedAt ?? null, q.after?.updatedAt ?? null, q.after?.prNumber ?? 0, q.limit + 1) as Array<Record<string, unknown>>;
    return { generationId: w.target, items: rows.slice(0, q.limit).map(mapPrRow), hasMore: rows.length > q.limit };
  }

  readPrDetail(q: LiveSlocPrDetailQuery): LiveSlocPrRecord | null {
    this.engine.assertOwnership();
    const w = this.#resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return null;
    const row = this.engine.db.prepare(`SELECT * FROM cm_live_sloc_prs WHERE scope_key=? AND clone_id=? AND rules_version=? AND pr_number=?
      AND (? IS NULL OR head_oid=?) AND generation_id>=? AND generation_id<=? ORDER BY generation_id DESC, updated_at DESC LIMIT 1`)
      .get(w.scopeKey, q.cloneId, q.rulesVersion, q.prNumber, q.headOid ?? null, q.headOid ?? null, w.floor, w.target) as Record<string, unknown> | undefined;
    return row ? mapPrRow(row) : null;
  }

  readSummary(q: LiveSlocSummaryQuery): LiveSlocSummaryResult | null {
    const series = this.readSeries({ ...q, granularity: 'day', limit: 100_000 });
    if (!series.generationId) return null;
    const prs = this.readPrs({ scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, pinnedGenerationId: series.generationId, limit: 100_000 });
    let commitCount = 0; let byClass = emptyByClass(); let coverageState: SlocCoverageState = 'current'; let coverageReason: string | null = null;
    for (const b of series.items) {
      commitCount += b.commitCount;
      byClass = { prod: sumTotals(byClass.prod, b.byClass.prod), test: sumTotals(byClass.test, b.byClass.test), docs: sumTotals(byClass.docs, b.byClass.docs), generated: sumTotals(byClass.generated, b.byClass.generated) };
      if (COV_RANK[b.coverageState] > COV_RANK[coverageState]) { coverageState = b.coverageState; coverageReason = b.coverageReason; }
    }
    const prCounts = { open: 0, merged: 0, closed: 0 };
    for (const pr of prs.items) prCounts[pr.state] += 1;
    return { cloneId: q.cloneId, rulesVersion: q.rulesVersion, generationId: series.generationId, basis: q.basis, commitCount, prCounts, byClass, coverageState, coverageReason };
  }
}
