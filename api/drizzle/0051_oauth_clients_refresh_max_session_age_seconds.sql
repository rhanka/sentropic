-- L1a: per-client bounded refresh session-age window (8h-12h).
-- Additive, backward-compatible: `NULL` = no bounded-session policy, so every
-- existing client keeps ordinary refresh semantics and refresh eligibility is
-- unchanged by this migration alone. The record adapter maps SQL NULL to null
-- and any malformed or out-of-range stored value to -1 (ineligible).
ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "refresh_max_session_age_seconds" integer;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_refresh_max_session_age_seconds_check" CHECK ("refresh_max_session_age_seconds" IS NULL OR "refresh_max_session_age_seconds" BETWEEN 28800 AND 43200);
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
