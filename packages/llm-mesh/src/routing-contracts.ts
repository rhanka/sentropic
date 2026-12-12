import type { CapabilityRequirement } from './equivalence-council.js';
import type { ExecutionFeature } from './execution-features.js';
import type { GenerateRequest, GenerateResponse, StreamRequest, StreamResult } from './generation.js';
import type {
  NativeMessagesAdvertisement,
  NativeUsagePricing,
  PreparedNativeMessages,
} from './native-messages.js';
import type { RoutePolicy, RouteSelector } from './routing-policy.js';
import type { TargetMapping } from './routing-targets.js';
import type { LaunchRoutingContract } from './launch-routing-contract.js';

export interface VerifiedRoutingSubject {
  readonly principalRef: string;
  readonly ownerScopeRef: string;
  readonly grants?: readonly string[];
}

export interface EligibleAccountDescriptor {
  readonly accountRef: string;
  readonly diagnosticAccountRef: string;
  readonly targetProviderId: string;
  readonly transportProviderId: string;
  readonly supportedModelIds: readonly string[];
  readonly enrollmentCompletedAt: string;
  readonly readiness: 'ready' | 'cooldown' | 'reauth-required' | 'disabled';
  readonly revision: string;
  /**
   * Persisted account priority (higher wins) under priority failover.
   * Absent means 0. Only finite safe integers are valid in that mode.
   */
  readonly priority?: number;
  /**
   * Trusted runtime execution-feature declaration for this account (spec
   * §16.3): only controls the serving adapter actually forwards. Absent
   * means the mesh-known transport table applies; unknown support is not
   * support. Populated by the account directory from runtime declarations.
   */
  readonly supportedExecutionFeatures?: readonly ExecutionFeature[];
  /** Credential-free native advertisement; executable closures stay host-side. */
  readonly nativeMessages?: NativeMessagesAdvertisement;
}

export interface RouteAvailabilityDiagnostic {
  /**
   * 'rate-limited' reuses the RouteOutcomeReason vocabulary: a provider
   * quota/rate-limit refusal (HTTP 429 / RESOURCE_EXHAUSTED) on an account
   * whose credential is still valid. 'reauth-required' is reserved for an
   * invalid/expired credential (401 / invalid_grant / status reauth_required).
   */
  readonly code: 'reenrollment-required' | 'reauth-required' | 'rate-limited';
  readonly transportProviderId: string;
  readonly message: string;
  /** Provider-asked retry delay of a rate-limited refusal, when known (ms). */
  readonly retryAfterMs?: number;
  /** Same delay in whole seconds (Retry-After wire form), when known. */
  readonly retryAfter?: number;
}

export interface PlannedRouteTarget {
  readonly requestedModel: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly transportProviderId: string;
  readonly effort?: string;
  readonly reason: 'exact' | 'alias' | 'equivalent' | 'sticky' | 'promoted';
}

export interface RoutePlanInput {
  readonly launchRoutingContract?: LaunchRoutingContract;
  readonly requestedModel: string;
  /** Optional owner-scoped replacement; known Claude ids retain their Anthropic-first target. */
  readonly targetCandidatesOverride?: readonly TargetMapping[];
  readonly intent?: 'coding' | 'general' | 'reasoning' | 'fast';
  readonly requiredCapabilities?: readonly CapabilityRequirement[];
  /**
   * Finer-than-capability execution requirements (spec §16.3), derived by
   * the gateway from validated input — never a caller-supplied feature
   * list. Filters actual model/transport pairs in planning and quoting,
   * before acquisition; unknown support is not support.
   */
  readonly requiredExecutionFeatures?: readonly ExecutionFeature[];
  readonly affinityKey?: string;
  readonly workspaceId?: string;
  readonly policyProfile?: string;
  readonly policyOverride?: Partial<RoutePolicy>;
  readonly explicit?: RouteSelector;
  /** Required native execution; composes conjunctively with execution features. */
  readonly nativeMessages?: true;
  /** Pins the plan to a previously issued quote: no unquoted target, no larger attempt count. */
  readonly quote?: RouteQuote;
}

