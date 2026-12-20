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
import { COV_RANK, emptyByClass, LIVE_SLOC_SQLITE_DDL, mapBucketRow, mapPrRow, normalizeFromBound, normalizeToBound, sumTotals } from './sloc-sqlite-schema.js';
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

  // Generation ids are random (gen-<hex>); ordering must use the allocated write
  // sequence, never lexicographic text comparison.
  #generationSeq(scopeKey: string, cloneId: string, rulesVersion: string, generationId: string): number {
    const db = this.engine.db;
    const existing = db.prepare(
      `SELECT seq FROM cm_live_sloc_generations WHERE scope_key = ? AND clone_id = ? AND rules_version = ? AND generation_id = ?`,
    ).get(scopeKey, cloneId, rulesVersion, generationId) as { seq: number } | undefined;
    if (existing) return existing.seq;
    const max = db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS max_seq FROM cm_live_sloc_generations WHERE scope_key = ? AND clone_id = ? AND rules_version = ?`,
    ).get(scopeKey, cloneId, rulesVersion) as { max_seq: number };
    const seq = max.max_seq + 1;
    db.prepare(
      `INSERT INTO cm_live_sloc_generations (scope_key, clone_id, rules_version, generation_id, seq) VALUES (?,?,?,?,?)
       ON CONFLICT(scope_key, clone_id, rules_version, generation_id) DO NOTHING`,
    ).run(scopeKey, cloneId, rulesVersion, generationId, seq);
    const row = db.prepare(
      `SELECT seq FROM cm_live_sloc_generations WHERE scope_key = ? AND clone_id = ? AND rules_version = ? AND generation_id = ?`,
    ).get(scopeKey, cloneId, rulesVersion, generationId) as { seq: number };
    return row.seq;
  }

  #seqOf(scopeKey: string, cloneId: string, rulesVersion: string, generationId: string): number | null {
    const row = this.engine.db.prepare(
      `SELECT seq FROM cm_live_sloc_generations WHERE scope_key = ? AND clone_id = ? AND rules_version = ? AND generation_id = ?`,
    ).get(scopeKey, cloneId, rulesVersion, generationId) as { seq: number } | undefined;
    return row ? row.seq : null;
  }

  #resolveWindow(scope: StorageScope, cloneId: string, rulesVersion: string, pinned?: string) {
    const scopeKey = backendScopeKey(scope);
    const wm = this.readWatermark(scope, cloneId, rulesVersion);
    const target = pinned ?? wm?.activeGenerationId ?? null;
    if (!target) return null;
    const targetSeq = this.#seqOf(scopeKey, cloneId, rulesVersion, target);
    if (targetSeq === null) return null;
    let floorSeq = 0;
    if (wm) {
      const floor = this.#seqOf(scopeKey, cloneId, rulesVersion, wm.floorGenerationId);
      if (floor !== null && floor <= targetSeq) floorSeq = floor;
    }
    return { scopeKey, target, targetSeq, floorSeq };
  }

  writeGenerationSloc(input: WriteGenerationSlocInput): LiveSlocWatermarkRecord {
    const scopeKey = backendScopeKey(input.scope);
    const now = this.clock();
    return this.#inImmediateTx(() => {
      const db = this.engine.db;
      // Allocates the write-sequence row for this generation inside the transaction.
      this.#generationSeq(scopeKey, input.cloneId, input.rulesVersion, input.generationId);
      const prior = db.prepare(
        `SELECT floor_generation_id FROM cm_live_sloc_watermarks WHERE scope_key = ? AND clone_id = ? AND rules_version = ?`,
      ).get(scopeKey, input.cloneId, input.rulesVersion) as { floor_generation_id: string } | undefined;
      const floor = input.mode === 'incremental' && prior ? prior.floor_generation_id : input.generationId;
      const insC = db.prepare(`INSERT INTO cm_live_sloc_commits VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(scope_key, clone_id, generation_id, commit_oid, rules_version) DO UPDATE SET
          committer_utc=excluded.committer_utc, day_key=excluded.day_key, week_key=excluded.week_key,
          month_key=excluded.month_key, is_default_first_parent=excluded.is_default_first_parent,
          by_class_json=excluded.by_class_json, reclassified_files=excluded.reclassified_files`);
      for (const c of input.commits) {
        insC.run(scopeKey, input.cloneId, input.generationId, c.commitOid, input.rulesVersion, c.committerUtc,
          c.dayKey, c.weekKey, c.monthKey, c.isDefaultFirstParent ? 1 : 0, JSON.stringify(c.byClass), c.reclassifiedFiles);
      }
      const insB = db.prepare(`INSERT INTO cm_live_sloc_buckets VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(scope_key, clone_id, generation_id, basis, granularity, bucket_start, rules_version) DO UPDATE SET
          commit_count=excluded.commit_count, pr_count=excluded.pr_count, by_class_json=excluded.by_class_json,
          coverage_state=excluded.coverage_state, coverage_reason=excluded.coverage_reason, updated_at=excluded.updated_at`);
      for (const b of input.buckets) {
        insB.run(scopeKey, input.cloneId, input.generationId, b.basis, b.granularity, b.bucketStart, input.rulesVersion,
          b.commitCount, b.prCount, JSON.stringify(b.byClass), b.coverageState, b.coverageReason, b.updatedAt);
      }
      const insP = db.prepare(`INSERT INTO cm_live_sloc_prs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(scope_key, clone_id, generation_id, repo_owner, repo_name, pr_number, head_oid, rules_version) DO UPDATE SET
          base_oid=excluded.base_oid, merge_oid=excluded.merge_oid, state=excluded.state, is_draft=excluded.is_draft,
          merge_strategy=excluded.merge_strategy, updated_at=excluded.updated_at, merged_at=excluded.merged_at,
          attribution_status=excluded.attribution_status, derivation=excluded.derivation, by_class_json=excluded.by_class_json,
          reclassified_files=excluded.reclassified_files, coverage_state=excluded.coverage_state, coverage_reason=excluded.coverage_reason`);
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
      SELECT b.*, ROW_NUMBER() OVER (PARTITION BY basis, granularity, bucket_start ORDER BY g.seq DESC) AS rn
      FROM cm_live_sloc_buckets b JOIN cm_live_sloc_generations g
        ON g.scope_key = b.scope_key AND g.clone_id = b.clone_id AND g.rules_version = b.rules_version AND g.generation_id = b.generation_id
      WHERE b.scope_key=? AND b.clone_id=? AND b.rules_version=? AND b.basis=? AND b.granularity=? AND g.seq>=? AND g.seq<=?
    ) SELECT * FROM latest WHERE rn=1 AND (? IS NULL OR bucket_start>=?) AND (? IS NULL OR bucket_start<=?) AND (? IS NULL OR bucket_start>?)
      ORDER BY bucket_start ASC LIMIT ?`).all(w.scopeKey, q.cloneId, q.rulesVersion, q.basis, q.granularity, w.floorSeq, w.targetSeq,
      q.from ?? null, q.from ?? null, q.to ?? null, q.to ?? null, q.afterBucketStart ?? null, q.afterBucketStart ?? null, q.limit + 1) as Array<Record<string, unknown>>;
    return { generationId: w.target, items: rows.slice(0, q.limit).map(mapBucketRow), hasMore: rows.length > q.limit };
  }

  readPrs(q: LiveSlocPrsQuery): LiveSlocPrsPage {
    this.engine.assertOwnership();
    const w = this.#resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return { generationId: null, items: [], hasMore: false };
    const st = q.state && q.state !== 'all' ? q.state : null;
    const fromBound = normalizeFromBound(q.from);
    const toBound = normalizeToBound(q.to);
    const rows = this.engine.db.prepare(`WITH latest AS (
      SELECT p.*, ROW_NUMBER() OVER (PARTITION BY repo_owner, repo_name, pr_number ORDER BY g.seq DESC, p.updated_at DESC, p.head_oid DESC) AS rn
      FROM cm_live_sloc_prs p JOIN cm_live_sloc_generations g
        ON g.scope_key = p.scope_key AND g.clone_id = p.clone_id AND g.rules_version = p.rules_version AND g.generation_id = p.generation_id
      WHERE p.scope_key=? AND p.clone_id=? AND p.rules_version=? AND g.seq>=? AND g.seq<=?
    ) SELECT * FROM latest WHERE rn=1 AND (? IS NULL OR state=?)
      AND (? IS NULL OR updated_at>=?) AND (? IS NULL OR updated_at<?) AND (? IS NULL OR updated_at<=?)
      AND (? IS NULL OR updated_at<? OR (updated_at=? AND pr_number>?)) ORDER BY updated_at DESC, pr_number ASC LIMIT ?`)
      .all(w.scopeKey, q.cloneId, q.rulesVersion, w.floorSeq, w.targetSeq, st, st,
        fromBound, fromBound, toBound.exclusive, toBound.exclusive, toBound.inclusive, toBound.inclusive,
        q.after?.updatedAt ?? null, q.after?.updatedAt ?? null, q.after?.updatedAt ?? null, q.after?.prNumber ?? 0, q.limit + 1) as Array<Record<string, unknown>>;
    return { generationId: w.target, items: rows.slice(0, q.limit).map(mapPrRow), hasMore: rows.length > q.limit };
  }

  readPrDetail(q: LiveSlocPrDetailQuery): LiveSlocPrRecord | null {
    this.engine.assertOwnership();
    const w = this.#resolveWindow(q.scope, q.cloneId, q.rulesVersion, q.pinnedGenerationId);
    if (!w) return null;
    const row = this.engine.db.prepare(`SELECT p.* FROM cm_live_sloc_prs p JOIN cm_live_sloc_generations g
      ON g.scope_key = p.scope_key AND g.clone_id = p.clone_id AND g.rules_version = p.rules_version AND g.generation_id = p.generation_id
      WHERE p.scope_key=? AND p.clone_id=? AND p.rules_version=? AND p.pr_number=?
      AND (? IS NULL OR p.head_oid=?) AND g.seq>=? AND g.seq<=? ORDER BY g.seq DESC, p.updated_at DESC, p.head_oid DESC LIMIT 1`)
      .get(w.scopeKey, q.cloneId, q.rulesVersion, q.prNumber, q.headOid ?? null, q.headOid ?? null, w.floorSeq, w.targetSeq) as Record<string, unknown> | undefined;
    return row ? mapPrRow(row) : null;
  }

  readSummary(q: LiveSlocSummaryQuery): LiveSlocSummaryResult | null {
    const base = { scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, basis: q.basis, from: q.from, to: q.to };
    const first = this.readSeries({ ...base, granularity: 'day', limit: 100 });
    if (!first.generationId) return null;
    const pinned = first.generationId;
    let commitCount = 0; let byClass = emptyByClass(); let coverageState: SlocCoverageState = 'current'; let coverageReason: string | null = null;
    let afterBucketStart: string | undefined;
    for (;;) {
      const page = afterBucketStart === undefined
        ? first
        : this.readSeries({ ...base, granularity: 'day', pinnedGenerationId: pinned, afterBucketStart, limit: 100 });
      for (const b of page.items) {
        commitCount += b.commitCount;
        byClass = { prod: sumTotals(byClass.prod, b.byClass.prod), test: sumTotals(byClass.test, b.byClass.test), docs: sumTotals(byClass.docs, b.byClass.docs), generated: sumTotals(byClass.generated, b.byClass.generated) };
        if (COV_RANK[b.coverageState] > COV_RANK[coverageState]) { coverageState = b.coverageState; coverageReason = b.coverageReason; }
      }
      if (!page.hasMore) break;
      afterBucketStart = page.items[page.items.length - 1]!.bucketStart;
    }
    const prCounts = { open: 0, merged: 0, closed: 0 };
    let after: { updatedAt: string; prNumber: number } | undefined;
    for (;;) {
      const page = this.readPrs({ scope: q.scope, cloneId: q.cloneId, rulesVersion: q.rulesVersion, pinnedGenerationId: pinned, from: q.from, to: q.to, after, limit: 100 });
      for (const pr of page.items) prCounts[pr.state] += 1;
      if (!page.hasMore) break;
      const last = page.items[page.items.length - 1]!;
      after = { updatedAt: last.updatedAt, prNumber: last.prNumber };
    }
    return { cloneId: q.cloneId, rulesVersion: q.rulesVersion, generationId: pinned, basis: q.basis, commitCount, prCounts, byClass, coverageState, coverageReason };
  }
}
