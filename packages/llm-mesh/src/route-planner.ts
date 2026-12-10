import { DEFAULT_MODEL_EQUIVALENCE_COUNCIL, type ModelEquivalenceCouncil } from './equivalence-council.js';
import { prepareStoredRouteAttempt } from './route-attempt.js';
import { InMemoryRouteHealth } from './route-health.js';
import {
  affinityRef, RoutePlanError, SequentialIdFactory,
  routingOwnerRef, subjectRef, type StoredAffinity, type StoredCandidate, type StoredPlan,
} from './route-planner-state.js';
import { executePriorityAccountPlan as executePriorityAccountPlanCore } from './route-account-executor.js';
import {
  isNativeMessagesTarget, NATIVE_ANTHROPIC_MESSAGES_MODEL_IDS,
  validateNativeModelAllowlist,
} from './native-messages.js';
import { resolveRequestedTargets, selectRouteCandidates, type RankedRouteCandidate } from './route-selection.js';
import type {
  AccountDirectoryPort, AffinityDescription, Clock, IdFactory, PreparedRouteAttempt,
  AffinityMutationEvent, PriorityAccountExecutionOptions, PriorityAccountExecutionResult,
  RouteAvailabilityDiagnostic, RouteFailureClassification, RoutePlan, RoutePlanInput, RoutePlanner,
  VerifiedRoutingSubject,
  RouteModelInventoryEntry, RouteQuote, RouteQuoteInput,
} from './routing-contracts.js';
import { computeRouteQuoteRef, isQuotedRouteTarget, quoteRoute, resolveQuotePolicy } from './route-quote.js';
import {
  InMemoryRoutePolicyProfiles, resolveRouteStrategy, RoutePolicyError,
} from './routing-policy.js';
import { LaunchRoutingContractError } from './launch-routing-contract.js';
import type { RouteAffinityStore, RouteAffinityKey } from './ports/route-affinity-store.js';

export interface InMemoryRoutePlannerOptions {
  readonly directory: AccountDirectoryPort;
  readonly council?: ModelEquivalenceCouncil;
  readonly profiles?: InMemoryRoutePolicyProfiles;
  readonly nativeMessagesModelIds?: readonly string[];
  readonly clock?: Clock;
  readonly idFactory?: IdFactory;
  readonly planTtlMs?: number;
  readonly maximumPlanEntries?: number;
  readonly maximumAffinityEntries?: number;
  readonly maximumRoundRobinEntries?: number;
  readonly affinityAudit?: (event: AffinityMutationEvent) => void;
  readonly affinityStore?: RouteAffinityStore;
}
export class InMemoryRoutePlanner implements RoutePlanner {
  private readonly plans = new Map<string, StoredPlan>();
  private readonly affinities = new Map<string, StoredAffinity>();
  private readonly roundRobin = new Map<string, {
    committedOffset: number;
    reservations: Set<string>;
  }>();
  private readonly clock: Clock;
  private readonly ids: IdFactory;
  private readonly council: ModelEquivalenceCouncil;
  private readonly profiles: InMemoryRoutePolicyProfiles;
  private readonly health: InMemoryRouteHealth;
  private readonly nativeMessagesModelIds: readonly string[];
  private readonly planTtlMs: number;
  private readonly maximumPlanEntries: number;
  private readonly maximumAffinityEntries: number;
  private readonly maximumRoundRobinEntries: number;

