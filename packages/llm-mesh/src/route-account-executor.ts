import { AccountTransportAcquireError } from './account-transports.js';
import {
  accountRecoveryKindOf, classifyAccountFailure,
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
  /** Owner scope the candidate was planned under; mixing scopes is terminal. */
  readonly ownerScopeRef?: string;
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

/**
 * Observer failures never change execution: the attempt is already
 * finalized and served before this runs (design §4.1 item 6).
 */
const emitAccountServed = async (
  options: PriorityAccountExecutionOptions<unknown>,
  accountId: string,
): Promise<void> => {
  try {
    await options.onAccountServed?.({ type: 'account-served', accountId });
  } catch {
    // Swallowed by contract; observers must not affect serving.
  }
};

const isAsyncIterable = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value;

/**
 * A stream may report a pre-commit quota refusal as a typed error event
 * (mesh `StreamEvent` `{ type: 'error', data }`, or a provider event
 * `{ kind: 'error', ... }`) instead of throwing. As the first event a
 * quota refusal must classify exactly like a thrown dispatch failure —
 * never latch commitment or mark the refused account as served. Returned
 * as a thrown-shaped error carrying the event's structured fields so the
 * existing classification/rotation path handles it.
 *
 * Only quota evidence is pulled ahead of commitment. Every other
 * first-event error (authentication, malformed request, provider 5xx,
 * transport failure) keeps its previous behaviour: the first event
 * latches commitment and the frame is yielded on the served stream,
 * because genuine auth recovery, terminal refusals and provider failures
 * are owned by the transport's own recorder (design §4.2/§5) and must not
 * be moved before commitment by an in-stream frame.
 */
const streamQuotaRefusalError = (value: unknown): Error | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const data = record.type === 'error' && record.data && typeof record.data === 'object'
    ? record.data as Record<string, unknown>
    : undefined;
  const fields = data ?? (record.kind === 'error' ? record : undefined);
  if (!fields) return undefined;
  const message = typeof fields.message === 'string' && fields.message
    ? fields.message
    : 'Stream error event';
  const refusal = Object.assign(new Error(message), fields);
  // Structured quota evidence only (status 429 or a typed rate-limit
  // code); message prose never qualifies.
  return classifyAccountFailure(refusal).classification.reason === 'rate-limited'
    ? refusal
    : undefined;
};

const sameRoute = (
  left: PriorityAccountCandidate, right: PriorityAccountCandidate,
): boolean =>
  left.target.providerId === right.target.providerId
  && left.target.transportProviderId === right.target.transportProviderId
  && left.target.modelId === right.target.modelId
  && left.ownerScopeRef === right.ownerScopeRef;

/**
 * Prepare failures that advance to the next account (design §4.2): only
 * explicitly account-retryable refusals, branched on typed codes — never
 * message substrings. `access-unavailable` advances too: that seat's
 * credential is momentarily unreachable (locked keychain, awaiting the
 * next imported projection), which is exactly what failover exists for.
 * Removal-barrier (`account-removed`) and owner-scope (`scope-mismatch`)
 * violations, and every other refusal, are terminal.
 */
