import { modelProfiles, type ModelProfile } from './catalog.js';
import { modelSupportsCapability, type ModelEquivalenceCouncil } from './equivalence-council.js';
import { transportSupportsExecutionFeatures, type ExecutionFeature } from './execution-features.js';
import type { EligibleAccountDescriptor, PlannedRouteTarget, RoutePlanInput } from './routing-contracts.js';
import {
  resolveRouteStrategy, RoutePolicyError, type RoutePolicy, type RouteSelector,
} from './routing-policy.js';
import {
  createCanonicalTargetCandidatesResolver,
  GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS,
  resolveTargetCapabilitySource,
  isExactModelTarget,
  isRetiredRoutingModelId,
  normalizeExactModelId,
} from './routing-targets.js';
import { launchTargets, LaunchRoutingContractError } from './launch-routing-contract.js';
export interface RankedRouteCandidate {
  readonly account: EligibleAccountDescriptor;
  readonly target: PlannedRouteTarget;
}

export type RouteCandidateSelection =
  | { readonly kind: 'candidates'; readonly candidates: readonly RankedRouteCandidate[] }
  | { readonly kind: 'unknown-model'; readonly requestedModel: string }
  | {
    readonly kind: 'capabilities-unmet'; readonly requestedModel: string;
    /**
     * Requested execution features no resolved target supports (spec §16.7:
     * the gateway names the first mapped one as the refusal field path).
     * Empty when the refusal comes from the capability filter instead.
     */
    readonly unmetExecutionFeatures: readonly ExecutionFeature[];
  }
  | { readonly kind: 'no-eligible-account'; readonly requestedModel: string };

export interface ResolvedRouteTarget {
  readonly providerId: string;
  readonly modelId: string;
  readonly transportProviderId?: string;
  readonly effort?: string;
  readonly transportPreferences?: readonly string[];
  readonly reason: PlannedRouteTarget['reason'];
}
const resolveCanonicalTargets = createCanonicalTargetCandidatesResolver();
const resolveMappedTargets = createCanonicalTargetCandidatesResolver({ allowEquivalentModels: true });
const supportsCapabilities = (
  profile: ModelProfile | undefined,
  required: RoutePlanInput['requiredCapabilities'],
): boolean => !required?.length
  || required.every((capability) => modelSupportsCapability(profile, capability));

const selectorMatches = (
  selector: RouteSelector,
  candidate: RankedRouteCandidate,
  requestedModel: string,
): boolean =>
  (!selector.providerId || selector.providerId === candidate.target.providerId)
  && (!selector.modelId || selector.modelId === candidate.target.modelId)
  && (!selector.alias || selector.alias === requestedModel)
  && (!selector.transportProviderId
    || selector.transportProviderId === candidate.target.transportProviderId)
  && (!selector.diagnosticAccountRef
    || selector.diagnosticAccountRef === candidate.account.diagnosticAccountRef);

export type RequestedTargetResolution =
  | { readonly kind: 'known'; readonly targets: readonly {
  providerId: string;
  model: string;
  transportProviderId?: string;
  effort?: string;
  reason: 'exact' | 'alias';
}[]; readonly useFaithfulAnthropicTarget: boolean }
  | { readonly kind: 'unknown-model'; readonly requestedModel: string };

const sameTarget = (left: {
  readonly providerId: string; readonly transportProviderId?: string; readonly model: string;
  readonly effort?: string;
}, right: {
  readonly providerId: string; readonly transportProviderId?: string; readonly model: string;
  readonly effort?: string;
}): boolean => left.providerId === right.providerId
  && left.transportProviderId === right.transportProviderId
  && left.model === right.model
  && left.effort === right.effort;