  constructor(private readonly options: InMemoryRoutePlannerOptions) {
    this.clock = options.clock ?? { now: () => new Date() };
    this.ids = options.idFactory ?? new SequentialIdFactory();
    this.council = options.council ?? DEFAULT_MODEL_EQUIVALENCE_COUNCIL;
    this.profiles = options.profiles ?? new InMemoryRoutePolicyProfiles();
    this.health = new InMemoryRouteHealth(this.clock);
    this.nativeMessagesModelIds = options.nativeMessagesModelIds !== undefined
      ? validateNativeModelAllowlist(options.nativeMessagesModelIds)
      : NATIVE_ANTHROPIC_MESSAGES_MODEL_IDS;
    this.planTtlMs = options.planTtlMs ?? 30_000;
    this.maximumPlanEntries = Math.max(1, options.maximumPlanEntries ?? 1_000);
    this.maximumAffinityEntries = Math.max(1, options.maximumAffinityEntries ?? 10_000);
    this.maximumRoundRobinEntries = Math.max(
      this.maximumPlanEntries,
      options.maximumRoundRobinEntries ?? 10_000,
    );
  }
  async listModels(
    subject: VerifiedRoutingSubject,
  ): Promise<readonly RouteModelInventoryEntry[]> {
    const accounts = await this.options.directory.listEligible(subject);
    const inventory = new Map<string, RouteModelInventoryEntry>();
    for (const account of accounts) {
      if (account.readiness !== 'ready') continue;
      for (const modelId of account.supportedModelIds) {
        const key = `${account.targetProviderId}\u001f${modelId}`;
        inventory.set(key, { modelId, providerId: account.targetProviderId });
      }
    }
    return [...inventory.values()].sort((left, right) =>
      left.modelId.localeCompare(right.modelId)
      || left.providerId.localeCompare(right.providerId));
  }
  /**
   * Read-only per-transport availability for a requested model (Lot 7).
   * Same transport resolution as the plan no-route branch, without planning
   * side effects — the budget admission path uses it to explain empty quotes.
   */
  async describeAvailability(
    subject: VerifiedRoutingSubject,
    input: Pick<RoutePlanInput, 'requestedModel' | 'targetCandidatesOverride' | 'explicit' | 'launchRoutingContract' | 'policyOverride' | 'policyProfile'>,
  ): Promise<readonly RouteAvailabilityDiagnostic[]> {
    return this.matchingAvailabilityDiagnostics(subject, input);
  }
  private async matchingAvailabilityDiagnostics(
    subject: VerifiedRoutingSubject,
    input: Pick<RoutePlanInput, 'requestedModel' | 'targetCandidatesOverride' | 'explicit' | 'launchRoutingContract' | 'policyOverride' | 'policyProfile'>,
  ): Promise<readonly RouteAvailabilityDiagnostic[]> {
    // A diagnostic is only pertinent when it belongs to the requested
    // route's transports. Surfacing listDiagnostics[0] unfiltered once
    // prescribed a `muse reauthenticate` for an explicit codex request.
    // The model-derived resolution ignores `explicit`, so an explicit
    // transport restriction wins over it here.
    const explicitTransport = input.explicit?.transportProviderId;
    const resolution = resolveRequestedTargets(input, resolveQuotePolicy(input, this.profiles).policy.allowEquivalentModels);
    const transports = new Set<string>(
      explicitTransport
        ? [explicitTransport]
        : resolution.kind === 'known'
          ? resolution.targets
            .map((target) => target.transportProviderId)
            .filter((transport): transport is string => typeof transport === 'string')
          : [],
    );
    const diagnostics = await this.options.directory.listDiagnostics?.(subject) ?? [];
    return diagnostics.filter((entry) => transports.has(entry.transportProviderId));
  }
  async plan(subject: VerifiedRoutingSubject, input: RoutePlanInput): Promise<RoutePlan> {
    if (input.launchRoutingContract && input.launchRoutingContract.ownerScopeRef !== subject.ownerScopeRef) throw new LaunchRoutingContractError();
    this.evictPlans();
    const { profile, policy: resolvedPolicy } = resolveQuotePolicy(input, this.profiles);
    const { quote } = input;
    if (quote) this.assertQuoteMatches(input, quote, profile?.name, profile?.revision);
    const policy = quote && quote.maxAttempts < resolvedPolicy.maxAttempts
      ? { ...resolvedPolicy, maxAttempts: quote.maxAttempts }
      : resolvedPolicy;
    const inQuoteTarget = (target: RankedRouteCandidate['target']): boolean =>
      !quote || isQuotedRouteTarget(quote, target);
    const inQuote = (candidate: RankedRouteCandidate): boolean => inQuoteTarget(candidate.target);
    const strategy = resolveRouteStrategy(policy, input);
    if (policy.accountFailover === 'priority') {
      if (strategy.kind !== 'last-enrolled') {
        throw new RoutePolicyError([
          'strategy must be last-enrolled with accountFailover priority',
        ]);
      }
      if (input.affinityKey) {
        throw new RoutePolicyError([
          'affinityKey is incompatible with accountFailover priority',
        ]);
      }
    }
    const affinityStoreKey = await this.readDurableAffinity(subject, input);
    let affinity = input.affinityKey
      ? this.affinities.get(affinityRef(subject, input.affinityKey, input.workspaceId))
      : undefined;
    const accounts = await this.options.directory.listEligible(subject);
    const roundRobinKey = `${routingOwnerRef(subject)}\u001f${input.requestedModel}`;
    const roundRobinState = strategy.kind === 'round-robin'
      ? this.roundRobin.get(roundRobinKey)
      : undefined;
    const roundRobinOffset = roundRobinState
      ? roundRobinState.committedOffset + roundRobinState.reservations.size
      : 0;
    const selection = selectRouteCandidates({
      request: input, policy, council: this.council, accounts,
      roundRobinOffset,
      // A pinned plan resolves council freshness at the quote instant, like the quote.
      now: quote ? new Date(quote.quotedAt) : this.clock.now(),
      applyAttemptLimit: false,
    });
    if (selection.kind === 'unknown-model') {
      throw new RoutePlanError('Unknown requested model', 'unknown-model');
    }
    if (selection.kind === 'capabilities-unmet') {
      throw new RoutePlanError('Required capabilities are unavailable', 'capabilities-unmet',
        undefined, undefined, selection.unmetExecutionFeatures);
    }
    if (input.nativeMessages === true) {
      // Adapted from R: R also rejected exclusive launch aliases here, but W
      // folds every launch alias into LAUNCH_ALIAS_ROUTE_MAPPINGS with no
      // exclusive codex pin, so the native-target check alone decides.
      if (!isNativeMessagesTarget({ providerId: 'anthropic', modelId: input.requestedModel }, this.nativeMessagesModelIds)) {
        throw new RoutePlanError(
          'Native Anthropic Messages execution is unavailable for this request',
          'native-unavailable',
        );
      }
    }
    let candidates = selection.kind === 'candidates' ? [...selection.candidates] : [];
    if (input.nativeMessages === true) {
      const hadCandidates = candidates.length > 0;
      candidates = candidates.filter((candidate) =>
        candidate.account.nativeMessages?.contractVersion === 1
        && candidate.account.nativeMessages.protocol === 'anthropic-messages'
        && isNativeMessagesTarget(candidate.target, this.nativeMessagesModelIds)
        && candidate.target.modelId === input.requestedModel);
      if (hadCandidates && candidates.length === 0) {
        throw new RoutePlanError(
          'Native Anthropic Messages execution is unavailable for this request',
          'native-unavailable',
        );
      }
    }
    const priorityMode = policy.accountFailover === 'priority';
    if (priorityMode && candidates.length > 0) {
      // One exact route group per priority plan (design §3.2): the group of
      // the first, highest-priority candidate. One candidate per account.
      const first = candidates[0]!.target;
      const seenAccounts = new Set<string>();
      candidates = candidates.filter((candidate) => {
        if (candidate.target.providerId !== first.providerId
          || candidate.target.transportProviderId !== first.transportProviderId
          || candidate.target.modelId !== first.modelId) return false;
        if (seenAccounts.has(candidate.account.accountRef)) return false;
        seenAccounts.add(candidate.account.accountRef);
        return true;
      });
    }
    // With a quote, an affinity to an unquoted target is ignored for selection
    // (for example a sticky model the request no longer asks for).
    const stickyAccount = affinity
      ? accounts.find((entry) => entry.accountRef === affinity!.accountRef)
      : undefined;
    if (
      affinity && policy.stickyAccount
      && (!input.nativeMessages || (
        stickyAccount?.nativeMessages?.contractVersion === 1
        && stickyAccount.nativeMessages.protocol === 'anthropic-messages'
        && isNativeMessagesTarget(affinity.target, this.nativeMessagesModelIds)
        && affinity.target.modelId === input.requestedModel
      ))
    ) {
      const account = stickyAccount;
      if (!account) {
        throw new RoutePlanError('Pinned account is unavailable', 'no-route');
      } else if (account.readiness !== 'ready') {
        candidates = [];
      } else {
        const sameAccount = candidates.filter((candidate) =>
          candidate.account.accountRef === affinity!.accountRef);
        const rotated = policy.rotateEquivalentAccounts
          ? candidates.filter((candidate) => candidate.account.accountRef !== affinity!.accountRef)
          : [];
        // A pin selects an account, never an obsolete model or an unauthorized target.
        candidates = this.visibleCandidates([...sameAccount.map((candidate) => ({ ...candidate,
          target: { ...candidate.target, reason: 'sticky' as const } })), ...rotated], inQuote, policy);
      }
    } else {
      candidates = this.visibleCandidates(candidates, inQuote, policy);
    }
    if (policy.accountFailover === 'priority' && candidates.length > policy.maxAttempts) {
      throw new RoutePlanError(
        'Priority account failover attempt budget cannot accommodate all '
        + 'eligible accounts in the selected group',
        'invalid-plan',
      );
    }
    if (candidates.length === 0) {
      const matching = await this.matchingAvailabilityDiagnostics(subject, input);
      const diagnostic = matching[0];
      throw new RoutePlanError(
        diagnostic?.message ?? 'No eligible route',
        'no-route',
        diagnostic,
        matching.length > 0 ? matching : undefined,
      );
    }
    const planRef = this.ids.next('plan');
    const storedCandidates = candidates.map((candidate) => ({
      ...candidate, candidateRef: this.ids.next('candidate'),
    }));
    const hadAffinity = Boolean(affinity);
    if (affinityStoreKey && !affinity) {
      const first = storedCandidates[0]!;
      affinity = { affinityRef: affinityRef(subject, input.affinityKey!, input.workspaceId),
        accountRef: first.account.accountRef, diagnosticAccountRef: first.account.diagnosticAccountRef,
        revision: 1, accountEpoch: 1, target: first.target, promoted: false };
      await this.options.affinityStore!.compareAndSet(affinityStoreKey, 0, { ...affinityStoreKey,
        revision: 1, accountEpoch: 1, accountRef: affinity.accountRef,
        diagnosticAccountRef: affinity.diagnosticAccountRef, target: affinity.target });
      this.affinities.set(affinity.affinityRef, affinity);
    }
    const effectiveAffinity = affinity;
    // Active only when at least two accounts are configured for the exact
    // group (ready or not); a single configured account stays legacy (T02).
    const firstTarget = storedCandidates[0]!.target;
    const configuredInGroup = priorityMode
      ? accounts.filter((account) => account.targetProviderId === firstTarget.providerId
        && account.transportProviderId === firstTarget.transportProviderId
        && account.supportedModelIds.includes(firstTarget.modelId)).length
      : 0;
    const plan: RoutePlan = {
      planRef,
      expiresAt: new Date(this.clock.now().getTime() + this.planTtlMs).toISOString(),
      candidateRefs: storedCandidates.map((candidate) => candidate.candidateRef),
      policy,
      ...(priorityMode && configuredInGroup >= 2 ? { accountFailover: 'priority' as const } : {}),
      councilRevision: this.council.revision,
      diagnostics: storedCandidates.map((candidate) => ({
        candidateRef: candidate.candidateRef,
        diagnosticAccountRef: candidate.account.diagnosticAccountRef,
        requestedModel: input.requestedModel,
        actualProviderId: candidate.target.providerId,
        actualModelId: candidate.target.modelId,
        actualTransportProviderId: candidate.target.transportProviderId,
        reason: candidate.target.reason,
        cacheContinuityRisk: Boolean(effectiveAffinity && effectiveAffinity.accountRef !== candidate.account.accountRef),
      })),
    };
    this.plans.set(planRef, {
      plan, subjectRef: subjectRef(subject), candidates: storedCandidates, policy,
      hadAffinity,
      ...(affinityStoreKey ? { affinityStoreKey } : {}),
      ...(effectiveAffinity ? { affinityRevision: effectiveAffinity.revision } : {}),
      ...(profile ? {
        policyProfileName: profile.name,
        policyProfileRevision: profile.revision,
      } : {}),
      ...(input.affinityKey
        ? { affinityRef: affinityRef(subject, input.affinityKey, input.workspaceId) }
        : {}),
      claimedAttempts: new Set(),
      ...(strategy.kind === 'round-robin' && !effectiveAffinity ? { roundRobinKey } : {}),
    });
    if (strategy.kind === 'round-robin' && !effectiveAffinity) {
      const state = this.roundRobin.get(roundRobinKey) ?? {
        committedOffset: 0,
        reservations: new Set<string>(),
      };
      state.reservations.add(planRef);
      this.touchRoundRobin(roundRobinKey, state);
    }
    this.trimPlans();
    return plan;
  }
  quote(input: RouteQuoteInput): RouteQuote {
    return quoteRoute(input, {
      council: this.council,
      profiles: this.profiles,
      nativeMessagesModelIds: this.nativeMessagesModelIds,
    });
  }
  private assertQuoteMatches(input: RoutePlanInput, quote: RouteQuote,
    profileName: string | undefined, profileRevision: string | undefined): void {
    const { quoteRef, ...body } = quote;
    if (quote.requestedModel !== input.requestedModel
      || !Number.isFinite(Date.parse(quote.quotedAt))
      || quote.councilRevision !== this.council.revision
      || quote.policyRevision !== (profileRevision ?? 'default')
      || quoteRef !== computeRouteQuoteRef(input, profileName, body)) {
      throw new RoutePlanError('Route quote does not match this plan', 'quote-mismatch');
    }
  }
  private keepQuoted(candidates: RankedRouteCandidate[],
    inQuote: (candidate: RankedRouteCandidate) => boolean): RankedRouteCandidate[] {
    const quoted = candidates.filter(inQuote);
    if (candidates.length > 0 && quoted.length === 0) {
      throw new RoutePlanError('No planned route is covered by the quote', 'quote-mismatch');
    }
    return quoted;
  }
  /**
   * Health-filter candidates. Suppression-based failover stands, except for a
   * lone quoted candidate suppressed only by locally uncommitted failures
   * (no upstream output observed before failing): as an availability policy
   * it degrades instead of starving the only route. This records local
   * observation only — the provider may still have accepted the request
   * before the connection failed. Committed failures stay strict, as does
   * multi-route suppression, and provider rate limits keep their
   * Retry-After window even on a lone route.
   */
  private visibleCandidates(candidates: RankedRouteCandidate[],
    inQuote: (candidate: RankedRouteCandidate) => boolean,
    policy: {
      readonly maxAttempts: number; readonly rotateEquivalentAccounts: boolean;
      readonly accountFailover?: string;
    }): RankedRouteCandidate[] {
    const quoted = this.keepQuoted(candidates, inQuote);
    const visible = quoted.filter((candidate) => !this.health.isSuppressed(candidate));
    if (visible.length > 0) {
      const kept = policy.rotateEquivalentAccounts
        ? visible : visible.filter((candidate) => candidate.account.accountRef === visible[0]!.account.accountRef);
      // Priority mode validates the attempt budget against the full
      // eligible group instead of silently truncating it (design §4.3).
      return policy.accountFailover === 'priority' ? kept : kept.slice(0, policy.maxAttempts);
    }
    const [only] = quoted;
    if (quoted.length === 1 && only && this.health.suppressedDegradable(only)) return quoted;
    return [];
  }
  async prepareAttempt(subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    requestId: string, attemptIndex: number): Promise<PreparedRouteAttempt> {
    const stored = this.plans.get(planRef);
    if (stored?.affinityStoreKey && this.options.affinityStore) {
      const row = await this.options.affinityStore.read(stored.affinityStoreKey);
      if (!row || row.revision !== stored.affinityRevision) throw new RoutePlanError('Durable affinity revision changed', 'conflict');
    }
    if (stored?.plan.councilRevision !== this.council.revision) {
      throw new RoutePlanError('Route council revision changed', 'invalid-plan');
    }
    if (stored?.affinityRef && stored.affinityRevision !== undefined
      && this.affinities.get(stored.affinityRef)?.revision !== stored.affinityRevision) {
      throw new RoutePlanError('Route affinity revision changed', 'conflict');
    }
    if (stored?.policyProfileName && this.profiles.list().find(
      (profile) => profile.name === stored.policyProfileName,
    )?.revision !== stored.policyProfileRevision) {
      throw new RoutePlanError('Route policy revision changed', 'invalid-plan');
    }
    try {
      return await prepareStoredRouteAttempt({
        stored, subject, planRef, candidateRef, requestId, attemptIndex,
        directory: this.options.directory, clock: this.clock,
        isNativeTarget: (target) => isNativeMessagesTarget(target, this.nativeMessagesModelIds),
        ...this.attemptHooks(),
      });
    } catch (error) {
      if (stored && attemptIndex + 1 >= stored.candidates.length) {
        this.releaseRoundRobin(stored);
      }
      throw error;
    }
  }

