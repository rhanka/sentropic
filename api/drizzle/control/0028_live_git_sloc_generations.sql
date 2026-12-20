CREATE TABLE IF NOT EXISTS "control"."live_git_sloc_generations" (
	"tenant_id" text NOT NULL,
	"clone_id" text NOT NULL,
	"rules_version" text NOT NULL,
	"generation_id" text NOT NULL,
	"seq" bigint NOT NULL,
	CONSTRAINT "live_git_sloc_generations_pk" PRIMARY KEY("tenant_id","clone_id","rules_version","generation_id"),
	CONSTRAINT "live_git_sloc_generations_seq_unique" UNIQUE("tenant_id","clone_id","rules_version","seq")
);
