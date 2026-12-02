-- Release A re-cut N1-N2 (BR02-EX1): invite offers without proofs, generations,
-- claims or browser transactions.
-- Release A re-cut N7 (BR02-EX1): r5 platform custody with database vocabularies,
-- mailbox rule, nullability, grant and 72h expiry checks.
-- Single migration so the drizzle journal entry count never collides with an
-- existing numeric prefix (CI journal gate). Additive: no existing table is altered.
CREATE TABLE IF NOT EXISTS "invite_offers" (
  "id" text PRIMARY KEY NOT NULL,
  "registry" text NOT NULL,
  "email" text NOT NULL,
  "issuer_iss" text NOT NULL,
  "issuer_sub" text NOT NULL,
  "client" text NOT NULL,
  "locale" text NOT NULL DEFAULT 'fr',
  "tenant_id" text,
  "workspace_id" text,
  "role" text,
  "state" text NOT NULL DEFAULT 'queued',
  "consumed_by" text,
  "enqueued_at" timestamp with time zone NOT NULL DEFAULT now(),
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "invite_offers_registry_check" CHECK ("registry" IN ('platform', 'cm')),
  CONSTRAINT "invite_offers_state_check" CHECK ("state" IN ('queued', 'granted', 'revoked', 'declined')),
  CONSTRAINT "invite_offers_locale_check" CHECK ("locale" IN ('fr', 'en')),
  CONSTRAINT "invite_offers_email_lower_check" CHECK ("email" = lower("email")),
  CONSTRAINT "invite_offers_email_form_check" CHECK ("email" ~ '^[!-?A-~]+@[!-?A-~]+$' AND char_length("email") BETWEEN 3 AND 254),
  CONSTRAINT "invite_offers_issuer_check" CHECK (("issuer_iss" LIKE 'http://%' OR "issuer_iss" LIKE 'https://%') AND right("issuer_iss", 1) <> '/'),
  CONSTRAINT "invite_offers_target_check" CHECK ((("registry" = 'platform' AND "tenant_id" IS NULL AND "workspace_id" IS NULL AND "role" IS NULL) OR ("registry" = 'cm' AND "tenant_id" IS NOT NULL AND "workspace_id" IS NOT NULL AND "role" IS NOT NULL))),
  CONSTRAINT "invite_offers_role_check" CHECK ("registry" = 'platform' OR "role" IN ('viewer', 'commenter', 'editor')),
  CONSTRAINT "invite_offers_granted_check" CHECK ("state" <> 'granted' OR "consumed_by" IS NOT NULL),
  CONSTRAINT "invite_offers_expiry_check" CHECK ("expires_at" = "enqueued_at" + INTERVAL '72 hours')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invite_offers_open_offer_idx" ON "invite_offers" USING btree ("registry", "issuer_sub", (COALESCE("workspace_id", '')), "email") WHERE "state" = 'queued';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invite_offers_email_idx" ON "invite_offers" USING btree ("email") WHERE "state" = 'queued';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invite_offers_expires_at_idx" ON "invite_offers" USING btree ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_receipts" (
  "offer_id" text PRIMARY KEY NOT NULL REFERENCES "invite_offers"("id") ON DELETE cascade,
  "issuer_iss" text NOT NULL,
  "issuer_sub" text NOT NULL,
  "idem_key" text NOT NULL,
  "body_hash" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "invite_receipts_body_hash_check" CHECK ("body_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invite_receipts_inviter_key_idx" ON "invite_receipts" USING btree ("issuer_iss","issuer_sub","idem_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_limits" (
  "scope_key" text PRIMARY KEY NOT NULL,
  "window_start" timestamp with time zone NOT NULL,
  "count" integer NOT NULL,
  CONSTRAINT "invite_limits_count_check" CHECK ("count" >= 1)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_outbox" (
  "offer_id" text PRIMARY KEY NOT NULL REFERENCES "invite_offers"("id") ON DELETE cascade,
  "state" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamp with time zone NOT NULL DEFAULT now(),
  "claim_owner" text,
  "claim_version" integer NOT NULL DEFAULT 0,
  "lease_until" timestamp with time zone,
  CONSTRAINT "invite_outbox_state_check" CHECK ("state" IN ('pending', 'sent', 'failed', 'cancelled')),
  CONSTRAINT "invite_outbox_attempts_check" CHECK ("attempts" >= 0 AND "attempts" <= 5),
  CONSTRAINT "invite_outbox_claim_check" CHECK (("claim_owner" IS NULL AND "lease_until" IS NULL) OR ("claim_owner" IS NOT NULL AND "lease_until" IS NOT NULL))
);
