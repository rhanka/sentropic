import { z } from 'zod';
import { PRODUCT_API_VERSION, PRODUCT_SCHEMA_VERSION } from '../product/envelope';
import { LIVE_FRESHNESS_POLICY_VERSION } from '../product/freshness';
import { gitInputs, type GitOperation } from '../product/git-input';

export const gitTools = [
  ['git_live_declare', 'declare', 'Declare a Git Live worktree for the current principal.'],
  ['git_live_revise', 'revise', 'Revise authorized roots or a code workspace binding.'],
  ['git_live_declarations_list', 'list', 'List visible Git Live declarations in update order.'],
  ['git_live_withdraw', 'withdraw', 'Withdraw a declaration and request private data purge.'],
  ['git_live_status', 'status', 'Read hosted Git Live availability and freshness for a code workspace.'],
] as const;

const identity = { declarationId: z.string(), cloneId: z.string(), worktreeId: z.string() };
const declaration = z.strictObject({
  ...identity, declarationRevision: z.int().positive(), authorizedRoots: z.array(z.string()),
  bindingRevision: z.int().positive().nullable(), serverIssuer: z.string().nullable(),
  serverWorkspaceId: z.string().nullable(), state: z.literal('declared'), updatedAt: z.iso.datetime(),
});
const envelope = {
  apiVersion: z.literal(PRODUCT_API_VERSION), schemaVersion: z.literal(PRODUCT_SCHEMA_VERSION),
  generatedAt: z.iso.datetime(), requestId: z.string(), status: z.literal('ok'),
  freshness: z.strictObject({
    policyVersion: z.literal(LIVE_FRESHNESS_POLICY_VERSION), state: z.literal('unsupported'),
    degradedReason: z.literal('gl6_storage_pending'), generationId: z.null(), headCommitSha: z.null(),
    indexedAt: z.null(), lagMs: z.null(), dirtyIncluded: z.literal(false), coverage: z.array(z.string()).max(0),
  }),
};
const outputs = {
  declare: z.strictObject({ ...envelope, declaration }),
  revise: z.strictObject({ ...envelope, declaration }),
  list: z.strictObject({ ...envelope,
    items: z.array(declaration.extend({ state: z.enum(['declared', 'withdrawn']) })),
    page: z.strictObject({ limit: z.int().min(1).max(100), cursor: z.string().nullable(),
      nextCursor: z.string().nullable(), hasMore: z.boolean(), pinnedGenerationId: z.null() }),
  }),
  withdraw: z.strictObject({ ...envelope, withdrawal: z.strictObject({
    ...identity, declarationRevision: z.int().positive(), reason: gitInputs.withdraw.shape.reason,
    state: z.literal('withdrawn'), withdrawnAt: z.iso.datetime(), committedHistoryPreserved: z.literal(true),
  }) }),
  status: z.strictObject({
    ...envelope, status: z.literal('unsupported'), workspaceId: z.string(),
    unsupported: z.strictObject({ code: z.literal('UNSUPPORTED_CAPABILITY'), capability: z.string(),
      reason: z.literal('gl6_storage_pending'), detail: z.string(), plannedLot: z.literal('GL6'),
      remediation: z.string() }),
    repository: z.strictObject({
      ...identity, defaultBranch: z.null(), headRef: z.null(), headCommitSha: z.null(),
      indexedCommitCount: z.null(), receipt: z.null(),
      dirtySummary: z.strictObject({ available: z.literal(false), protectionState: z.literal('unavailable'),
        stagedCount: z.null(), unstagedCount: z.null(), conflictCount: z.null(), withheldCount: z.null() }),
    }),
  }),
};

// On MCP the workspace can be supplied outside arguments via params.workspaceRef.
export function gitToolSchemas(operation: GitOperation) {
  const input = operation === 'status' ? gitInputs.status.partial({ workspaceId: true }) : gitInputs[operation];
  return [z.toJSONSchema(input), z.toJSONSchema(outputs[operation])] as const;
}