  private attemptHooks() {
    return {
      onOutcome: (activePlan: StoredPlan, candidate: RankedRouteCandidate,
        failure: RouteFailureClassification) => {
        this.health.record(candidate, failure, activePlan.policy);
        const terminalCandidate = activePlan.candidates.at(-1) === candidate;
        if (!failure.retryable || terminalCandidate) this.releaseRoundRobin(activePlan);
      },
      onCommitted: (activePlan: StoredPlan, candidate: RankedRouteCandidate) =>
        this.bind(activePlan, candidate),
      onSuccess: (activePlan: StoredPlan, candidate: RankedRouteCandidate) => {
        this.health.clear(candidate);
        return this.bind(activePlan, candidate);
      },
      onCancelled: (activePlan: StoredPlan) => this.releaseRoundRobin(activePlan),
    };
  }

  async executePriorityAccountPlan<T>(
    subject: VerifiedRoutingSubject,
    planRef: string,
    requestId: string,
    options: PriorityAccountExecutionOptions<T>,
  ): Promise<PriorityAccountExecutionResult<T>> {
    const stored = this.plans.get(planRef);
    if (!stored) return { kind: 'legacy' };
    // A planRef resolved under another subject must never execute here
    // (design §3.2 owner boundary), checked before any preparation.
    if (stored.subjectRef !== subjectRef(subject)) {
      return {
        kind: 'terminal',
        classification: { reason: 'invalid-request', retryable: false, healthScope: 'route' },
        error: new RoutePlanError('Route plan belongs to another owner', 'invalid-plan'),
      };
    }
    const directory = this.options.directory;
    return executePriorityAccountPlanCore({
      active: stored.plan.accountFailover === 'priority',
      maxAttempts: stored.policy.maxAttempts,
      candidates: stored.candidates.map((candidate) => ({
        candidateRef: candidate.candidateRef,
        accountRef: candidate.account.accountRef,
        target: candidate.target,
        ownerScopeRef: subject.ownerScopeRef,
      })),
      prepare: (candidate, attemptIndex) =>
        this.prepareAttempt(subject, planRef, candidate.candidateRef, requestId, attemptIndex),
      ...(directory.recoverSameAccountAttempt ? {
        recover: (candidate, attemptIndex) => {
          const storedCandidate = stored.candidates
            .find((entry) => entry.candidateRef === candidate.candidateRef)!;
          return this.prepareRecoveryAttempt(
            subject, stored, storedCandidate, requestId, attemptIndex, options.signal,
          );
        },
      } : {}),
    }, requestId, options);
  }

