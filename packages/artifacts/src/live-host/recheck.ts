import type { HandoffClaims } from './handoff.js';

/** Host state read INSIDE the host publication transaction, on the locked binding and job rows (A-LIVE §8.3). */
export interface AttemptFence { runId: string; attempt: number }
export interface HostRecheckView {
  /** Authenticated host scope; never taken from the handoff. */
  scopeId: string;
  /** Operator pause or kill switch for sandbox publication. */
  killSwitch: boolean;
  /** Exact builder image digest strings (A-LIVE §8.1). */
  imageAllowlist: readonly string[];
  currentReleaseId: string | null;
  /** The required head is reachable on the bound branch, observed in this transaction. */
  headReachable: boolean;
  binding: { artifactId: string; state: string; generation: number; executor: string; autoPublish: boolean;
    pendingJobId: string | null; pendingCommitSha: string | null;
    /** Binding owner's principalId (personalPrincipalId, attachedBy fallback): the builder seeds its
     * binding view from this field when the binding was never reconciled. */
    ownerId: string };
  /** The persisted G0 v3 §2.6 job; `fence` is the attempt last admitted by `resolvePendingJob`. */
  job: { jobId: string; state: string; bindingGeneration: number; commitSha: string; expectedCurrentReleaseId: string | null;
    fence: AttemptFence | null } | undefined;
  /** Current owner/code rights and host write scope; the automatic policy and the §5.3.1 progress predicate or the
   * separately recorded initial exception. */
  policy: { ownerAuthorized: boolean; automaticAuthorized: boolean; automaticEligible: boolean };
}
export const RECHECK_REFUSALS = ['scope_mismatch', 'publication_paused', 'generation_mismatch', 'job_not_pending',
  'attempt_fenced', 'policy_refused', 'head_unreachable', 'release_conflict', 'image_not_allowed'] as const;
export type RecheckRefusal = typeof RECHECK_REFUSALS[number];
/** The host job the builder may build (A-LIVE §8.4 server-resolved commit), from `resolvePendingJob`. */
export interface HostJob { jobId: string; generation: number; headSha: string; expectedReleaseId: string | null;
  /** Binding owner's principalId, copied from the pending job's binding: the builder's only owner source
   * before the first live reconcile. */
  ownerId: string }

function pending(view: HostRecheckView, jobId: string, generation: number) {
  const { binding, job } = view;
  return job !== undefined && ['build_pending', 'building'].includes(job.state) && binding.state === 'build_pending'
    && binding.executor === 'sandbox' && binding.pendingJobId === jobId && job.jobId === jobId
    && binding.generation === generation && job.bindingGeneration === generation
    && binding.pendingCommitSha === job.commitSha ? job : undefined;
}
/** The §8.3 facts every sealed completion carries, whichever executor produced it. */
export type CompletionFacts = Pick<HandoffClaims, 'scopeId' | 'artifactId' | 'jobId' | 'kind' | 'runId' | 'attempt'
  | 'generation' | 'commitSha' | 'expectedReleaseId'>;
/** Every §8.3 final recheck, in order; null admits. acceptHandoff applies it; the host only supplies the view. */
export function publicationRecheck(view: HostRecheckView, claims: HandoffClaims): RecheckRefusal | null {
  return completionRecheck(view, claims)
    ?? (view.imageAllowlist.includes(claims.tuple.builderImageDigest) ? null : 'image_not_allowed');
}
/** The same rechecks without the builder image, which an isolate build does not have: its executor identity is the
 * provenance admitted with the completion signature. */
export function completionRecheck(view: HostRecheckView, claims: CompletionFacts): RecheckRefusal | null {
  if (claims.scopeId !== view.scopeId || claims.artifactId !== view.binding.artifactId) return 'scope_mismatch';
  if (view.killSwitch || view.binding.state === 'paused') return 'publication_paused';
  if (claims.generation !== view.binding.generation) return 'generation_mismatch';
  const job = pending(view, claims.jobId, claims.generation);
  if (!job || job.commitSha !== claims.commitSha) return 'job_not_pending';
  if (job.fence?.runId !== claims.runId || job.fence.attempt !== claims.attempt) return 'attempt_fenced';
  if (claims.kind === 'explicit' ? view.policy.ownerAuthorized !== true
    : !(view.binding.autoPublish === true && view.policy.automaticAuthorized === true && view.policy.automaticEligible === true)) {
    return 'policy_refused';
  }
  if (view.headReachable !== true) return 'head_unreachable';
  if (claims.expectedReleaseId !== job.expectedCurrentReleaseId || view.currentReleaseId !== job.expectedCurrentReleaseId) return 'release_conflict';
  return null;
}
/** Host side of the builder's job resolution: only the binding's pending job at its generation, never a caller SHA.
 * The attempt fence is monotonic; the host persists the returned fence on the job in the same transaction. */
export function resolvePendingJob(view: HostRecheckView, jobId: string, fence: AttemptFence): { job: HostJob; fence: AttemptFence } | null {
  const job = pending(view, jobId, view.binding.generation);
  if (!job || typeof fence?.runId !== 'string' || !fence.runId || !Number.isSafeInteger(fence.attempt) || fence.attempt < 1
    || (job.fence && (fence.attempt < job.fence.attempt || (fence.attempt === job.fence.attempt && fence.runId !== job.fence.runId)))) {
    return null;
  }
  return { job: { jobId, generation: job.bindingGeneration, headSha: job.commitSha, expectedReleaseId: job.expectedCurrentReleaseId,
    ownerId: view.binding.ownerId }, fence: { runId: fence.runId, attempt: fence.attempt } };
}
