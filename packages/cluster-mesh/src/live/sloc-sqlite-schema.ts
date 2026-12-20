// SQLite DDL and row mapping helpers for Git Live SLOC companion tables.

import type {
  LiveSlocBucketRecord, LiveSlocPrRecord, SlocByClass, SlocClassTotals, SlocCoverageState,
} from './sloc-port.js';

export const LIVE_SLOC_SQLITE_DDL = `
  CREATE TABLE IF NOT EXISTS cm_live_sloc_commits (
    scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, generation_id TEXT NOT NULL,
    commit_oid TEXT NOT NULL, rules_version TEXT NOT NULL, committer_utc TEXT NOT NULL,
    day_key TEXT NOT NULL, week_key TEXT NOT NULL, month_key TEXT NOT NULL,
    is_default_first_parent INTEGER NOT NULL, by_class_json TEXT NOT NULL,
    reclassified_files INTEGER NOT NULL,
    PRIMARY KEY (scope_key, clone_id, generation_id, commit_oid, rules_version)
  );
  CREATE TABLE IF NOT EXISTS cm_live_sloc_buckets (
    scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, generation_id TEXT NOT NULL,
    basis TEXT NOT NULL, granularity TEXT NOT NULL, bucket_start TEXT NOT NULL,
    rules_version TEXT NOT NULL, commit_count INTEGER NOT NULL, pr_count INTEGER NOT NULL,
    by_class_json TEXT NOT NULL, coverage_state TEXT NOT NULL, coverage_reason TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (scope_key, clone_id, generation_id, basis, granularity, bucket_start, rules_version)
  );
  CREATE TABLE IF NOT EXISTS cm_live_sloc_prs (
    scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, generation_id TEXT NOT NULL,
    repo_owner TEXT NOT NULL, repo_name TEXT NOT NULL, pr_number INTEGER NOT NULL,
    head_oid TEXT NOT NULL, rules_version TEXT NOT NULL, base_oid TEXT, merge_oid TEXT,
    state TEXT NOT NULL, is_draft INTEGER NOT NULL, merge_strategy TEXT,
    updated_at TEXT NOT NULL, merged_at TEXT, attribution_status TEXT NOT NULL,
    derivation TEXT NOT NULL, by_class_json TEXT, reclassified_files INTEGER NOT NULL,
    coverage_state TEXT NOT NULL, coverage_reason TEXT,
    PRIMARY KEY (scope_key, clone_id, generation_id, repo_owner, repo_name, pr_number, head_oid, rules_version)
  );
  CREATE INDEX IF NOT EXISTS idx_cm_live_sloc_prs_state
    ON cm_live_sloc_prs(scope_key, clone_id, generation_id, state, updated_at DESC, pr_number ASC);
  CREATE TABLE IF NOT EXISTS cm_live_sloc_watermarks (
    scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, rules_version TEXT NOT NULL,
    active_generation_id TEXT NOT NULL, floor_generation_id TEXT NOT NULL,
    default_tip_oid TEXT, max_committer_utc TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (scope_key, clone_id, rules_version)
  );
  CREATE TABLE IF NOT EXISTS cm_live_sloc_generations (
    scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, rules_version TEXT NOT NULL,
    generation_id TEXT NOT NULL, seq INTEGER NOT NULL,
    PRIMARY KEY (scope_key, clone_id, rules_version, generation_id),
    UNIQUE (scope_key, clone_id, rules_version, seq)
  );
`;

export const COV_RANK: Record<SlocCoverageState, number> = {
  current: 0, pending: 1, partial: 2, stale: 3, unavailable: 4,
};

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Normalizes a date-only YYYY-MM-DD lower bound to UTC midnight.
export const normalizeFromBound = (from?: string): string | null => {
  if (!from) return null;
  return DATE_ONLY_RE.test(from) ? `${from}T00:00:00.000Z` : from;
};

// Uses an exclusive next-day UTC upper bound for date-only YYYY-MM-DD strings so
// PRs updated after 00:00:00 on the final day are kept; full timestamps stay inclusive.
export const normalizeToBound = (to?: string): { exclusive: string | null; inclusive: string | null } => {
  if (!to) return { exclusive: null, inclusive: null };
  if (!DATE_ONLY_RE.test(to)) return { exclusive: null, inclusive: to };
  const ms = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(ms)) return { exclusive: null, inclusive: to };
  return { exclusive: new Date(ms + 86_400_000).toISOString(), inclusive: null };
};

const zeroClass = (): SlocClassTotals => ({ added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 });
export const emptyByClass = (): SlocByClass => ({
  prod: zeroClass(), test: zeroClass(), docs: zeroClass(), generated: zeroClass(),
});
export const sumTotals = (a: SlocClassTotals, b: SlocClassTotals): SlocClassTotals => ({
  added: a.added + b.added, deleted: a.deleted + b.deleted, net: a.net + b.net,
  churn: a.churn + b.churn, files: a.files + b.files, binary: a.binary + b.binary,
});

export const mapBucketRow = (r: Record<string, unknown>): LiveSlocBucketRecord => ({
  basis: r.basis as LiveSlocBucketRecord['basis'],
  granularity: r.granularity as LiveSlocBucketRecord['granularity'],
  bucketStart: String(r.bucket_start), commitCount: Number(r.commit_count), prCount: Number(r.pr_count),
  byClass: JSON.parse(String(r.by_class_json)) as SlocByClass,
  coverageState: r.coverage_state as SlocCoverageState,
  coverageReason: r.coverage_reason === null ? null : String(r.coverage_reason),
  updatedAt: String(r.updated_at),
});

export const mapPrRow = (r: Record<string, unknown>): LiveSlocPrRecord => ({
  repoOwner: String(r.repo_owner), repoName: String(r.repo_name), prNumber: Number(r.pr_number),
  headOid: String(r.head_oid), baseOid: r.base_oid === null ? null : String(r.base_oid),
  mergeOid: r.merge_oid === null ? null : String(r.merge_oid),
  state: r.state as LiveSlocPrRecord['state'], isDraft: Number(r.is_draft) === 1,
  mergeStrategy: r.merge_strategy === null ? null : String(r.merge_strategy),
  updatedAt: String(r.updated_at), mergedAt: r.merged_at === null ? null : String(r.merged_at),
  attributionStatus: r.attribution_status as LiveSlocPrRecord['attributionStatus'],
  derivation: r.derivation as LiveSlocPrRecord['derivation'],
  byClass: r.by_class_json === null ? null : (JSON.parse(String(r.by_class_json)) as SlocByClass),
  reclassifiedFiles: Number(r.reclassified_files),
  coverageState: r.coverage_state as SlocCoverageState,
  coverageReason: r.coverage_reason === null ? null : String(r.coverage_reason),
});
