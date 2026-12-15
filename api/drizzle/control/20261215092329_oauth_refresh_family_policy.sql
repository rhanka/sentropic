ALTER TABLE "oauth_refresh_tokens"
  ADD COLUMN "policy_class" text NOT NULL DEFAULT 'ordinary',
  ADD COLUMN "policy_revision_at_issue" integer,
  ADD COLUMN "policy_revision_applied" integer,
  ADD CONSTRAINT "oauth_refresh_tokens_policy_class_check" CHECK ("policy_class" IN ('ordinary', 'bounded'));
