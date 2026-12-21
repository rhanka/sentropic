// Storage-neutral Git Live SLOC companion store contract (DESIGN-r4 SLOC-3a).
// Zero edits to RAW_LIVE_DESCRIPTOR / LIVE_GENERATION_DESCRIPTOR_DIGEST.

import type { StorageScope } from '../storage/contracts.js';

export type SlocClass = 'prod' | 'test' | 'docs' | 'generated';
export type SlocBasis = 'default_branch' | 'merged_prs';
export type SlocGranularity = 'day' | 'week' | 'month';
export type SlocCoverageState = 'current' | 'pending' | 'partial' | 'stale' | 'unavailable';
export type SlocPrState = 'open' | 'closed' | 'merged';
export type SlocPrDerivation =
  | 'branch_comparison' | 'merge_commit_first_parent'
  | 'commit_range_single' | 'commit_range_linear_sum' | 'unavailable';

export interface SlocClassDelta {
  readonly added: number; readonly deleted: number; readonly files: number; readonly binary: number;
}
export interface SlocClassTotals extends SlocClassDelta {
  readonly net: number; readonly churn: number;
}
export interface SlocByClass<T = SlocClassTotals> {
  readonly prod: T; readonly test: T; readonly docs: T; readonly generated: T;
}

export interface LiveSlocCommitRecord {
  readonly commitOid: string; readonly committerUtc: string;
  readonly dayKey: string; readonly weekKey: string; readonly monthKey: string;
  readonly isDefaultFirstParent: boolean;
  readonly byClass: SlocByClass<SlocClassDelta>;
  readonly reclassifiedFiles: number;
}

export interface LiveSlocBucketRecord {
  readonly basis: SlocBasis; readonly granularity: SlocGranularity; readonly bucketStart: string;
  readonly commitCount: number; readonly prCount: number;
  readonly byClass: SlocByClass<SlocClassTotals>;
  readonly coverageState: SlocCoverageState; readonly coverageReason: string | null;
  readonly updatedAt: string;
}

export interface LiveSlocPrRecord {
  readonly repoOwner: string; readonly repoName: string; readonly prNumber: number;
  readonly headOid: string; readonly baseOid: string | null; readonly mergeOid: string | null;
  readonly state: SlocPrState; readonly isDraft: boolean; readonly mergeStrategy: string | null;
  readonly updatedAt: string; readonly mergedAt: string | null;
  readonly attributionStatus: 'complete' | 'partial'; readonly derivation: SlocPrDerivation;
  readonly byClass: SlocByClass<SlocClassTotals> | null; readonly reclassifiedFiles: number;
  readonly coverageState: SlocCoverageState; readonly coverageReason: string | null;
}

export interface LiveSlocWatermarkRecord {
  readonly cloneId: string; readonly rulesVersion: string;
  readonly activeGenerationId: string; readonly floorGenerationId: string;
  readonly defaultTipOid: string | null; readonly maxCommitterUtc: string | null;
  readonly updatedAt: string;
}

export interface WriteGenerationSlocInput {
  readonly scope: StorageScope; readonly cloneId: string; readonly generationId: string;
  readonly rulesVersion: string; readonly mode: 'incremental' | 'full_reproject';
  readonly defaultTipOid: string | null; readonly maxCommitterUtc: string | null;
  readonly commits: readonly LiveSlocCommitRecord[];
  readonly buckets: readonly LiveSlocBucketRecord[];
  readonly prs: readonly LiveSlocPrRecord[];
}

export interface LiveSlocSummaryQuery {
  readonly scope: StorageScope; readonly cloneId: string; readonly rulesVersion: string;
  readonly basis: SlocBasis; readonly pinnedGenerationId?: string;
  readonly from?: string; readonly to?: string;
}
export interface LiveSlocSummaryResult {
  readonly cloneId: string; readonly rulesVersion: string; readonly generationId: string;
  readonly basis: SlocBasis; readonly commitCount: number;
  readonly prCounts: { readonly open: number; readonly merged: number; readonly closed: number };
  readonly byClass: SlocByClass<SlocClassTotals>;
  readonly coverageState: SlocCoverageState; readonly coverageReason: string | null;
}
export interface LiveSlocSeriesQuery extends LiveSlocSummaryQuery {
  readonly granularity: SlocGranularity; readonly afterBucketStart?: string; readonly limit: number;
}
export interface LiveSlocSeriesPage {
  readonly generationId: string | null; readonly items: readonly LiveSlocBucketRecord[]; readonly hasMore: boolean;
}
export interface LiveSlocPrsQuery {
  readonly scope: StorageScope; readonly cloneId: string; readonly rulesVersion: string;
  readonly pinnedGenerationId?: string; readonly state?: SlocPrState | 'all';
  readonly from?: string; readonly to?: string;
  readonly after?: { readonly updatedAt: string; readonly prNumber: number }; readonly limit: number;
}
export interface LiveSlocPrsPage {
  readonly generationId: string | null; readonly items: readonly LiveSlocPrRecord[]; readonly hasMore: boolean;
}
export interface LiveSlocPrDetailQuery {
  readonly scope: StorageScope; readonly cloneId: string; readonly rulesVersion: string;
  readonly prNumber: number; readonly headOid?: string; readonly pinnedGenerationId?: string;
}

export interface LiveSlocStorePort {
  writeGenerationSloc(input: WriteGenerationSlocInput): Promise<LiveSlocWatermarkRecord> | LiveSlocWatermarkRecord;
  readWatermark(scope: StorageScope, cloneId: string, rulesVersion: string): Promise<LiveSlocWatermarkRecord | null> | LiveSlocWatermarkRecord | null;
  readSummary(query: LiveSlocSummaryQuery): Promise<LiveSlocSummaryResult | null> | LiveSlocSummaryResult | null;
  readSeries(query: LiveSlocSeriesQuery): Promise<LiveSlocSeriesPage> | LiveSlocSeriesPage;
  readPrs(query: LiveSlocPrsQuery): Promise<LiveSlocPrsPage> | LiveSlocPrsPage;
  readPrDetail(query: LiveSlocPrDetailQuery): Promise<LiveSlocPrRecord | null> | LiveSlocPrRecord | null;
}
