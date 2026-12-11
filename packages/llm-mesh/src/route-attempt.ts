import type { RankedRouteCandidate } from './route-selection.js';
import type { StoredPlan } from './route-planner-state.js';
import { RoutePlanError, subjectRef } from './route-planner-state.js';
import { isPreparedNativeMessages } from './native-messages.js';
import type {
  AccountDirectoryPort,
  Clock,
  PreparedRouteAttempt,
  RouteFailureClassification,
  VerifiedRoutingSubject,
} from './routing-contracts.js';

export const prepareStoredRouteAttempt = async (input: {
  readonly stored: StoredPlan | undefined;
  readonly subject: VerifiedRoutingSubject;
  readonly planRef: string;
  readonly candidateRef: string;
  readonly requestId: string;
  readonly attemptIndex: number;
  readonly directory: AccountDirectoryPort;
  /**
   * Same-account recovery reacquisition: the refresh lands inside the
   * directory call, so the candidate revision still guards entry, and
   * the attested revision of the fresh acquisition is then compared
   * against a fresh listing — never skipped (design §5 invariant 2).
   */
  readonly recovery?: boolean;
  readonly clock: Clock;
  readonly isNativeTarget?: (target: { readonly providerId: string; readonly modelId: string }) => boolean;
  readonly onOutcome: (
    stored: StoredPlan,
    candidate: RankedRouteCandidate,
    classification: RouteFailureClassification,
  ) => void;
  readonly onCommitted: (stored: StoredPlan, candidate: RankedRouteCandidate) => void | Promise<void>;
  readonly onSuccess: (stored: StoredPlan, candidate: RankedRouteCandidate) => void | Promise<void>;
  readonly onCancelled: (stored: StoredPlan, candidate: RankedRouteCandidate) => void;
}): Promise<PreparedRouteAttempt> => {
  const { stored } = input;
  if (!stored || stored.plan.planRef !== input.planRef) {
    throw new RoutePlanError('Unknown route plan', 'invalid-plan');
  }
  if (stored.subjectRef !== subjectRef(input.subject)) {
    throw new RoutePlanError('Route plan belongs to another owner', 'invalid-plan');
  }
  if (Date.parse(stored.plan.expiresAt) <= input.clock.now().getTime()) {
    throw new RoutePlanError('Route plan expired', 'expired-plan');
  }
  const candidate = stored.candidates[input.attemptIndex];
  if (!candidate || candidate.candidateRef !== input.candidateRef) {
    throw new RoutePlanError('Candidate does not match attempt index', 'invalid-plan');
  }
  const claim = [input.candidateRef, input.requestId, input.attemptIndex].join('\u001f');
  if (stored.claimedAttempts.has(claim)) {
    throw new RoutePlanError('Route attempt was already prepared', 'invalid-plan');
  }
  stored.claimedAttempts.add(claim);
  const current = (await input.directory.listEligible(input.subject)).find(
    (account) => account.accountRef === candidate.account.accountRef,
  );
  if (!current || current.readiness !== 'ready'
    || current.revision !== candidate.account.revision) {
    throw new RoutePlanError('Candidate account changed after planning', 'stale-candidate');
  }
  const attempt = await input.directory.prepareAttempt({
    subject: input.subject,
    ...(stored.affinityRef ? { affinityRef: stored.affinityRef } : {}),
    accountRef: current.accountRef,
    target: candidate.target,
    requestId: input.requestId,
    attemptIndex: input.attemptIndex,
  });
  if (input.recovery) {
    // A recovery port that attests no credential revision cannot prove
    // the replay uses the refreshed credential: fail closed instead of
    // skipping the check (design §5 invariant 2).
    if (attempt.revision === undefined) {
      await attempt.releaseCancelled().catch(() => {});
      throw new RoutePlanError(
        'Recovered attempt does not attest a credential revision', 'stale-candidate',
      );
    }
    const after = (await input.directory.listEligible(input.subject)).find(
      (account) => account.accountRef === candidate.account.accountRef,
    );
    if (!after || after.readiness !== 'ready' || after.revision !== attempt.revision) {
      await attempt.releaseCancelled().catch(() => {});
      throw new RoutePlanError('Recovered credential revision changed', 'stale-candidate');
    }
  }
  const nativeMessages = (
    current.nativeMessages?.contractVersion === 1
    && current.nativeMessages.protocol === 'anthropic-messages'
    && input.isNativeTarget?.(candidate.target) === true
    && isPreparedNativeMessages(attempt.nativeMessages)
    && attempt.nativeMessages.modelId === candidate.target.modelId
  ) ? attempt.nativeMessages : undefined;
  let committed = false;
  let terminal = false;
  return {
    attemptRef: attempt.attemptRef,
    ...(attempt.accountRef !== undefined ? { accountRef: attempt.accountRef } : {}),
    ...(attempt.revision !== undefined ? { revision: attempt.revision } : {}),
    ...(attempt.authRefreshConsumed ? { authRefreshConsumed: true as const } : {}),
    ...(nativeMessages ? { nativeMessages } : {}),
    generate: (request) => attempt.generate(request),
    stream: (request) => attempt.stream(request),
    recordOutcome: async (classification, usage) => {
      if (terminal) return;
      terminal = true;
      input.onOutcome(
        stored, candidate, committed ? { ...classification, committed: true } : classification,
      );
      await attempt.recordOutcome(classification, usage);
    },
    markCommitted: async () => {
      if (committed) return;
      committed = true;
      await input.onCommitted(stored, candidate);
      await attempt.markCommitted();
    },
    complete: async (usage) => {
      if (terminal) return;
      terminal = true;
      await input.onSuccess(stored, candidate);
      await attempt.complete(usage);
    },
    releaseCancelled: async () => {
      if (terminal) return;
      terminal = true;
      input.onCancelled(stored, candidate);
      await attempt.releaseCancelled();
    },
    releaseForRecovery: async () => {
      if (terminal) return { recordOutcome: async () => {}, discard: async () => {} };
      // Release the live acquisition before same-account reacquisition;
      // a directory without the deferred hook keeps only the planner
      // outcome below (its own deferred outcome is already released).
      // Terminal latches only once the release actually happened: a
      // rejected release leaves the attempt finalizable so the caller
      // can still record the outcome deterministically.
      const deferredAttempt = attempt.releaseForRecovery
        ? await attempt.releaseForRecovery()
        : undefined;
      if (!deferredAttempt) await attempt.releaseCancelled();
      terminal = true;
      let settled = false;
      return {
        recordOutcome: async (classification, usage) => {
          if (settled) return;
          settled = true;
          input.onOutcome(
            stored, candidate,
            committed ? { ...classification, committed: true } : classification,
          );
          await deferredAttempt?.recordOutcome(classification, usage);
        },
        discard: async () => {
          if (settled) return;
          settled = true;
          input.onCancelled(stored, candidate);
          await deferredAttempt?.discard();
        },
      };
    },
  };
};
