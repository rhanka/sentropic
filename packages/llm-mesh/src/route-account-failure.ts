import type { RouteFailureClassification } from './routing-contracts.js';

/**
 * Typed account-failure classification for the priority failover executor
 * (design §4.2/§4.4). Only structured provider evidence rotates or recovers
 * an account: HTTP status plus exact structured codes. Arbitrary message
 * text (including quota-like prose) is never evidence, and the broad
 * code-substring matching in `errors.ts` is not used here.
 */
export type AccountFailureAction = 'rotate' | 'recover' | 'terminal' | 'provider-failure';

/**
 * Typed refusal of the same-account recovery port. `definitive` and
 * `transient` advance to the next account; `removed`, `unsupported` and
 * `terminal` fail closed without a replay (design §4.2/§5).
 */
export type AccountRecoveryFailureKind =
  | 'definitive' | 'transient' | 'removed' | 'unsupported' | 'terminal';

export class AccountRecoveryError extends Error {
  readonly code = 'account-recovery';

  constructor(
    readonly kind: AccountRecoveryFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'AccountRecoveryError';
  }
}

export const accountRecoveryKindOf = (error: unknown): AccountRecoveryFailureKind | undefined => {
  if (error instanceof AccountRecoveryError) return error.kind;
  const record = asRecord(error);
  if (record?.code !== 'account-recovery' || typeof record.kind !== 'string') return undefined;
  const kinds: readonly string[] = ['definitive', 'transient', 'removed', 'unsupported', 'terminal'];
  return kinds.includes(record.kind) ? record.kind as AccountRecoveryFailureKind : undefined;
};

export interface ClassifiedAccountFailure {
  readonly action: AccountFailureAction;
  readonly classification: RouteFailureClassification;
}

const RATE_LIMIT_CODES = new Set([
  'rate_limit', 'rate_limit_exceeded', 'rate_limited', 'too_many_requests',
  'resource_exhausted',
]);
const REFUSAL_CODES = new Set(['content_refusal', 'content_filter', 'refusal']);
const VERIFIED_AUTH_CODES = new Set([
  'invalid_auth', 'invalid_authentication', 'invalid_api_key', 'invalid_credentials',
  'unauthorized', 'authentication_error',
]);
const NETWORK_CODES = new Set([
  'econnreset', 'etimedout', 'econnrefused', 'enotfound', 'fetch_error', 'network_error',
]);

type RecordLike = Record<string, unknown>;

const asRecord = (value: unknown): RecordLike | null =>
  value && typeof value === 'object' ? value as RecordLike : null;

/** Bounded traversal of error wrappers (cause/error/response), depth 3. */
const evidenceRecords = (error: unknown): RecordLike[] => {
  const records: RecordLike[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < 3 && current && typeof current === 'object' && !seen.has(current); depth++) {
    seen.add(current);
    const record = asRecord(current);
    if (!record) break;
    records.push(record);
    current = record.cause ?? record.error ?? record.response;
  }
  return records;
};

const stringField = (records: readonly RecordLike[], key: string): string | undefined => {
  for (const record of records) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
};

const numberField = (records: readonly RecordLike[], keys: readonly string[]): number | undefined => {
  for (const key of keys) {
    for (const record of records) {
      const value = record[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
  }
  return undefined;
};

const terminal = (
  reason: RouteFailureClassification['reason'],
  healthScope: RouteFailureClassification['healthScope'],
): ClassifiedAccountFailure => ({
  action: 'terminal',
  classification: { reason, retryable: false, healthScope },
});

export const classifyAccountFailure = (
  error: unknown,
  options?: { readonly committed?: boolean },
): ClassifiedAccountFailure => {
  const records = evidenceRecords(error);
  const status = numberField(records, ['status', 'statusCode']);
  const code = (stringField(records, 'code') ?? stringField(records, 'type'))?.toLowerCase();
  const name = stringField(records, 'name');
  const retryAfterMs = numberField(records, ['retryAfterMs']);
  const validRetryAfter = retryAfterMs !== undefined && retryAfterMs > 0
    ? { retryAfterMs } : {};
  let classified: ClassifiedAccountFailure;
  if (name === 'AbortError' || code === 'aborted' || code === 'cancelled' || code === 'canceled') {
    classified = terminal('cancelled', 'account');
  } else if (code && REFUSAL_CODES.has(code)
    || stringField(records, 'finishReason') === 'content_filter') {
    classified = terminal('invalid-request', 'route');
  } else if (status === 429 || (code !== undefined && RATE_LIMIT_CODES.has(code))) {
    classified = {
      action: 'rotate',
      classification: {
        reason: 'rate-limited', retryable: true, healthScope: 'account', ...validRetryAfter,
      },
    };
  } else if (status === 401 || (status === 403 && code !== undefined && VERIFIED_AUTH_CODES.has(code))) {
    classified = {
      action: 'recover',
      classification: { reason: 'auth-failed', retryable: false, healthScope: 'account' },
    };
  } else if (status === 403) {
    // Ambiguous 403: assume neither auth nor quota exhaustion, and do
    // not call it a malformed request either (design §4.2/§4.4). The
    // dedicated reason stays route-scoped and non-suppressing, so a
    // healthy account is never quarantined by an unexplained denial.
    classified = terminal('permission-denied', 'route');
  } else if (status !== undefined && status >= 400 && status < 500) {
    classified = terminal('invalid-request', 'route');
  } else if (status !== undefined && status >= 500) {
    classified = {
      action: 'provider-failure',
      classification: {
        reason: 'provider-5xx', retryable: true, healthScope: 'provider-model', ...validRetryAfter,
      },
    };
  } else if (code !== undefined && NETWORK_CODES.has(code)) {
    classified = {
      action: 'provider-failure',
      classification: { reason: 'network-unavailable', retryable: true, healthScope: 'route' },
    };
  } else {
    classified = terminal('invalid-request', 'route');
  }
  if (!options?.committed) return classified;
  return {
    action: 'terminal',
    classification: { ...classified.classification, committed: true },
  };
};
