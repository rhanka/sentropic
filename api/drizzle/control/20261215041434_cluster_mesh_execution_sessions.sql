CREATE TABLE IF NOT EXISTS "control"."cluster_mesh_execution_sessions" (
	"session_id" text PRIMARY KEY NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"tenant_id" text NOT NULL,
	"repository_id" text NOT NULL,
	"workspace_id" text NOT NULL,
	"lane_id" text NOT NULL,
	"principal_id" text NOT NULL,
	"agent_instance_id" text NOT NULL,
	"generation_id" text NOT NULL,
	"execution_generation" integer NOT NULL,
	"pod_uid" text,
	"registration_id" text,
	"pty_incarnation" text,
	"provider_account_id" text,
	"provider_conversation_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cluster_mesh_execution_sessions_schema_version_check" CHECK (schema_version = 1),
	CONSTRAINT "cluster_mesh_execution_sessions_principal_id_check" CHECK (char_length(btrim(principal_id)) > 0),
	CONSTRAINT "cluster_mesh_execution_sessions_generation_id_check" CHECK (char_length(btrim(generation_id)) > 0),
	CONSTRAINT "cluster_mesh_execution_sessions_execution_generation_check" CHECK (execution_generation >= 1),
	CONSTRAINT "cluster_mesh_execution_sessions_status_check" CHECK (status IN ('pending', 'active', 'quiescing', 'checkpointed', 'transferring', 'suspended', 'closed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cluster_mesh_execution_sessions_scope_idx" ON "control"."cluster_mesh_execution_sessions" USING btree ("tenant_id","workspace_id","lane_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cluster_mesh_execution_sessions_principal_idx" ON "control"."cluster_mesh_execution_sessions" USING btree ("tenant_id","workspace_id","principal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cluster_mesh_execution_sessions_generation_idx" ON "control"."cluster_mesh_execution_sessions" USING btree ("generation_id","execution_generation");
