import { isRfc3339Utc } from './envelope';

// CLI5 §2.2 — ONE freshness projection. `state` answers "may I trust this body", `degradedReason`
// answers "why not", and the reason set is closed so `stp` can map it to remediation text without
// guessing. Engram generation ids stay distinct from cluster-mesh runtime generation ids.

export const LIVE_FRESHNESS_POLICY_VERSION = 'live-git-indexing/1' as const;

export const LIVE_FRESHNESS_DEGRADED_REASONS = [
  'backend_unbacked',
  'gl6_storage_pending',
  'gl9_reader_pending',
  'indexer_catching_up',
  'missed_watch_event',
  'missing_key',
  'policy_withheld',
  'unstable_capture',
  'workspace_not_declared',
  'capability_disabled',
  'remote_source_unavailable',
] as const;

export type LiveFreshnessDegradedReason = (typeof LIVE_FRESHNESS_DEGRADED_REASONS)[number];

const COVERAGE_STATES = ['current', 'pending', 'partial', 'stale', 'unavailable'] as const;
export type FreshnessState = typeof COVERAGE_STATES[number] | 'unsupported';

export interface LiveFreshnessCoverage {
  readonly axis: string;
  readonly state: typeof COVERAGE_STATES[number];
  readonly language?: string;
  readonly reason?: string;
  readonly checkedAt: string;
}

export interface LiveFreshnessV1 {
  readonly policyVersion: typeof LIVE_FRESHNESS_POLICY_VERSION | null;
  readonly state: FreshnessState;
  readonly degradedReason: LiveFreshnessDegradedReason | null;
  readonly generationId: string | null;
  readonly headCommitSha: string | null;
  readonly indexedAt: string | null;
  readonly lagMs: number | null;
  readonly dirtyIncluded: boolean;
  readonly coverage: readonly LiveFreshnessCoverage[];
}

export interface FreshnessInput {
  readonly generationId?: string | null;
  readonly headCommitSha?: string | null;
  readonly indexedAt?: string | null;
  readonly lagMs?: number | null;
  readonly dirtyIncluded?: boolean;
  readonly coverage?: readonly LiveFreshnessCoverage[];
}

const GENERATION_ID = /^gen:\d{10}$/u;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const base = (input: FreshnessInput) => ({
  policyVersion: LIVE_FRESHNESS_POLICY_VERSION,
  generationId: input.generationId ?? null,
  headCommitSha: input.headCommitSha ?? null,
  indexedAt: input.indexedAt ?? null,
  lagMs: input.lagMs ?? null,
  dirtyIncluded: input.dirtyIncluded ?? false,
  coverage: input.coverage ?? [],
});

export const currentFreshness = (input: FreshnessInput = {}): LiveFreshnessV1 => assertLiveFreshness({
  ...base(input),
  state: 'current',
  degradedReason: null,
});

export interface DegradedFreshnessInput extends FreshnessInput {
  readonly degradedReason: LiveFreshnessDegradedReason;
}

export const freshnessStale = (input: DegradedFreshnessInput): LiveFreshnessV1 => assertLiveFreshness({
  ...base(input),
  state: 'stale',
  degradedReason: input.degradedReason,
});

export const freshnessUnsupported = (
  degradedReason: LiveFreshnessDegradedReason,
  input: FreshnessInput = {},
): LiveFreshnessV1 => assertLiveFreshness({
  ...base(input),
  state: 'unsupported',
  degradedReason,
});

/**
 * Fail loudly at the boundary that builds a projection: a current body carrying a degraded reason
 * (or the reverse) is a lie the CLI cannot detect later.
 */
export const assertLiveFreshness = (freshness: LiveFreshnessV1): LiveFreshnessV1 => {
  if (freshness.state !== 'unsupported' && !COVERAGE_STATES.includes(freshness.state)) {
    throw new Error('Invalid freshness state');
  }
  if (freshness.degradedReason !== null && !LIVE_FRESHNESS_DEGRADED_REASONS.includes(freshness.degradedReason)) {
    throw new Error('Invalid freshness reason');
  }
  if ((freshness.state === 'current') !== (freshness.degradedReason === null)) {
    throw new Error('degradedReason must be null iff state is current');
  }
  if (freshness.generationId !== null && !GENERATION_ID.test(freshness.generationId)) {
    throw new Error('generationId must match gen:NNNNNNNNNN');
  }
  if (freshness.headCommitSha !== null && !COMMIT_SHA.test(freshness.headCommitSha)) {
    throw new Error('headCommitSha must be 40-hex or 64-hex');
  }
  if (freshness.policyVersion !== null && freshness.policyVersion !== LIVE_FRESHNESS_POLICY_VERSION) {
    throw new Error(`policyVersion must be ${LIVE_FRESHNESS_POLICY_VERSION}`);
  }
  if (freshness.indexedAt !== null && !isRfc3339Utc(freshness.indexedAt)) {
    throw new Error('indexedAt must be RFC 3339 UTC');
  }
  freshness.coverage.forEach((entry, index) => {
    if (!COVERAGE_STATES.includes(entry.state) || !entry.axis) throw new Error('Invalid coverage');
    if (!isRfc3339Utc(entry.checkedAt)) {
      throw new Error(`coverage[${index}].checkedAt must be RFC 3339 UTC`);
    }
  });
  return freshness;
};
