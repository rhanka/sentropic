import type { ReadLimit, ReadPolicy } from './public-reads.js';

const limitFields = ['perSecond', 'burst', 'inFlight'] as const;
const policyFields = ['version', 'route', 'addressSource', 'paused', 'all', 'page', 'visitor',
  'visitorPauseSeconds', 'retrySeconds', 'maxKeysPerMap', 'lookupTimeoutMs'] as const;

function invalid(): never {
  throw Error('PAGES_PUBLIC_READS_JSON');
}

function fields(value: unknown, keys: readonly string[]) {
  if (typeof value !== 'object' || value === null || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid();
  return value as Record<string, unknown>;
}

function integer(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) invalid();
  return value;
}

function limits(value: unknown, max: ReadLimit): ReadLimit {
  const input = fields(value, limitFields);
  return {
    perSecond: integer(input.perSecond, max.perSecond),
    burst: integer(input.burst, max.burst),
    inFlight: integer(input.inFlight, max.inFlight),
  };
}

export function parseReadPolicy(value: unknown): ReadPolicy {
  const input = fields(value, policyFields);
  const { version, route, addressSource, paused } = input;
  if (version !== 1 || route !== 'pages-public-content' || typeof paused !== 'boolean' ||
      (addressSource !== 'off' && addressSource !== 'traefik-real-ip')) invalid();
  const all = limits(input.all, { perSecond: 1_000_000, burst: 1_000_000, inFlight: 48 });
  return {
    version, route, addressSource, paused, all,
    page: limits(input.page, { ...all, inFlight: Math.min(all.inFlight, 36) }),
    visitor: limits(input.visitor, all),
    visitorPauseSeconds: integer(input.visitorPauseSeconds, 60),
    retrySeconds: integer(input.retrySeconds, 60),
    maxKeysPerMap: integer(input.maxKeysPerMap, 8192),
    lookupTimeoutMs: integer(input.lookupTimeoutMs, 5000),
  };
}