/** Per-request usage upper bound supplied by the caller (gateway-measured). */
export interface RouteUsageCeiling {
  /** Finite integer >= 0. */
  readonly inputTokens: number;
  /** Finite integer >= 1, the request ceiling after the gateway default. */
  readonly outputTokens: number;
  /** Finite integer >= 0 when present. */
  readonly reasoningTokens?: number;
  /** Finite integer >= 0 when present. */
  readonly imageUnits?: number;
  /** Finite integer >= 0 when present. */
  readonly toolCalls?: number;
}

export type RouteQuoteInput = Pick<RoutePlanInput, 'requestedModel' | 'targetCandidatesOverride' | 'intent'
  | 'launchRoutingContract'
  | 'requiredCapabilities' | 'requiredExecutionFeatures' | 'policyProfile' | 'policyOverride' | 'explicit'
  | 'nativeMessages'>
  & { readonly ceiling: RouteUsageCeiling; readonly now: Date };

export interface QuotedRouteCandidate {
  readonly providerId: string;
  readonly modelId: string;
  /** Present only when the route pins a transport; otherwise any enrolled transport may serve it. */
  readonly transportProviderId?: string;
  readonly reason: PlannedRouteTarget['reason'];
  /** Usage allowance for one attempt. */
  readonly allowance: RouteUsageCeiling;
  /** False when the serving transport may drop the output ceiling (codex). */
  readonly outputCeilingEnforced: boolean;
}

export interface RouteQuote {
  /** Deterministic digest of the route input, revisions and quoted body. */
  readonly quoteRef: string;
  readonly requestedModel: string;
  readonly candidates: readonly QuotedRouteCandidate[];
  /** Resolved policy attempt cap, 1..8. */
  readonly maxAttempts: number;
  /**
   * ISO instant of the quote's `now`; `plan({ quote })` evaluates council
   * freshness at this instant so the plan never diverges from the quote.
   */
  readonly quotedAt: string;
  /** Policy profile revision, or 'default' when no profile applies. */
  readonly policyRevision: string;
  readonly councilRevision: string;
}

export type RouteQuoteErrorCode =
  | 'unknown-model'
  | 'capabilities-unmet'
  | 'native-unavailable'
  | 'invalid-ceiling'
  | 'too-many-candidates';

export interface RouteDiagnostic {
  readonly candidateRef: string;
  readonly diagnosticAccountRef: string;
  readonly requestedModel: string;
  readonly actualProviderId: string;
  readonly actualModelId: string;
  readonly actualTransportProviderId: string;
  readonly reason: PlannedRouteTarget['reason'];
  readonly cacheContinuityRisk: boolean;
  readonly suppressed?: boolean;
}

export interface RoutePlan {
  readonly planRef: string;
  readonly expiresAt: string;
  readonly candidateRefs: readonly string[];
  readonly policy: RoutePolicy;
  readonly councilRevision: string;
  readonly diagnostics: readonly RouteDiagnostic[];
  /** Present only on an active priority-failover plan (see route-planner). */
  readonly accountFailover?: 'priority';
}

export interface RouteModelInventoryEntry {
  readonly modelId: string;
  readonly providerId: string;
}

export type RouteOutcomeReason =
  | 'success'
  | 'network-unavailable'
  | 'provider-5xx'
  | 'rate-limited'
  | 'auth-failed'
  | 'reauth-required'
  | 'unsupported-model'
  | 'invalid-request'
  | 'permission-denied'
  | 'cancelled';

export interface RouteFailureClassification {
  readonly reason: RouteOutcomeReason;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly healthScope: 'route' | 'account' | 'transport' | 'provider-model';
  /**
   * True when the upstream produced output before failing (locally observed
   * stream commitment). A committed failure must never be retried implicitly
   * (duplicate dispatch risk); an uncommitted failure failed before any
   * locally observed upstream output and degrades as an availability policy.
   * Commitment is local observation only — it cannot prove the provider did
   * not execute. Stamped by the local attempt wrapper; the public
   * `recordOutcome` type also accepts the property and the wrapper forwards
   * caller-supplied classifications.
   */
  readonly committed?: boolean;
}

