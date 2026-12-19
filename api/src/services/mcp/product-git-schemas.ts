import { z } from 'zod';
import { PRODUCT_API_VERSION, PRODUCT_SCHEMA_VERSION } from '../product/envelope';
import { LIVE_FRESHNESS_DEGRADED_REASONS, LIVE_FRESHNESS_POLICY_VERSION } from '../product/freshness';
import { gitInputs } from '../product/git-input';
import { gitSlocInputs, SLOC_BASIS, SLOC_GRANULARITY, SLOC_GROUP_BY, SLOC_PR_STATE_FILTER, SLOC_RULES_VERSION_LABEL, SLOC_WINDOW } from '../product/git-sloc-input';
import type { ProductGitOperation } from '../../routes/namespaces/product-git';

export const gitTools = [
  ['git_live_declare', 'declare', 'Declare a Git Live worktree for the current principal.'],
  ['git_live_revise', 'revise', 'Revise authorized roots or a code workspace binding.'],
  ['git_live_declarations_list', 'list', 'List visible Git Live declarations in update order.'],
  ['git_live_withdraw', 'withdraw', 'Withdraw a declaration and request private data purge.'],
  ['git_live_status', 'status', 'Read hosted Git Live availability and freshness for a code workspace.'],
  ['git_live_sloc_summary', 'slocSummary', 'Read permanent Git Live SLOC summary totals and freshness.'],
  ['git_live_sloc_series', 'slocSeries', 'Read permanent Git Live SLOC time series by UTC day, week or month.'],
  ['git_live_sloc_prs', 'slocPrs', 'List permanent Git Live SLOC metrics per pull request.'],
  ['git_live_sloc_pr_detail', 'slocPrDetail', 'Read permanent Git Live SLOC breakdown for a single pull request.'],
] as const;

const identity = { declarationId: z.string(), cloneId: z.string(), worktreeId: z.string() };
const declaration = z.strictObject({
  ...identity, declarationRevision: z.int().positive(), authorizedRoots: z.array(z.string()),
  bindingRevision: z.int().positive().nullable(), serverIssuer: z.string().nullable(),
  serverWorkspaceId: z.string().nullable(), state: z.literal('declared'), updatedAt: z.iso.datetime(),
});
const coverageItem = z.strictObject({
  axis: z.string(), state: z.enum(['current', 'pending', 'partial', 'stale', 'unavailable']),
  language: z.string().optional(), reason: z.string().optional(), checkedAt: z.iso.datetime(),
});
const pendingFreshness = z.strictObject({
  policyVersion: z.literal(LIVE_FRESHNESS_POLICY_VERSION), state: z.literal('unsupported'),
  degradedReason: z.literal('gl6_storage_pending'), generationId: z.null(), headCommitSha: z.null(),
  indexedAt: z.null(), lagMs: z.null(), dirtyIncluded: z.literal(false), coverage: z.array(z.string()).max(0),
});
const slocFreshness = z.strictObject({
  policyVersion: z.literal(LIVE_FRESHNESS_POLICY_VERSION).nullable(),
  state: z.enum(['current', 'pending', 'partial', 'stale', 'unavailable', 'unsupported']),
  degradedReason: z.enum(LIVE_FRESHNESS_DEGRADED_REASONS).nullable(),
  generationId: z.string().nullable(), headCommitSha: z.string().nullable(),
  indexedAt: z.iso.datetime().nullable(), lagMs: z.number().nullable(),
  dirtyIncluded: z.literal(false), coverage: z.array(coverageItem),
});
const envelope = {
  apiVersion: z.literal(PRODUCT_API_VERSION), schemaVersion: z.literal(PRODUCT_SCHEMA_VERSION),
  generatedAt: z.iso.datetime(), requestId: z.string(), status: z.literal('ok'), freshness: pendingFreshness,
};
const page = z.strictObject({
  limit: z.int().min(1).max(100), cursor: z.string().nullable(), nextCursor: z.string().nullable(),
  hasMore: z.boolean(), pinnedGenerationId: z.string().nullable(),
});
const unsupported = z.strictObject({
  code: z.literal('UNSUPPORTED_CAPABILITY'), capability: z.string(),
  reason: z.literal('gl6_storage_pending'), detail: z.string(),
  plannedLot: z.literal('GL6'), remediation: z.string(),
});
const slocTotals = z.strictObject({
  added: z.int(), deleted: z.int(), net: z.int(), churn: z.int(), files: z.int(), binary: z.int(),
});
const slocByClass = z.strictObject({ prod: slocTotals, test: slocTotals, docs: slocTotals, generated: slocTotals });
const slocPrItem = z.strictObject({
  workspaceId: z.string().optional(), cloneId: z.string(),
  repository: z.strictObject({ owner: z.string(), repo: z.string() }),
  prNumber: z.int().positive(), headOid: z.string(), baseOid: z.string().nullable(), mergeOid: z.string().nullable(),
  state: z.enum(['open', 'closed', 'merged']), isDraft: z.boolean(), mergeStrategy: z.string().nullable(),
  updatedAt: z.iso.datetime(), mergedAt: z.iso.datetime().nullable(),
  attributionStatus: z.enum(['complete', 'partial']),
  derivation: z.enum(['branch_comparison', 'merge_commit_first_parent', 'commit_range_single', 'commit_range_linear_sum', 'unavailable']),
  byClass: slocByClass.nullable(), reclassifiedFiles: z.int(),
  coverage: z.strictObject({ state: z.enum(['current', 'pending', 'partial', 'stale', 'unavailable']), reason: z.string().nullable() }),
});
const slocEnv = { ...envelope, status: z.enum(['ok', 'unsupported']), freshness: slocFreshness, rulesVersion: z.literal(SLOC_RULES_VERSION_LABEL) };

