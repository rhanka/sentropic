import type { LiveSlocStorePort, SlocBasis, SlocCoverageState } from '../../../../packages/cluster-mesh/src/live/sloc-port';
import {
  assertLiveFreshness, currentFreshness, LIVE_FRESHNESS_POLICY_VERSION,
  type FreshnessState, type LiveFreshnessCoverage, type LiveFreshnessDegradedReason, type LiveFreshnessV1,
} from '../product/freshness';
import { addByClass, emptyByClass, sumAllClasses } from './live-sloc-mappers';

export const MAX_SLOC_MULTI_REPO_CLONES = 50 as const;

export class TooManySlocReposError extends Error {
  readonly code = 'TOO_MANY_REPOS' as const;
  constructor(readonly count: number) {
    super(`Multi-repo SLOC query spans ${count} clones (max ${MAX_SLOC_MULTI_REPO_CLONES}).`);
  }
}

export interface WorkspaceCloneRef {
  readonly workspaceId: string;
  readonly cloneId: string;
}

export function deduplicateWorkspaceClones(refs: readonly WorkspaceCloneRef[]): WorkspaceCloneRef[] {
  const seen = new Map<string, WorkspaceCloneRef>();
  for (const ref of refs) {
    if (!seen.has(ref.cloneId)) seen.set(ref.cloneId, ref);
  }
  const unique = [...seen.values()];
  if (unique.length > MAX_SLOC_MULTI_REPO_CLONES) throw new TooManySlocReposError(unique.length);
  return unique;
}

const STATE_RANK: Record<FreshnessState, number> = {
  current: 0, pending: 1, partial: 2, stale: 3, unavailable: 4, unsupported: 5,
};

const reasonForState = (state: FreshnessState): LiveFreshnessDegradedReason | null => {
  if (state === 'current') return null;
  if (state === 'stale' || state === 'pending' || state === 'partial') return 'indexer_catching_up';
  if (state === 'unsupported') return 'gl6_storage_pending';
  return 'remote_source_unavailable';
};

export interface CloneFreshnessInput {
  readonly cloneId: string;
  readonly state: SlocCoverageState;
  readonly reason: string | null;
  readonly checkedAt: string;
}

export function reduceMultiRepoFreshness(entries: readonly CloneFreshnessInput[]): LiveFreshnessV1 {
  if (entries.length === 0) return currentFreshness({ dirtyIncluded: false, coverage: [] });
  let worst: FreshnessState = 'current';
  const coverage: LiveFreshnessCoverage[] = entries.map((e) => {
    if (STATE_RANK[e.state] > STATE_RANK[worst]) worst = e.state;
    return { axis: `sloc:${e.cloneId}`, state: e.state, ...(e.reason ? { reason: e.reason } : {}), checkedAt: e.checkedAt };
  });
  return assertLiveFreshness({
    policyVersion: LIVE_FRESHNESS_POLICY_VERSION, state: worst, degradedReason: reasonForState(worst),
    generationId: null, headCommitSha: null, indexedAt: null, lagMs: null, dirtyIncluded: false, coverage,
  });
}

export async function rollupMultiRepoSummary(
  store: LiveSlocStorePort,
  tenantId: string,
  refs: readonly WorkspaceCloneRef[],
  opts: { rulesVersion: string; basis: SlocBasis; from?: string; to?: string; now?: string },
) {
  const unique = deduplicateWorkspaceClones(refs);
  const nowIso = opts.now ?? new Date().toISOString();
  let byClass = emptyByClass();
  let commitCount = 0;
  const prCounts = { open: 0, merged: 0, closed: 0 };
  const freshnessInputs: CloneFreshnessInput[] = [];
  const repositories: Array<{ workspaceId: string; cloneId: string; coverageState: SlocCoverageState }> = [];

  for (const ref of unique) {
    const res = await store.readSummary({
      scope: { tenantId, workspaceId: ref.workspaceId }, cloneId: ref.cloneId,
      rulesVersion: opts.rulesVersion, basis: opts.basis, from: opts.from, to: opts.to,
    });
    if (!res) {
      freshnessInputs.push({ cloneId: ref.cloneId, state: 'pending', reason: 'not_indexed_yet', checkedAt: nowIso });
      repositories.push({ workspaceId: ref.workspaceId, cloneId: ref.cloneId, coverageState: 'pending' });
      continue;
    }
    byClass = addByClass(byClass, res.byClass);
    commitCount += res.commitCount;
    prCounts.open += res.prCounts.open;
    prCounts.merged += res.prCounts.merged;
    prCounts.closed += res.prCounts.closed;
    freshnessInputs.push({ cloneId: ref.cloneId, state: res.coverageState, reason: res.coverageReason, checkedAt: nowIso });
    repositories.push({ workspaceId: ref.workspaceId, cloneId: ref.cloneId, coverageState: res.coverageState });
  }

  const total = sumAllClasses(byClass);
  const prodShare = total.added > 0 ? Number((byClass.prod.added / total.added).toFixed(4)) : 0;
  return {
    totals: { ...byClass, total, prodShare }, commitCount, prCounts, repositories,
    freshness: reduceMultiRepoFreshness(freshnessInputs),
  };
}