export const resolveRequestedTargets = (request: RoutePlanInput, allowEquivalentModels = false): RequestedTargetResolution => {
  const { requestedModel } = request;
  if (isRetiredRoutingModelId(requestedModel)) return { kind: 'unknown-model', requestedModel };
  const selected = request.launchRoutingContract ? launchTargets(request.launchRoutingContract, requestedModel) : undefined;
  const canonicalTargets = selected ?? (allowEquivalentModels ? resolveMappedTargets : resolveCanonicalTargets)(requestedModel);
  const model = normalizeExactModelId(requestedModel);
  const profile = modelProfiles.find((candidate) => candidate.modelId === model);
  const fallbackProfile = profile && !GATEWAY_ALIAS_ONLY_CLAUDE_MODEL_IDS.has(profile.modelId)
    ? profile
    : undefined;
  if (canonicalTargets.length === 0 && !fallbackProfile && resolveMappedTargets(requestedModel).length === 0) {
    return { kind: 'unknown-model', requestedModel };
  }
  const standardTargets = canonicalTargets.length > 0
    ? canonicalTargets
    : fallbackProfile ? [{ providerId: fallbackProfile.providerId, model: fallbackProfile.modelId, transportProviderId: undefined }] : [];
  const faithfulClaudeTarget = requestedModel.startsWith('claude-')
    ? standardTargets.find((target) => target.providerId === 'anthropic')
    : undefined;
  const useFaithfulAnthropicTarget = faithfulClaudeTarget
    && modelProfiles.some((profile) => profile.providerId === faithfulClaudeTarget.providerId
      && profile.modelId === faithfulClaudeTarget.model);
  // Per-request explicit restrictions apply later as filters and may
  // yield no route.
  const override = request.targetCandidatesOverride;
  if (request.launchRoutingContract && override
    && JSON.stringify(override) !== JSON.stringify(selected ?? standardTargets)) throw new LaunchRoutingContractError();
  if (!allowEquivalentModels && !selected && override?.some((target) => !isExactModelTarget(requestedModel, target))) throw new LaunchRoutingContractError();
  const targets = selected ?? (override && useFaithfulAnthropicTarget
    ? [
      faithfulClaudeTarget,
      ...override.filter((target) => !sameTarget(faithfulClaudeTarget, target)),
    ]
    : override ?? standardTargets);
  return {
    kind: 'known',
    targets: targets.map((target) => ({
    ...target,
    reason: requestedModel === target.model ? 'exact' as const : 'alias' as const,
    })),
    useFaithfulAnthropicTarget: Boolean(useFaithfulAnthropicTarget),
  };
};

export type RouteTargetResolution =
  | {
    readonly kind: 'targets';
    /** Requested targets followed by fresh council equivalents, before the capability filter. */
    readonly targets: readonly ResolvedRouteTarget[];
    readonly capableTargets: readonly ResolvedRouteTarget[];
    /** Known Claude id: only the first capable target that has accounts is planned. */
    readonly faithfulClaude: boolean;
  }
  | { readonly kind: 'unknown-model'; readonly requestedModel: string }
  | {
    readonly kind: 'capabilities-unmet'; readonly requestedModel: string;
    /**
     * Requested execution features no resolved target supports (spec §16.7:
     * the gateway names the first mapped one as the refusal field path).
     * Empty when the refusal comes from the capability filter instead.
     */
    readonly unmetExecutionFeatures: readonly ExecutionFeature[];
  };

/**
 * Requested execution features no candidate target supports. A target with an
 * unpinned transport is kept for the plan-time account check, so it never
 * marks a feature unmet here. In request order; empty when execution
 * features are not (one of) the refusal cause(s).
 */
const unmetExecutionFeatures = (
  request: RoutePlanInput,
  targets: readonly ResolvedRouteTarget[],
): readonly ExecutionFeature[] => {
  const required = request.requiredExecutionFeatures;
  if (!required || required.length === 0 || targets.length === 0) return [];
  return required.filter((feature) => !targets.some((target) =>
    transportSupportsExecutionFeatures(target.transportProviderId, [feature])));
};

/**
 * Account-independent target resolution shared by planning and quoting:
 * requested targets, council equivalents fresh at `now`, capability filter and
 * the faithful Claude rule. Pure: no clock read, no I/O.
 */