  private async prepareRecoveryAttempt(
    subject: VerifiedRoutingSubject,
    stored: StoredPlan,
    candidate: StoredCandidate,
    requestId: string,
    attemptIndex: number,
    signal?: AbortSignal,
  ): Promise<PreparedRouteAttempt> {
    const directory = this.options.directory;
    if (!directory.recoverSameAccountAttempt) {
      throw new RoutePlanError('Account recovery is unavailable', 'invalid-plan');
    }
    return prepareStoredRouteAttempt({
      stored, subject,
      planRef: stored.plan.planRef,
      candidateRef: candidate.candidateRef,
      requestId: `${requestId}:recovery`,
      attemptIndex,
      directory: {
        listEligible: (entrySubject) => directory.listEligible(entrySubject),
        prepareAttempt: (input) => directory.recoverSameAccountAttempt!({
          ...input, ...(signal ? { signal } : {}),
        }),
      },
      skipRevisionCheck: true,
      clock: this.clock,
      isNativeTarget: (target) => isNativeMessagesTarget(target, this.nativeMessagesModelIds),
      ...this.attemptHooks(),
    });
  }

  describeAffinity(subject: VerifiedRoutingSubject, key: string, workspaceId?: string): AffinityDescription | null {
    return this.affinities.get(affinityRef(subject, key, workspaceId)) ?? null;
  }

