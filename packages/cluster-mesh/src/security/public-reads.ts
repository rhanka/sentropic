export interface ReadLimit {
  perSecond: number;
  burst: number;
  inFlight: number;
}

export interface ReadPolicy {
  version: 1;
  route: 'pages-public-content';
  addressSource: 'off' | 'traefik-real-ip';
  paused: boolean;
  all: ReadLimit;
  page: ReadLimit;
  visitor: ReadLimit;
  visitorPauseSeconds: number;
  retrySeconds: number;
  maxKeysPerMap: number;
  lookupTimeoutMs: number;
}

export type ReadDecision =
  | { release(): void }
  | { status: 429; reason: 'visitor_rate' | 'visitor_pause' | 'page_rate' | 'all_rate'; retryAfter: number }
  | { status: 503; reason: 'busy' | 'key_capacity' | 'paused'; retryAfter: number };

interface Bucket {
  credit: number;
  updated: number;
  active: number;
  pausedUntil: number;
}

// Credits are in thousandths of a token. The monotonic clock reads milliseconds.
const token = 1000;
const full = (limit: ReadLimit, now: number): Bucket =>
  ({ credit: limit.burst * token, updated: now, active: 0, pausedUntil: 0 });

function refill(bucket: Bucket, limit: ReadLimit, now: number) {
  bucket.credit = Math.min(limit.burst * token, bucket.credit + (now - bucket.updated) * limit.perSecond);
  bucket.updated = now;
}

function reclaim(buckets: Map<string, Bucket>, limit: ReadLimit, now: number) {
  for (const [key, bucket] of buckets) {
    if (bucket.active || bucket.pausedUntil > now) continue;
    refill(bucket, limit, now);
    if (bucket.credit === limit.burst * token) buckets.delete(key);
  }
}

export function createReadGate(policy: ReadPolicy, monotonicMs: () => number) {
  const all = full(policy.all, Math.floor(monotonicMs()));
  const pages = new Map<string, Bucket>();
  const visitors = new Map<string, Bucket>();
  let nextSweep = all.updated + 1000;
  const unavailable = (reason: 'busy' | 'key_capacity' | 'paused'): ReadDecision =>
    ({ status: 503, reason, retryAfter: policy.retrySeconds });
  const limited = (reason: 'visitor_rate' | 'visitor_pause' | 'page_rate' | 'all_rate', delayMs: number): ReadDecision =>
    ({ status: 429, reason, retryAfter: Math.max(1, Math.ceil(delayMs / 1000)) });

  return ({ page, visitor }: { page: string; visitor?: string }): ReadDecision => {
    if (policy.paused) return unavailable('paused');
    const now = Math.floor(monotonicMs());
    if (now >= nextSweep) {
      reclaim(pages, policy.page, now);
      reclaim(visitors, policy.visitor, now);
      nextSweep = now + 1000;
    }

    const knownPage = pages.get(page);
    const knownVisitor = visitor === undefined ? undefined : visitors.get(visitor);
    if (knownVisitor && knownVisitor.pausedUntil > now) {
      return limited('visitor_pause', knownVisitor.pausedUntil - now);
    }
    if ((!knownPage && pages.size >= policy.maxKeysPerMap) ||
        (visitor !== undefined && !knownVisitor && visitors.size >= policy.maxKeysPerMap)) {
      return unavailable('key_capacity');
    }
    const scopes = [{ bucket: knownVisitor, limit: policy.visitor, reason: 'visitor_rate' as const },
      { bucket: knownPage, limit: policy.page, reason: 'page_rate' as const },
      { bucket: all, limit: policy.all, reason: 'all_rate' as const }];
    // A fresh bucket is full. Allocate it only after all checks pass.
    for (const { bucket, limit, reason } of scopes) {
      if (!bucket) continue;
      refill(bucket, limit, now);
      if (bucket.credit >= token) continue;
      const delay = (token - bucket.credit) / limit.perSecond;
      if (reason === 'visitor_rate') {
        bucket.pausedUntil = now + policy.visitorPauseSeconds * 1000;
        return limited(reason, Math.max(delay, bucket.pausedUntil - now));
      }
      return limited(reason, delay);
    }
    if (scopes.some(({ bucket, limit }) => bucket && bucket.active >= limit.inFlight)) return unavailable('busy');

    const pageBucket = knownPage ?? full(policy.page, now);
    if (!knownPage) pages.set(page, pageBucket);
    const held = [all, pageBucket];
    if (visitor !== undefined) {
      const visitorBucket = knownVisitor ?? full(policy.visitor, now);
      if (!knownVisitor) visitors.set(visitor, visitorBucket);
      held.push(visitorBucket);
    }
    for (const bucket of held) {
      bucket.credit -= token;
      bucket.active++;
    }
    let active = true;
    return { release() {
      if (!active) return;
      active = false;
      for (const bucket of held) bucket.active--;
    } };
  };
}