/** Physical attempt counts; optional native pricing evidence is trusted observer data. */
export interface RouteAttemptUsage extends NativeUsagePricing {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimated: boolean;
}

/**
 * One-shot deferred outcome recorder returned by
 * `PreparedRouteAttempt.releaseForRecovery`. Exactly one of
 * `recordOutcome` or `discard` settles it; later calls are no-ops.
 */
export interface DeferredRouteAttemptOutcome {
  recordOutcome(
    classification: RouteFailureClassification, usage?: RouteAttemptUsage,
  ): Promise<void>;
  discard(): Promise<void>;
}

export interface PreparedRouteAttempt {
  readonly attemptRef: string;
  /**
   * Account this attempt was actually acquired for, when the directory can
   * attest it. The priority executor verifies it against the plan pin
   * before dispatch; absent keeps legacy directories compatible.
   */
  readonly accountRef?: string;
  /**
   * True when preparation already consumed this account's one refresh for
   * the request (expiry refresh during acquisition), so a serving auth
   * failure must not refresh again.
   */
  readonly authRefreshConsumed?: boolean;
  /**
   * Credential revision the directory attests for this acquisition, in
   * the same form as `EligibleAccountDescriptor.revision`. Recovery
   * reacquisition requires this attestation and compares it against a
   * fresh eligibility listing: an unattested or superseded credential
   * is never replayed on (design §5 invariant 2).
   */
  readonly revision?: string;
  readonly nativeMessages?: PreparedNativeMessages;
  generate(request: GenerateRequest): Promise<GenerateResponse>;
  stream(request: StreamRequest): Promise<StreamResult>;
  recordOutcome(classification: RouteFailureClassification, usage?: RouteAttemptUsage): Promise<void>;
  markCommitted(): Promise<void>;
  complete(usage?: RouteAttemptUsage): Promise<void>;
  releaseCancelled(): Promise<void>;
  /**
   * Optional deferred finalization for same-account recovery (design
   * §5): release the live acquisition now, so a directory enforcing one
   * live acquisition per account can reacquire the same account, while
   * keeping a one-shot recorder for the deferred auth outcome. The
   * attempt is terminal afterwards; settle the recorder exactly once.
   * Directories that enforce one live acquisition per account must
   * implement this hook for priority recovery to replay.
   */
  releaseForRecovery?(): Promise<DeferredRouteAttemptOutcome>;
}

export interface AccountDirectoryPort {
  listEligible(subject: VerifiedRoutingSubject): Promise<readonly EligibleAccountDescriptor[]>;
  listDiagnostics?(
    subject: VerifiedRoutingSubject,
  ): Promise<readonly RouteAvailabilityDiagnostic[]>;
  prepareAttempt(input: {
    readonly subject: VerifiedRoutingSubject;
    /** Mesh-internal affinity reference; never exposed in a route plan. */
    readonly affinityRef?: string;
    readonly accountRef: string;
    readonly target: PlannedRouteTarget;
    readonly requestId: string;
    readonly attemptIndex: number;
  }): Promise<PreparedRouteAttempt>;
  /**
   * Optional same-account recovery for the priority executor: refresh the
   * account's own grant through existing machinery, reacquire a fresh
   * attempt pinned to the same account, and return it. Implementations
   * throw `AccountRecoveryError` kinds for removed/unsupported/transient/
   * definitive outcomes; secrets never cross this port.
   */
  recoverSameAccountAttempt?(input: {
    readonly subject: VerifiedRoutingSubject;
    readonly accountRef: string;
    readonly target: PlannedRouteTarget;
    readonly requestId: string;
    readonly attemptIndex: number;
    readonly signal?: AbortSignal;
  }): Promise<PreparedRouteAttempt>;
}

