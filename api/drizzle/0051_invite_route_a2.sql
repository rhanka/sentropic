-- Release A lots A2-A4 (BR01-EX2): claim, browser-tx, receipt, limit and
-- outbox custody. Additive: existing tables are untouched.
CREATE TABLE IF NOT EXISTS "invite_claims" (
  "offer_id" text PRIMARY KEY NOT NULL REFERENCES "invite_offers"("id") ON DELETE cascade,
  "email" text NOT NULL,
  "subject_iss" text,
  "subject_sub" text,
  "claimed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "held_until" timestamp with time zone NOT NULL,
  "stage" text NOT NULL DEFAULT 'held'
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_browser_tx" (
  "pre_cookie_hash" text PRIMARY KEY NOT NULL,
  "offer_id" text NOT NULL REFERENCES "invite_offers"("id") ON DELETE cascade,
  "generation" integer NOT NULL DEFAULT 1,
  "oauth_state" text,
  "oauth_nonce" text,
  "code_verifier" text,
  "expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_receipts" (
  "id" text PRIMARY KEY NOT NULL,
  "tier" text NOT NULL,
  "registry" text NOT NULL,
  "issuer_iss" text NOT NULL,
  "issuer_sub" text NOT NULL,
  "idem_key" text NOT NULL,
  "body_hash" text NOT NULL,
  "status" text NOT NULL,
  "decided_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invite_receipts_key_idx" ON "invite_receipts" USING btree ("tier","registry","issuer_iss","issuer_sub","idem_key");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_limits" (
  "scope_key" text PRIMARY KEY NOT NULL,
  "window_start" timestamp with time zone NOT NULL,
  "count" integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "kind" text NOT NULL,
  "offer_id" text REFERENCES "invite_offers"("id") ON DELETE cascade,
  "stage" text,
  "addressee" text,
  "state" text NOT NULL DEFAULT 'pending',
  "lease_expires_at" timestamp with time zone,
  "attempts" integer NOT NULL DEFAULT 0,
  "next_attempt_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invite_outbox_offer_stage_idx" ON "invite_outbox" USING btree ("offer_id","stage","addressee") WHERE "offer_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invite_browser_tx_expires_at_idx" ON "invite_browser_tx" USING btree ("expires_at");
