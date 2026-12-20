import { bigint, boolean, check, index, integer, jsonb, pgSchema, primaryKey, text, timestamp, unique } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

const controlSchema = pgSchema('control');

export const liveGitSlocCommits = controlSchema.table(
  'live_git_sloc_commits',
  {
    tenantId: text('tenant_id').notNull(),
    cloneId: text('clone_id').notNull(),
    generationId: text('generation_id').notNull(),
    commitOid: text('commit_oid').notNull(),
    rulesVersion: text('rules_version').notNull(),
    committerUtc: timestamp('committer_utc', { withTimezone: true }).notNull(),
    dayKey: text('day_key').notNull(),
    weekKey: text('week_key').notNull(),
    monthKey: text('month_key').notNull(),
    isDefaultFirstParent: boolean('is_default_first_parent').notNull(),
    byClass: jsonb('by_class').notNull(),
    reclassifiedFiles: integer('reclassified_files').notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tenantId, t.cloneId, t.generationId, t.commitOid, t.rulesVersion] }),
  }),
);

export const liveGitSlocBuckets = controlSchema.table(
  'live_git_sloc_buckets',
  {
    tenantId: text('tenant_id').notNull(),
    cloneId: text('clone_id').notNull(),
    generationId: text('generation_id').notNull(),
    basis: text('basis').notNull(),
    granularity: text('granularity').notNull(),
    bucketStart: text('bucket_start').notNull(),
    rulesVersion: text('rules_version').notNull(),
    commitCount: integer('commit_count').notNull().default(0),
    prCount: integer('pr_count').notNull().default(0),
    byClass: jsonb('by_class').notNull(),
    coverageState: text('coverage_state').notNull(),
    coverageReason: text('coverage_reason'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tenantId, t.cloneId, t.generationId, t.basis, t.granularity, t.bucketStart, t.rulesVersion] }),
    basisCheck: check('live_git_sloc_buckets_basis_check', sql`${t.basis} IN ('default_branch', 'merged_prs')`),
    granularityCheck: check('live_git_sloc_buckets_granularity_check', sql`${t.granularity} IN ('day', 'week', 'month')`),
  }),
);

export const liveGitSlocWatermarks = controlSchema.table(
  'live_git_sloc_watermarks',
  {
    tenantId: text('tenant_id').notNull(),
    cloneId: text('clone_id').notNull(),
    rulesVersion: text('rules_version').notNull(),
    activeGenerationId: text('active_generation_id').notNull(),
    floorGenerationId: text('floor_generation_id').notNull(),
    defaultTipOid: text('default_tip_oid'),
    maxCommitterUtc: timestamp('max_committer_utc', { withTimezone: true }),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().default(sql`now()`),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tenantId, t.cloneId, t.rulesVersion] }),
  }),
);

export const liveGitSlocGenerations = controlSchema.table(
  'live_git_sloc_generations',
  {
    tenantId: text('tenant_id').notNull(),
    cloneId: text('clone_id').notNull(),
    rulesVersion: text('rules_version').notNull(),
    generationId: text('generation_id').notNull(),
    seq: bigint('seq', { mode: 'number' }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tenantId, t.cloneId, t.rulesVersion, t.generationId] }),
    seqUnique: unique('live_git_sloc_generations_seq_unique').on(t.tenantId, t.cloneId, t.rulesVersion, t.seq),
  }),
);

export const liveGitSlocPrs = controlSchema.table(
  'live_git_sloc_prs',
  {
    tenantId: text('tenant_id').notNull(),
    cloneId: text('clone_id').notNull(),
    generationId: text('generation_id').notNull(),
    repoOwner: text('repo_owner').notNull(),
    repoName: text('repo_name').notNull(),
    prNumber: integer('pr_number').notNull(),
    headOid: text('head_oid').notNull(),
    rulesVersion: text('rules_version').notNull(),
    baseOid: text('base_oid'),
    mergeOid: text('merge_oid'),
    state: text('state').notNull(),
    isDraft: boolean('is_draft').notNull().default(false),
    mergeStrategy: text('merge_strategy'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
    mergedAt: timestamp('merged_at', { withTimezone: true }),
    attributionStatus: text('attribution_status').notNull(),
    derivation: text('derivation').notNull(),
    byClass: jsonb('by_class'),
    reclassifiedFiles: integer('reclassified_files').notNull().default(0),
    coverageState: text('coverage_state').notNull(),
    coverageReason: text('coverage_reason'),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.tenantId, t.cloneId, t.generationId, t.repoOwner, t.repoName, t.prNumber, t.headOid, t.rulesVersion] }),
    stateIdx: index('live_git_sloc_prs_state_idx').on(t.tenantId, t.cloneId, t.generationId, t.state, t.updatedAt.desc(), t.prNumber.asc()),
    stateCheck: check('live_git_sloc_prs_state_check', sql`${t.state} IN ('open', 'closed', 'merged')`),
  }),
);