const outputs = {
  declare: z.strictObject({ ...envelope, declaration }),
  revise: z.strictObject({ ...envelope, declaration }),
  list: z.strictObject({ ...envelope, items: z.array(declaration.extend({ state: z.enum(['declared', 'withdrawn']) })), page }),
  withdraw: z.strictObject({ ...envelope, withdrawal: z.strictObject({
    ...identity, declarationRevision: z.int().positive(), reason: gitInputs.withdraw.shape.reason,
    state: z.literal('withdrawn'), withdrawnAt: z.iso.datetime(), committedHistoryPreserved: z.literal(true),
  }) }),
  status: z.strictObject({
    ...envelope, status: z.literal('unsupported'), workspaceId: z.string(), unsupported,
    repository: z.strictObject({
      ...identity, defaultBranch: z.null(), headRef: z.null(), headCommitSha: z.null(), indexedCommitCount: z.null(), receipt: z.null(),
      dirtySummary: z.strictObject({ available: z.literal(false), protectionState: z.literal('unavailable'),
        stagedCount: z.null(), unstagedCount: z.null(), conflictCount: z.null(), withheldCount: z.null() }),
    }),
  }),
  slocSummary: z.strictObject({
    ...slocEnv, window: SLOC_WINDOW, basis: SLOC_BASIS, basisNote: z.string(),
    totals: z.strictObject({ prod: slocTotals, test: slocTotals, docs: slocTotals, generated: slocTotals, total: slocTotals, prodShare: z.number() }).nullable(),
    commitCount: z.int().nullable(),
    prCounts: z.strictObject({ open: z.int().nullable(), merged: z.int().nullable(), closed: z.int().nullable() }),
    repositories: z.array(z.strictObject({ workspaceId: z.string(), cloneId: z.string(), coverageState: z.string() })),
    hasDeclaredWorkspaces: z.boolean().optional(), unsupported: unsupported.optional(),
  }),
  slocSeries: z.strictObject({
    ...slocEnv, granularity: SLOC_GRANULARITY, basis: SLOC_BASIS, groupBy: SLOC_GROUP_BY, basisNote: z.string(),
    items: z.array(z.strictObject({
      bucketStart: z.string(), workspaceId: z.string().optional(), cloneId: z.string().optional(),
      commitCount: z.int(), prCount: z.int(), byClass: slocByClass,
      coverage: z.strictObject({ state: z.string(), reason: z.string().nullable() }),
    })),
    page, hasDeclaredWorkspaces: z.boolean().optional(), unsupported: unsupported.optional(),
  }),
  slocPrs: z.strictObject({
    ...slocEnv, state: SLOC_PR_STATE_FILTER, items: z.array(slocPrItem),
    page, hasDeclaredWorkspaces: z.boolean().optional(), unsupported: unsupported.optional(),
  }),
  slocPrDetail: z.strictObject({
    ...slocEnv, workspaceId: z.string(), prNumber: z.int().positive(),
    pr: slocPrItem.nullable(), unsupported: unsupported.optional(),
  }),
};

const allInputs = { ...gitInputs, ...gitSlocInputs };

// On MCP the workspace can be supplied outside arguments via params.workspaceRef.
export function gitToolSchemas(operation: ProductGitOperation) {
  const input = operation === 'status'
    ? gitInputs.status.partial({ workspaceId: true })
    : operation === 'slocPrDetail'
      ? gitSlocInputs.slocPrDetail.partial({ workspaceId: true })
      : allInputs[operation];
  return [z.toJSONSchema(input), z.toJSONSchema(outputs[operation])] as const;
}