export const resolveRouteTargets = (
  request: RoutePlanInput,
  policy: RoutePolicy,
  council: ModelEquivalenceCouncil,
  now: Date,
): RouteTargetResolution => {
  const resolution = resolveRequestedTargets(request, policy.allowEquivalentModels);
  if (resolution.kind === 'unknown-model') return resolution;
  const targets: ResolvedRouteTarget[] = resolution.targets.map((resolved) => ({
    providerId: resolved.providerId,
    modelId: resolved.model,
    ...(resolved.effort ? { effort: resolved.effort } : {}),
    ...(resolved.transportProviderId
      ? { transportProviderId: resolved.transportProviderId }
      : {}),
    reason: resolved.reason,
  }));
  if (policy.allowEquivalentModels) {
    const nowMs = now.getTime();
    for (const resolved of resolution.targets) {
      const group = council.groups.find((candidate) =>
        Date.parse(candidate.expiresAt) > nowMs
        && candidate.evidence.length > 0
        && candidate.members.some((member) =>
          member.providerId === resolved.providerId && member.modelId === resolved.model));
      group?.members.filter((member) =>
        !targets.some((target) => target.providerId === member.providerId
          && target.modelId === member.modelId))
        .sort((left, right) => left.rank - right.rank)
        .forEach((member) => targets.push({
          providerId: member.providerId,
          modelId: member.modelId,
          ...(member.effort ? { effort: member.effort } : {}),
          ...(member.transportPreferences
            ? { transportPreferences: member.transportPreferences }
            : {}),
          reason: 'equivalent',
        }));
    }
  }

  const supportsTargetCapabilities = (target: ResolvedRouteTarget): boolean => {
    const capabilitySource = resolveTargetCapabilitySource({
      providerId: target.providerId,
      transportProviderId: target.transportProviderId ?? '',
      model: target.modelId,
    });
    const targetProfile = modelProfiles.find((profile) =>
      profile.providerId === capabilitySource.providerId
      && profile.modelId === capabilitySource.model);
    return supportsCapabilities(targetProfile, request.requiredCapabilities);
  };
  // Execution-feature eligibility of the actual model/transport pair (spec
  // §16.3): account-independent here (mesh-known table; unpinned stays for
  // the plan-time account check). Shared by planning and quoting.
  const supportsTargetExecution = (target: ResolvedRouteTarget): boolean =>
    transportSupportsExecutionFeatures(target.transportProviderId, request.requiredExecutionFeatures);
  const supportsTarget = (target: ResolvedRouteTarget): boolean =>
    supportsTargetCapabilities(target) && supportsTargetExecution(target);
  const faithfulClaude = request.requestedModel.startsWith('claude-')
    && resolution.useFaithfulAnthropicTarget;
  if (faithfulClaude && targets[0] && !supportsTarget(targets[0])) {
    return {
      kind: 'capabilities-unmet', requestedModel: request.requestedModel,
      unmetExecutionFeatures: unmetExecutionFeatures(request, [targets[0]]),
    };
  }
  const capableTargets = targets.filter(supportsTarget);
  if (!faithfulClaude && targets.length > 0 && capableTargets.length === 0) {
    return {
      kind: 'capabilities-unmet', requestedModel: request.requestedModel,
      unmetExecutionFeatures: unmetExecutionFeatures(request, targets),
    };
  }
  return { kind: 'targets', targets, capableTargets, faithfulClaude };
};

