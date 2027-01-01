// SPDX-License-Identifier: Apache-2.0
import {
  declaredExecutionFeatures, mappingContentSha256, modelProfiles, resolveRequestedTargets,
  type CapabilitySupport, type LaunchRoutingContract, type TargetMapping,
} from '@sentropic/llm-mesh';
import type { AccountPublic } from '@sentropic/llm-mesh/enrollment';

export const OWNER = 'stp-local';
export const MISTRAL_TRANSPORT = 'mistral-key';

export const directToolCalls = (support: CapabilitySupport): boolean =>
  support === 'supported' || (support === 'unknown' && declaredExecutionFeatures(MISTRAL_TRANSPORT).includes('named-tool-choice'));

export const directModels = modelProfiles.filter(({ providerId, modelId }) => {
  if (providerId !== 'mistral') return false;
  const route = resolveRequestedTargets({ requestedModel: modelId });
  return route.kind === 'known' && route.targets.some((target) =>
    target.reason === 'exact' && target.providerId === 'mistral' && target.model === modelId);
});

const targets: Record<string, readonly TargetMapping[]> = Object.fromEntries(directModels.map(({ modelId }) =>
  [modelId, [{ providerId: 'mistral', transportProviderId: MISTRAL_TRANSPORT, model: modelId }]]));
const revision = mappingContentSha256(targets);

export function launchContract(accounts: readonly AccountPublic[]): LaunchRoutingContract | null {
  const local = accounts.filter((account) => account.providerId === MISTRAL_TRANSPORT && account.status !== 'reauth_required');
  if (local.length === 0) return null;
  return { version: 1, revision, ownerScopeRef: OWNER, exactModels: Object.keys(targets),
    authorizedAccountRefs: local.map(({ accountId }) => accountId).sort(), rotateAccounts: false,
    effortPolicy: { mode: 'preserve' },
    mapping: { id: 'stp-mistral-key', revision, contentSha256: revision, targets } };
}
