import { AccountTransportAcquireError } from './account-transports.js';
import {
  classifyAccountFailure,
} from './route-account-failure.js';
import { RoutePlanError } from './route-planner-state.js';
import type {
  PlannedRouteTarget, PreparedRouteAttempt, PriorityAccountExecutionOptions,
  PriorityAccountExecutionResult, RouteFailureClassification,
} from './routing-contracts.js';

export interface PriorityAccountCandidate {
  readonly candidateRef: string;
  readonly accountRef: string;
  readonly target: PlannedRouteTarget;
}

export interface PriorityAccountExecutionDeps {
  /** Active only when the stored plan carries the priority marker. */
  readonly active: boolean;
  readonly maxAttempts: number;
  readonly candidates: readonly PriorityAccountCandidate[];
  readonly prepare: (
    candidate: PriorityAccountCandidate, attemptIndex: number,
  ) => Promise<PreparedRouteAttempt>;
  readonly recover?: (
    candidate: PriorityAccountCandidate, attemptIndex: number,
  ) => Promise<PreparedRouteAttempt>;
}

const AUTH_FAILED: RouteFailureClassification = { reason: 'auth-failed', retryable: false, healthScope: 'account' };
const CANCELLED: RouteFailureClassification = { reason: 'cancelled', retryable: false, healthScope: 'account' };
const INVALID_REQUEST: RouteFailureClassification = { reason: 'invalid-request', retryable: false, healthScope: 'route' };

const sameRoute = (left: PlannedRouteTarget, right: PlannedRouteTarget): boolean =>
  left.providerId === right.providerId
  && left.transportProviderId === right.transportProviderId
  && left.modelId === right.modelId;

const isRemovedFailure = (error: unknown): boolean =>
  error instanceof Error && /removed/i.test(error.message);

/** Prepare failures that advance to the next account (design §4.2). */
const prepareAdvances = (error: unknown): boolean => {
  if (error instanceof RoutePlanError) return error.code === 'stale-candidate';
  if (error instanceof AccountTransportAcquireError) return !isRemovedFailure(error);
  return false;
};

/**
 * Sequential executor for one exact priority route group (design §4). Owns
 * preparation, classification, finalization, commitment and the served
 * event; consumer dispatch must not retry or finalize attempts itself.
 */
export const executePriorityAccountPlan = async <T>(
  deps: PriorityAccountExecutionDeps,
  // Reserved for per-request correlation by future finalization hooks.
  _requestId: string,
  options: PriorityAccountExecutionOptions<T>,
): Promise<PriorityAccountExecutionResult<T>> => {
  if (!deps.active) return { kind: 'legacy' };
  const { candidates } = deps;
  const first = candidates[0];
  if (!first || candidates.some((candidate) => !sameRoute(candidate.target, first.target))) {
    return {
      kind: 'terminal', classification: INVALID_REQUEST,
      error: new Error('Mixed-route priority account plan'),
    };
  }
  if (candidates.length > deps.maxAttempts) {
    return {
      kind: 'terminal', classification: INVALID_REQUEST,
      error: new Error('Priority account attempt budget exceeded'),
    };
  }
  const aborted = (): boolean => options.signal?.aborted ?? false;
  const cancelledResult = (): PriorityAccountExecutionResult<T> => ({
    kind: 'terminal', classification: CANCELLED,
    error: options.signal?.reason ?? new Error('Priority account execution cancelled'),
  });
  let lastClassification: RouteFailureClassification = INVALID_REQUEST;
  let lastError: unknown = new Error('No eligible priority account');
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    if (aborted()) return cancelledResult();
    let attempt: PreparedRouteAttempt;
    try {
      attempt = await deps.prepare(candidate, index);
    } catch (error) {
      if (aborted()) return cancelledResult();
      if (!prepareAdvances(error)) {
        return { kind: 'terminal', classification: classifyAccountFailure(error).classification, error };
      }
      lastClassification = error instanceof AccountTransportAcquireError ? AUTH_FAILED : INVALID_REQUEST;
      lastError = error;
      continue;
    }
    if (attempt.accountRef !== undefined && attempt.accountRef !== candidate.accountRef) {
      await attempt.releaseCancelled().catch(() => {});
      return {
        kind: 'terminal', classification: INVALID_REQUEST,
        error: new Error('Acquired account identity differs from the plan pin'),
      };
    }
    let committed = false;
    const markCommitted = async (): Promise<void> => {
      if (committed) return;
      committed = true;
      await attempt.markCommitted();
    };
    let value: T;
    try {
      value = await options.dispatch(attempt, {
        markCommitted,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      if (aborted()) {
        await attempt.releaseCancelled().catch(() => {});
        return cancelledResult();
      }
      const classified = classifyAccountFailure(error, { committed });
      const { classification } = classified;
      if (classified.action === 'rotate') {
        await attempt.recordOutcome(classification).catch(() => {});
        lastClassification = classification;
        lastError = error;
        continue;
      }
      if (classified.action === 'recover') {
        await attempt.recordOutcome(classification).catch(() => {});
        lastClassification = classification;
        lastError = error;
        continue;
      }
      await attempt.recordOutcome(classification).catch(() => {});
      return classified.action === 'provider-failure'
        ? { kind: 'provider-failure', classification, error }
        : { kind: 'terminal', classification, error };
    }
    await attempt.complete().catch(() => {});
    await options.onAccountServed?.({ type: 'account-served', accountId: candidate.accountRef });
    return { kind: 'served', value, accountId: candidate.accountRef };
  }
  return { kind: 'accounts-exhausted', classification: lastClassification, error: lastError };
};