const ACCOUNT_RETRYABLE_ACQUIRE_CODES = new Set([
  'no_account', 'no_active_account', 'access-unavailable',
]);
const prepareAdvances = (error: unknown): boolean => {
  if (error instanceof RoutePlanError) return error.code === 'stale-candidate';
  if (error instanceof AccountTransportAcquireError) {
    return ACCOUNT_RETRYABLE_ACQUIRE_CODES.has(error.code);
  }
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
  // An active candidate without an owner scope cannot be proven to share
  // the group's scope: fail closed instead of treating two absent scopes
  // as equal (design §3.2 owner boundary).
  if (!first || candidates.some((candidate) => !candidate.ownerScopeRef)) {
    return {
      kind: 'terminal', classification: INVALID_REQUEST,
      error: new Error('Priority account candidate is missing its owner scope'),
    };
  }
  if (candidates.some((candidate) => !sameRoute(candidate, first))) {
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
    if (aborted()) {
      await attempt.releaseCancelled().catch(() => {});
      return cancelledResult();
    }
    let current = attempt;
    let replayUsed = false;
    let advance = false;
    while (!advance) {
      let committed = false;
      const markCommitted = async (): Promise<void> => {
        if (committed) return;
        committed = true;
        await current.markCommitted();
      };
      let value: T;
      try {
        value = await options.dispatch(current, {
          markCommitted,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (isAsyncIterable(value)) {
          // Pull the first event before accepting the stream: a failure
          // here is pre-commit and classifies like a dispatch failure,
          // while the first event latches commitment (design §4.5). Only
          // a quota refusal is converted into that failure.
          const iterator = value[Symbol.asyncIterator]();
          const first = await iterator.next();
          const quotaRefusal = first.done ? undefined : streamQuotaRefusalError(first.value);
          if (quotaRefusal) {
            await iterator.return?.().catch(() => {});
            throw quotaRefusal;
          }
          const servedId = current.accountRef ?? candidate.accountRef;
          if (first.done) {
            await current.complete().catch(() => {});
            await emitAccountServed(options, servedId);
            return { kind: 'served', value, accountId: servedId };
          }
          await markCommitted();
          await emitAccountServed(options, servedId);
          const wrapped = (async function* () {
            let finalized = false;
            try {
              yield first.value;
              let step = await iterator.next();
              while (!step.done) {
                yield step.value;
                step = await iterator.next();
              }
              finalized = true;
              await current.complete().catch(() => {});
            } catch (streamError) {
              finalized = true;
              const classifiedStream = classifyAccountFailure(streamError, { committed: true });
              await current.recordOutcome(classifiedStream.classification).catch(() => {});
              throw streamError;
            } finally {
              // Consumer abandonment (break/return) still finalizes the
              // acquisition exactly once (design §5 invariant 5, T39),
              // using the one cancellation convention of this executor:
              // release without an outcome, never a recorded suppression.
              if (!finalized) {
                finalized = true;
                await current.releaseCancelled().catch(() => {});
              }
              await iterator.return?.().catch(() => {});
            }
          })();
          return { kind: 'served', value: wrapped as T, accountId: servedId };
        }
      } catch (error) {
        if (aborted()) {
          await current.releaseCancelled().catch(() => {});
          return cancelledResult();
        }
        const classified = classifyAccountFailure(error, { committed });
        const { classification } = classified;
        const mayRecover = classified.action === 'recover' && !committed && !replayUsed
          && !current.authRefreshConsumed && deps.recover !== undefined;
        if (mayRecover) {
          replayUsed = true;
          // Defer the auth outcome while refreshing the same account
          // exactly once (design §5): release the failed acquisition
          // first when the attempt offers the deferred hook, so the
          // same account never holds two live acquisitions during
          // refresh and reacquisition. A definitive refusal records the
          // deferred auth failure (§4.2); a transient refusal discards
          // it without quarantine; success discards it and replays on
          // the fresh acquisition. Attempts without the hook stay held
          // open until the refresh outcome is known (legacy ports).
          let deferred: Awaited<ReturnType<NonNullable<
            PreparedRouteAttempt['releaseForRecovery']>>> | undefined;
          if (current.releaseForRecovery) {
            try {
              deferred = await current.releaseForRecovery();
            } catch {
              // The release was rejected, so the failed acquisition may
              // still be live: never recover against it (two live
              // acquisitions). Record the auth outcome deterministically
              // on the still-finalizable attempt and advance.
              await current.recordOutcome(classification).catch(() => {});
              lastClassification = classification;
              lastError = error;
              advance = true;
              break;
            }
          }
          const settleDeferred = async (recordIt: boolean): Promise<void> => {
            if (deferred) {
              await (recordIt
                ? deferred.recordOutcome(classification)
                : deferred.discard()).catch(() => {});
            } else if (recordIt) {
              await current.recordOutcome(classification).catch(() => {});
            } else {
              await current.releaseCancelled().catch(() => {});
            }
          };
          let recovered: PreparedRouteAttempt;
          try {
            recovered = await deps.recover!(candidate, index);
          } catch (recoveryError) {
            if (aborted()) {
              await settleDeferred(false);
              return cancelledResult();
            }
            const kind = accountRecoveryKindOf(recoveryError);
            if (kind === 'removed' || kind === 'unsupported' || kind === 'terminal') {
              await settleDeferred(false);
              return { kind: 'terminal', classification, error: recoveryError };
            }
            await settleDeferred(kind === 'definitive');
            lastClassification = classification;
            lastError = error;
            advance = true;
            break;
          }
          await settleDeferred(false);
          if (aborted()) {
            await recovered.releaseCancelled().catch(() => {});
            return cancelledResult();
          }
          if (recovered.accountRef !== undefined
            && recovered.accountRef !== candidate.accountRef) {
            await recovered.releaseCancelled().catch(() => {});
            return {
              kind: 'terminal', classification: INVALID_REQUEST,
              error: new Error('Recovered account identity differs from the plan pin'),
            };
          }
          current = recovered;
          continue;
        }
        await current.recordOutcome(classification).catch(() => {});
        if (classified.action === 'rotate' || classified.action === 'recover') {
          lastClassification = classification;
          lastError = error;
          advance = true;
          break;
        }
        return classified.action === 'provider-failure'
          ? { kind: 'provider-failure', classification, error }
          : { kind: 'terminal', classification, error };
      }
      await current.complete().catch(() => {});
      const servedId = current.accountRef ?? candidate.accountRef;
      await emitAccountServed(options, servedId);
      return { kind: 'served', value, accountId: servedId };
    }
  }
  return { kind: 'accounts-exhausted', classification: lastClassification, error: lastError };
};