/** Emitted once per logical request by the account that served it. */
export interface AccountServedEvent {
  readonly type: 'account-served';
  readonly accountId: string;
}

export type PriorityAccountExecutionResult<T> =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'served'; readonly value: T; readonly accountId: string }
  | {
    readonly kind: 'accounts-exhausted';
    readonly classification: RouteFailureClassification;
    readonly error: unknown;
  }
  | {
    readonly kind: 'provider-failure';
    readonly classification: RouteFailureClassification;
    readonly error: unknown;
  }
  | {
    readonly kind: 'terminal';
    readonly classification: RouteFailureClassification;
    readonly error: unknown;
  };

export interface PriorityAccountExecutionOptions<T> {
  /**
   * Consumer dispatch for one prepared attempt. It must not retry or
   * finalize the attempt itself; the executor owns finalization.
   */
  readonly dispatch: (
    attempt: PreparedRouteAttempt,
    controls: {
      readonly markCommitted: () => Promise<void>;
      readonly signal?: AbortSignal;
    },
  ) => Promise<T>;
  readonly signal?: AbortSignal;
  readonly onAccountServed?: (event: AccountServedEvent) => void | Promise<void>;
}

export interface Clock {
  now(): Date;
}

export interface IdFactory {
  next(prefix: 'plan' | 'candidate' | 'attempt'): string;
}

export interface AffinityDescription {
  readonly affinityRef: string;
  readonly revision: number;
  readonly diagnosticAccountRef: string;
  readonly target: PlannedRouteTarget;
  readonly promoted: boolean;
}

export interface AffinityMutationEvent {
  readonly operation: 'promote' | 'reset' | 'rebind';
  readonly subjectRef: string;
  readonly affinityRef: string;
  readonly previousRevision: number;
  readonly nextRevision?: number;
  readonly cacheContinuityRisk: boolean;
}

export interface RoutePlanner {
  /** Owner-scoped executable inventory for provider-compatible model listing. */
  listModels?(
    subject: VerifiedRoutingSubject,
  ): Promise<readonly RouteModelInventoryEntry[]>;
  plan(subject: VerifiedRoutingSubject, input: RoutePlanInput): Promise<RoutePlan>;
  /** Pure, synchronous candidate and usage bounds; never touches accounts. */
  quote?(input: RouteQuoteInput): RouteQuote;
  /**
   * Read-only per-transport availability for a requested model (Lot 7):
   * the transport-matching `listDiagnostics` entries, no planning side
   * effects. Optional so hand-rolled planners keep compiling.
   */
  describeAvailability?(
    subject: VerifiedRoutingSubject,
    input: Pick<RoutePlanInput, 'requestedModel' | 'targetCandidatesOverride' | 'explicit'>,
  ): Promise<readonly RouteAvailabilityDiagnostic[]>;
  prepareAttempt(
    subject: VerifiedRoutingSubject,
    planRef: string,
    candidateRef: string,
    requestId: string,
    attemptIndex: number,
  ): Promise<PreparedRouteAttempt>;
  /**
   * Mesh-owned sequential execution of an active priority plan (design
   * §4.1). Optional so hand-rolled planners stay compatible; when the plan
   * carries no priority marker the result is `legacy` and nothing was
   * dispatched.
   */
  executePriorityAccountPlan?<T>(
    subject: VerifiedRoutingSubject,
    planRef: string,
    requestId: string,
    options: PriorityAccountExecutionOptions<T>,
  ): Promise<PriorityAccountExecutionResult<T>>;
  describeAffinity(
    subject: VerifiedRoutingSubject, affinityKey: string, workspaceId?: string,
  ): AffinityDescription | null;
  promoteAffinity(
    subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    expectedRevision?: number,
  ): AffinityDescription;
  rebindAffinity(
    subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    expectedRevision?: number,
  ): AffinityDescription;
  resetAffinity(
    subject: VerifiedRoutingSubject, affinityKey: string, expectedRevision?: number,
    workspaceId?: string,
  ): boolean;
}
