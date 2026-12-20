import { apiFetchResponse } from '$lib/utils/api';

export type SlocGranularity = 'day' | 'week' | 'month';
export type SlocBasis = 'default_branch' | 'merged_prs';
export type SlocPrStateFilter = 'all' | 'open' | 'closed' | 'merged';

export interface SlocClassTotals {
  added: number; deleted: number; net: number; churn: number; files: number; binary: number;
}
export interface SlocByClass {
  prod: SlocClassTotals; test: SlocClassTotals; docs: SlocClassTotals; generated: SlocClassTotals;
}
export interface SlocFreshness {
  state: 'current' | 'pending' | 'partial' | 'stale' | 'unavailable' | 'unsupported';
  degradedReason: string | null;
  dirtyIncluded: boolean;
}
export interface SlocUnsupported {
  code: string; capability: string; reason: string; detail: string; plannedLot: string; remediation: string;
}
export interface SlocSummaryResponse {
  status: 'ok' | 'unsupported'; rulesVersion: string; window: string; basis: SlocBasis; basisNote: string;
  totals: (SlocByClass & { total: SlocClassTotals; prodShare: number }) | null;
  commitCount: number | null;
  prCounts: { open: number | null; merged: number | null; closed: number | null };
  freshness: SlocFreshness; unsupported?: SlocUnsupported;
}
export interface SlocSeriesBucket {
  bucketStart: string; commitCount: number; prCount: number; byClass: SlocByClass;
  coverage: { state: string; reason: string | null };
}
export interface SlocSeriesResponse {
  status: 'ok' | 'unsupported'; rulesVersion: string; granularity: SlocGranularity; basis: SlocBasis;
  basisNote: string; items: SlocSeriesBucket[];
  page: { limit: number; cursor: string | null; nextCursor: string | null; hasMore: boolean; pinnedGenerationId: string | null };
  freshness: SlocFreshness; unsupported?: SlocUnsupported;
}
export interface SlocPrItem {
  cloneId: string; repository: { owner: string; repo: string }; prNumber: number;
  headOid: string; baseOid: string | null; mergeOid: string | null;
  state: 'open' | 'closed' | 'merged'; isDraft: boolean; mergeStrategy: string | null;
  updatedAt: string; mergedAt: string | null; attributionStatus: 'complete' | 'partial';
  derivation: string; byClass: SlocByClass | null; reclassifiedFiles: number;
  coverage: { state: string; reason: string | null };
}
export interface SlocPrsResponse {
  status: 'ok' | 'unsupported'; rulesVersion: string; state: SlocPrStateFilter; items: SlocPrItem[];
  page: { limit: number; cursor: string | null; nextCursor: string | null; hasMore: boolean; pinnedGenerationId: string | null };
  freshness: SlocFreshness; unsupported?: SlocUnsupported;
}
export interface SlocPrDetailResponse {
  status: 'ok' | 'unsupported'; rulesVersion: string; workspaceId: string; prNumber: number;
  pr: SlocPrItem | null; freshness: SlocFreshness; unsupported?: SlocUnsupported;
}

export const formatSlocCell = (value: number | null | undefined): string =>
  value === null || value === undefined ? '—' : value.toLocaleString('en-US');

async function getJson<T>(path: string, params: Record<string, string | undefined>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, v);
  }
  const res = await apiFetchResponse(`/git/v1/sloc${path}?${qs.toString()}`, { method: 'GET', cache: 'no-store' });
  if (!res.ok) throw new Error(`SLOC request failed (${res.status})`);
  return (await res.json()) as T;
}

export const fetchSlocSummary = (workspaceId: string, basis: SlocBasis, window = '30d') =>
  getJson<SlocSummaryResponse>('/summary', { workspaceId, basis, window });

export const fetchSlocSeries = (workspaceId: string, granularity: SlocGranularity, basis: SlocBasis, cursor?: string) =>
  getJson<SlocSeriesResponse>('/series', { workspaceId, granularity, basis, cursor });

export const fetchSlocPrs = (workspaceId: string, state: SlocPrStateFilter, cursor?: string) =>
  getJson<SlocPrsResponse>('/prs', { workspaceId, state, cursor });

export const fetchSlocPrDetail = (workspaceId: string, prNumber: number) =>
  getJson<SlocPrDetailResponse>(`/prs/${prNumber}`, { workspaceId });
