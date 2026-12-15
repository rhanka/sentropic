ALTER TABLE "control"."cluster_mesh_execution_sessions" ADD COLUMN "transition_revision" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "control"."cluster_mesh_execution_sessions" ADD CONSTRAINT "cluster_mesh_execution_sessions_transition_revision_check" CHECK (transition_revision >= 0);