export const selectRouteCandidates = (input: {
  readonly request: RoutePlanInput;
  readonly policy: RoutePolicy;
  readonly council: ModelEquivalenceCouncil;
  readonly accounts: readonly EligibleAccountDescriptor[];
  readonly roundRobinOffset?: number;
  readonly now?: Date;
  readonly applyAttemptLimit?: boolean;
}): RouteCandidateSelection => {
  const resolution = resolveRouteTargets(
    input.request, input.policy, input.council, input.now ?? new Date(),
  );
  if (resolution.kind !== 'targets') return resolution;
  const { targets, capableTargets, faithfulClaude } = resolution;
  const candidatesFor = (target: ResolvedRouteTarget): RankedRouteCandidate[] => input.accounts
      .filter((account) => account.readiness === 'ready'
        && (!input.request.launchRoutingContract || input.request.launchRoutingContract.authorizedAccountRefs.includes(account.accountRef))
        && account.targetProviderId === target.providerId
        && account.supportedModelIds.includes(target.modelId)
        && (!target.transportProviderId
          || target.transportProviderId === account.transportProviderId)
        && transportSupportsExecutionFeatures(
          account.transportProviderId,
          input.request.requiredExecutionFeatures,
          account.supportedExecutionFeatures))
      .map((account): RankedRouteCandidate => ({
        account,
        target: {
          requestedModel: input.request.requestedModel,
          providerId: target.providerId,
          modelId: target.modelId,
          transportProviderId: account.transportProviderId,
          ...(target.effort ? { effort: target.effort } : {}),
          reason: target.reason,
        },
      }));
  let candidates: RankedRouteCandidate[] = [];
  for (const target of capableTargets) {
    const candidatesForTarget = candidatesFor(target);
    if (candidatesForTarget.length > 0) {
      candidates = faithfulClaude ? candidatesForTarget : [...candidates, ...candidatesForTarget];
      if (faithfulClaude) break;
    }
  }
  if (input.request.explicit) {
    candidates = candidates.filter((candidate) =>
      selectorMatches(input.request.explicit!, candidate, input.request.requestedModel));
  }
  const priorityMode = input.policy.accountFailover === 'priority';
  if (priorityMode) {
    for (const candidate of candidates) {
      const { priority } = candidate.account;
      if (priority !== undefined && !Number.isSafeInteger(priority)) {
        throw new RoutePolicyError([
          `invalid account priority for ${candidate.account.diagnosticAccountRef}: `
          + 'priority must be a finite safe integer',
        ]);
      }
    }
  }
  const strategy = resolveRouteStrategy(input.policy, input.request);
  const preferredExactTransport = candidates
    .filter((candidate) => candidate.target.reason !== 'equivalent')
    .sort((left, right) => Date.parse(right.account.enrollmentCompletedAt)
      - Date.parse(left.account.enrollmentCompletedAt))[0]?.account.transportProviderId;
  const targetFor = (candidate: RankedRouteCandidate) => targets.find((target) =>
    target.providerId === candidate.target.providerId && target.modelId === candidate.target.modelId);
  candidates.sort((left, right) => {
    if (strategy.kind === 'ordered') {
      const rank = (candidate: RankedRouteCandidate) => strategy.preferences.findIndex(
        (selector) => selectorMatches(selector, candidate, input.request.requestedModel));
      const leftRank = rank(left); const rightRank = rank(right);
      if (leftRank !== rightRank) return (leftRank < 0 ? Number.MAX_SAFE_INTEGER : leftRank)
        - (rightRank < 0 ? Number.MAX_SAFE_INTEGER : rightRank);
    }
    const classRank = (candidate: RankedRouteCandidate) =>
      candidate.target.reason === 'equivalent' ? 1 : 0;
    if (classRank(left) !== classRank(right)) return classRank(left) - classRank(right);
    if (input.policy.preferSameTransport && classRank(left) === 1 && preferredExactTransport) {
      const sameTransportRank = (candidate: RankedRouteCandidate) =>
        candidate.account.transportProviderId === preferredExactTransport ? 0 : 1;
      if (sameTransportRank(left) !== sameTransportRank(right)) {
        return sameTransportRank(left) - sameTransportRank(right);
      }
    }
    const transportRank = (candidate: RankedRouteCandidate) => {
      const rank = targetFor(candidate)?.transportPreferences
        ?.indexOf(candidate.account.transportProviderId) ?? -1;
      return rank < 0 ? Number.MAX_SAFE_INTEGER : rank;
    };
    if (transportRank(left) !== transportRank(right)) return transportRank(left) - transportRank(right);
    if (priorityMode) {
      const priorityOrder = (right.account.priority ?? 0) - (left.account.priority ?? 0);
      if (priorityOrder !== 0) return priorityOrder;
    }
    return Date.parse(right.account.enrollmentCompletedAt)
      - Date.parse(left.account.enrollmentCompletedAt)
      || left.account.diagnosticAccountRef.localeCompare(right.account.diagnosticAccountRef);
  });
  if (strategy.kind === 'round-robin' && candidates.length > 1) {
    const offset = (input.roundRobinOffset ?? 0) % candidates.length;
    candidates = [...candidates.slice(offset), ...candidates.slice(0, offset)];
  }
  const selected = input.applyAttemptLimit === false
    ? candidates
    : candidates.slice(0, input.policy.maxAttempts);
  return selected.length > 0
    ? { kind: 'candidates', candidates: selected }
    : { kind: 'no-eligible-account', requestedModel: input.request.requestedModel };
};
