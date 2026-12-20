CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_commits" (
	"tenant_id" text NOT NULL,
	"clone_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"commit_oid" text NOT NULL,
	"rules_version" text NOT NULL,
	"committer_utc" timestamp with time zone NOT NULL,
	"day_key" text NOT NULL,
	"week_key" text NOT NULL,
	"month_key" text NOT NULL,
	"is_default_first_parent" boolean NOT NULL,
	"by_class" jsonb NOT NULL,
	"reclassified_files" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "live_git_sloc_commits_pk" PRIMARY KEY("tenant_id","clone_id","generation_id","commit_oid","rules_version")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_buckets" (
	"tenant_id" text NOT NULL,
	"clone_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"basis" text NOT NULL,
	"granularity" text NOT NULL,
	"bucket_start" text NOT NULL,
	"rules_version" text NOT NULL,
	"commit_count" integer DEFAULT 0 NOT NULL,
	"pr_count" integer DEFAULT 0 NOT NULL,
	"by_class" jsonb NOT NULL,
	"coverage_state" text NOT NULL,
	"coverage_reason" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_git_sloc_buckets_pk" PRIMARY KEY("tenant_id","clone_id","generation_id","basis","granularity","bucket_start","rules_version"),
	CONSTRAINT "live_git_sloc_buckets_basis_check" CHECK ("control"."live_git_sloc_buckets"."basis" IN ('default_branch', 'merged_prs')),
	CONSTRAINT "live_git_sloc_buckets_granularity_check" CHECK ("control"."live_git_sloc_buckets"."granularity" IN ('day', 'week', 'month'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_watermarks" (
	"tenant_id" text NOT NULL,
	"clone_id" text NOT NULL,
	"rules_version" text NOT NULL,
	"active_generation_id" text NOT NULL,
	"floor_generation_id" text NOT NULL,
	"default_tip_oid" text,
	"max_committer_utc" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "live_git_sloc_watermarks_pk" PRIMARY KEY("tenant_id","clone_id","rules_version")
);
