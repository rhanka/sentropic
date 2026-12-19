CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_prs" (
	"tenant_id" text NOT NULL,
	"clone_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"repo_owner" text NOT NULL,
	"repo_name" text NOT NULL,
	"pr_number" integer NOT NULL,
	"head_oid" text NOT NULL,
	"rules_version" text NOT NULL,
	"base_oid" text,
	"merge_oid" text,
	"state" text NOT NULL,
	"is_draft" boolean DEFAULT false NOT NULL,
	"merge_strategy" text,
	"updated_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone,
	"attribution_status" text NOT NULL,
	"derivation" text NOT NULL,
	"by_class" jsonb,
	"reclassified_files" integer DEFAULT 0 NOT NULL,
	"coverage_state" text NOT NULL,
	"coverage_reason" text,
	CONSTRAINT "live_git_sloc_prs_pk" PRIMARY KEY("tenant_id","clone_id","generation_id","repo_owner","repo_name","pr_number","head_oid","rules_version"),
	CONSTRAINT "live_git_sloc_prs_state_check" CHECK ("control"."live_git_sloc_prs"."state" IN ('open', 'closed', 'merged'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "live_git_sloc_prs_state_idx" ON "control"."live_git_sloc_prs" USING btree ("tenant_id","clone_id","generation_id","state","updated_at" DESC,"pr_number" ASC);
