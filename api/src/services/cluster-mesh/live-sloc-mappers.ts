import type {
  LiveSlocBucketRecord, LiveSlocPrRecord, SlocByClass, SlocClassTotals, SlocCoverageState,
} from '../../../../packages/cluster-mesh/src/live/sloc-port';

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

export const zeroTotals = (): SlocClassTotals => ({ added: 0, deleted: 0, net: 0, churn: 0, files: 0, binary: 0 });

export const emptyByClass = (): SlocByClass => ({
  prod: zeroTotals(), test: zeroTotals(), docs: zeroTotals(), generated: zeroTotals(),
});

export const addTotals = (a: SlocClassTotals, b: SlocClassTotals): SlocClassTotals => ({
  added: a.added + b.added, deleted: a.deleted + b.deleted, net: a.net + b.net,
  churn: a.churn + b.churn, files: a.files + b.files, binary: a.binary + b.binary,
});

export const addByClass = (a: SlocByClass, b: SlocByClass): SlocByClass => ({
  prod: addTotals(a.prod, b.prod), test: addTotals(a.test, b.test),
  docs: addTotals(a.docs, b.docs), generated: addTotals(a.generated, b.generated),
});

export const sumAllClasses = (c: SlocByClass): SlocClassTotals =>
  addTotals(addTotals(c.prod, c.test), addTotals(c.docs, c.generated));

export const toIso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
export const toOptIso = (v: unknown): string | null => (v === null || v === undefined ? null : toIso(v));

export const mapPgBucket = (r: Record<string, unknown>): LiveSlocBucketRecord => ({
  basis: r.basis as LiveSlocBucketRecord['basis'],
  granularity: r.granularity as LiveSlocBucketRecord['granularity'],
  bucketStart: String(r.bucket_start), commitCount: Number(r.commit_count), prCount: Number(r.pr_count),
  byClass: r.by_class as SlocByClass, coverageState: r.coverage_state as SlocCoverageState,
  coverageReason: r.coverage_reason === null ? null : String(r.coverage_reason), updatedAt: toIso(r.updated_at),
});

export const mapPgPr = (r: Record<string, unknown>): LiveSlocPrRecord => ({
  repoOwner: String(r.repo_owner), repoName: String(r.repo_name), prNumber: Number(r.pr_number),
  headOid: String(r.head_oid), baseOid: r.base_oid === null ? null : String(r.base_oid),
  mergeOid: r.merge_oid === null ? null : String(r.merge_oid),
  state: r.state as LiveSlocPrRecord['state'], isDraft: Boolean(r.is_draft),
  mergeStrategy: r.merge_strategy === null ? null : String(r.merge_strategy),
  updatedAt: toIso(r.updated_at), mergedAt: toOptIso(r.merged_at),
  attributionStatus: r.attribution_status as LiveSlocPrRecord['attributionStatus'],
  derivation: r.derivation as LiveSlocPrRecord['derivation'],
  byClass: r.by_class === null ? null : (r.by_class as SlocByClass),
  reclassifiedFiles: Number(r.reclassified_files),
  coverageState: r.coverage_state as SlocCoverageState,
  coverageReason: r.coverage_reason === null ? null : String(r.coverage_reason),
});