  promoteAffinity(subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    expectedRevision?: number): AffinityDescription {
    return this.mutateAffinity(subject, planRef, candidateRef, false, expectedRevision);
  }

  rebindAffinity(subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    expectedRevision?: number): AffinityDescription {
    return this.mutateAffinity(subject, planRef, candidateRef, true, expectedRevision);
  }

  resetAffinity(subject: VerifiedRoutingSubject, key: string, expectedRevision?: number,
    workspaceId?: string): boolean {
    if (this.options.affinityStore) throw new RoutePlanError('Durable reset requires a new acknowledged session policy', 'conflict');
    const ref = affinityRef(subject, key, workspaceId); const current = this.affinities.get(ref);
    if (!current) return false;
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new RoutePlanError('Affinity revision changed', 'conflict');
    }
    const removed = this.affinities.delete(ref);
    if (removed) this.options.affinityAudit?.({
      operation: 'reset', subjectRef: subjectRef(subject), affinityRef: ref,
      previousRevision: current.revision, cacheContinuityRisk: false,
    });
    return removed;
  }

  private mutateAffinity(subject: VerifiedRoutingSubject, planRef: string, candidateRef: string,
    allowRebind: boolean, expectedRevision?: number): AffinityDescription {
    if (this.options.affinityStore) throw new RoutePlanError('Durable mutation requires a new acknowledged session policy', 'conflict');
    const stored = this.plans.get(planRef);
    if (!stored || stored.subjectRef !== subjectRef(subject) || !stored.affinityRef) {
      throw new RoutePlanError('Invalid affinity plan', 'invalid-plan');
    }
    const candidate = stored.candidates.find((entry) => entry.candidateRef === candidateRef);
    const current = this.affinities.get(stored.affinityRef);
    if (!candidate || !current) throw new RoutePlanError('Affinity candidate missing', 'invalid-plan');
    if (expectedRevision !== undefined && current.revision !== expectedRevision) {
      throw new RoutePlanError('Affinity revision changed', 'conflict');
    }
    const rebind = current.accountRef !== candidate.account.accountRef;
    if (rebind && !allowRebind) throw new RoutePlanError('Promotion cannot change account', 'conflict');
    const next: StoredAffinity = {
      ...current, accountRef: candidate.account.accountRef,
      diagnosticAccountRef: candidate.account.diagnosticAccountRef,
      target: candidate.target, revision: current.revision + 1, promoted: !rebind,
    };
    this.affinities.set(stored.affinityRef, next);
    this.trim(this.affinities, this.maximumAffinityEntries);
    this.options.affinityAudit?.({
      operation: rebind ? 'rebind' : 'promote', subjectRef: subjectRef(subject),
      affinityRef: stored.affinityRef, previousRevision: current.revision,
      nextRevision: next.revision, cacheContinuityRisk: rebind,
    });
    return next;
  }

  private async readDurableAffinity(subject: VerifiedRoutingSubject, input: RoutePlanInput): Promise<RouteAffinityKey | undefined> {
    if (!this.options.affinityStore) return undefined;
    const contract = input.launchRoutingContract;
    if (!contract || !input.affinityKey || !input.workspaceId) throw new LaunchRoutingContractError();
    const key = { ownerScopeRef: subject.ownerScopeRef, workspaceRef: input.workspaceId,
      clientSessionRef: input.affinityKey, policyRevision: contract.revision };
    const ref = affinityRef(subject, input.affinityKey, input.workspaceId);
    const row = await this.options.affinityStore.read(key);
    if (row) this.affinities.set(ref, { ...row, affinityRef: ref, promoted: false });
    else this.affinities.delete(ref);
    return key;
  }

  private async persistAffinity(stored: StoredPlan, next: StoredAffinity): Promise<void> {
    if (!stored.affinityStoreKey || !this.options.affinityStore) return;
    await this.options.affinityStore.compareAndSet(stored.affinityStoreKey, next.revision - 1, {
      ...stored.affinityStoreKey, revision: next.revision, accountRef: next.accountRef,
      diagnosticAccountRef: next.diagnosticAccountRef, accountEpoch: next.accountEpoch ?? 1,
      target: next.target,
    });
  }

  private async bind(stored: StoredPlan, candidate: RankedRouteCandidate): Promise<void> {
    this.commitRoundRobin(stored);
    if (!stored.affinityRef) return;
    const current = this.affinities.get(stored.affinityRef);
    if (current && !stored.affinityStoreKey && stored.policy.fallbackMode !== 'one-way') return;
    if (current?.accountRef === candidate.account.accountRef
      && current.target.providerId === candidate.target.providerId
      && current.target.modelId === candidate.target.modelId
      && current.target.transportProviderId === candidate.target.transportProviderId) return;
    const rebind = Boolean(current && current.accountRef !== candidate.account.accountRef);
    const next: StoredAffinity = {
      affinityRef: stored.affinityRef, accountRef: candidate.account.accountRef,
      diagnosticAccountRef: candidate.account.diagnosticAccountRef,
      target: candidate.target, revision: (current?.revision ?? 0) + 1,
      accountEpoch: (current?.accountEpoch ?? 1) + (rebind ? 1 : 0),
      promoted: Boolean(current && !rebind),
    };
    await this.persistAffinity(stored, next);
    stored.affinityRevision = next.revision;
    this.affinities.set(stored.affinityRef, next);
    this.trim(this.affinities, this.maximumAffinityEntries);
    if (current) this.options.affinityAudit?.({
      operation: rebind ? 'rebind' : 'promote', subjectRef: stored.subjectRef,
      affinityRef: stored.affinityRef, previousRevision: current.revision,
      nextRevision: next.revision, cacheContinuityRisk: rebind,
    });
  }

  private evictPlans(): void {
    const now = this.clock.now().getTime();
    for (const [ref, stored] of this.plans) {
      if (Date.parse(stored.plan.expiresAt) <= now) {
        this.releaseRoundRobin(stored);
        this.plans.delete(ref);
      }
    }
  }

  private commitRoundRobin(stored: StoredPlan): void {
    if (!stored.roundRobinKey) return;
    const state = this.roundRobin.get(stored.roundRobinKey);
    if (!state?.reservations.delete(stored.plan.planRef)) return;
    state.committedOffset += 1;
    this.touchRoundRobin(stored.roundRobinKey, state);
  }

  private releaseRoundRobin(stored: StoredPlan): void {
    if (!stored.roundRobinKey) return;
    const state = this.roundRobin.get(stored.roundRobinKey);
    if (!state) return;
    state.reservations.delete(stored.plan.planRef);
    this.touchRoundRobin(stored.roundRobinKey, state);
  }

  private touchRoundRobin(
    key: string,
    state: { committedOffset: number; reservations: Set<string> },
  ): void {
    this.roundRobin.delete(key);
    this.roundRobin.set(key, state);
    while (this.roundRobin.size > this.maximumRoundRobinEntries) {
      const removable = [...this.roundRobin].find(([, candidate]) =>
        candidate.reservations.size === 0);
      if (!removable) break;
      this.roundRobin.delete(removable[0]);
    }
  }

  private trimPlans(): void {
    while (this.plans.size > this.maximumPlanEntries) {
      const oldest = this.plans.entries().next().value as [string, StoredPlan] | undefined;
      if (!oldest) break;
      this.releaseRoundRobin(oldest[1]);
      this.plans.delete(oldest[0]);
    }
  }

  private trim<T>(entries: Map<string, T>, maximum: number): void {
    while (entries.size > maximum) {
      const oldest = entries.keys().next().value;
      if (!oldest) break;
      entries.delete(oldest);
    }
  }
}
