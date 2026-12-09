import type { RankedRouteCandidate } from './route-selection.js';
import type { Clock, RouteFailureClassification } from './routing-contracts.js';
import type { RoutePolicy } from './routing-policy.js';
import { DEFAULT_COOLDOWN_MS, MAX_ACCOUNT_COOLDOWN_MS } from './account-transports.js';

interface HealthEntry {
  readonly key: string;
  readonly expiresAt: number;
  readonly reason: RouteFailureClassification['reason'];
  readonly committed: boolean;
}

const availabilityReasons = new Set<RouteFailureClassification['reason']>([
  'network-unavailable',
  'provider-5xx',
  'rate-limited',
]);

const keyFor = (
  candidate: RankedRouteCandidate,
  scope: RouteFailureClassification['healthScope'],
): string => {
  switch (scope) {
    case 'account': return `account:${candidate.account.accountRef}`;
    case 'transport': return `transport:${candidate.target.transportProviderId}`;
    case 'provider-model': return `provider-model:${candidate.target.providerId}:${candidate.target.modelId}`;
    default: return [
      'route', candidate.target.providerId, candidate.target.modelId,
      candidate.target.transportProviderId, candidate.account.accountRef,
    ].join(':');
  }
};

const applicableKeys = (candidate: RankedRouteCandidate): readonly string[] => [
  keyFor(candidate, 'route'),
  keyFor(candidate, 'account'),
  keyFor(candidate, 'transport'),
  keyFor(candidate, 'provider-model'),
];

export class InMemoryRouteHealth {
  private readonly entries = new Map<string, HealthEntry>();

  constructor(
    private readonly clock: Clock,
    private readonly maximumEntries = 1_000,
  ) {}

  record(
    candidate: RankedRouteCandidate,
    classification: RouteFailureClassification,
    policy: RoutePolicy,
  ): void {
    if (!classification.retryable || !availabilityReasons.has(classification.reason)) return;
    // A provider rate limit tracks the account cooldown bounds exactly —
    // the coordinator's default when the provider gave no delay, and its
    // hard ceiling when the ask was oversized — so the route becomes
    // eligible again on the same schedule the account recovers, never a
    // mismatched suppression that outlives the cooldown. A sub-second
    // RetryInfo delay (250ms) suppresses for exactly that window: the 1s
    // floor that applies to other failures would outlive the account
    // cooldown and leave a diagnostic-free 503 window.
    const requestedTtl = classification.reason === 'rate-limited'
      ? (typeof classification.retryAfterMs === 'number'
        && Number.isFinite(classification.retryAfterMs) && classification.retryAfterMs > 0
        ? Math.ceil(classification.retryAfterMs)
        : DEFAULT_COOLDOWN_MS)
      : classification.retryAfterMs ?? policy.negativeCacheTtlMs;
    const ttl = classification.reason === 'rate-limited'
      ? Math.min(Math.max(requestedTtl, 1), MAX_ACCOUNT_COOLDOWN_MS)
      : Math.min(Math.max(requestedTtl, 1_000), 3_600_000);
    const key = keyFor(candidate, classification.healthScope);
    const now = this.clock.now().getTime();
    const existing = this.entries.get(key);
    if (existing && existing.expiresAt > now && existing.committed
      && !(classification.committed ?? false)) {
      // A later uncommitted outcome must not erase an unexpired committed
      // suppression on the same key: the committed entry stands through its
      // own remaining TTL.
      return;
    }
    this.entries.set(key, {
      key,
      reason: classification.reason,
      committed: classification.committed ?? false,
      expiresAt: this.clock.now().getTime() + ttl,
    });
    this.evict();
  }

  isSuppressed(candidate: RankedRouteCandidate): boolean {
    this.evict();
    const now = this.clock.now().getTime();
    return applicableKeys(candidate).some((key) => {
      const entry = this.entries.get(key);
      return Boolean(entry && entry.expiresAt > now);
    });
  }

  /**
   * True when the candidate is suppressed only by locally uncommitted
   * failures (no upstream output observed before failing): as an
   * availability policy a lone suppressed route may degrade instead of
   * starving. This records local observation only — it cannot prove the
   * provider did not execute the request. Provider rate limits are exempt:
   * they carry a provider-asked Retry-After window, and redispatching a
   * lone seat inside that window is a retry storm, not an availability
   * gap — the suppression stands through its own TTL.
   */
  suppressedDegradable(candidate: RankedRouteCandidate): boolean {
    this.evict();
    const now = this.clock.now().getTime();
    const suppressing: HealthEntry[] = [];
    for (const key of applicableKeys(candidate)) {
      const entry = this.entries.get(key);
      if (entry && entry.expiresAt > now) suppressing.push(entry);
    }
    return suppressing.length > 0
      && suppressing.every((entry) => !entry.committed && entry.reason !== 'rate-limited');
  }

  clear(candidate: RankedRouteCandidate): void {
    applicableKeys(candidate).forEach((key) => this.entries.delete(key));
  }

  private evict(): void {
    const now = this.clock.now().getTime();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
    while (this.entries.size > this.maximumEntries) {
      const oldest = [...this.entries.values()].sort((a, b) => a.expiresAt - b.expiresAt)[0];
      if (!oldest) break;
      this.entries.delete(oldest.key);
    }
  }
}
