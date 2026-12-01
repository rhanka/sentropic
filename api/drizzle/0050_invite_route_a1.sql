-- Release A lot A1 (BR01-EX1): invite offer and proof custody linked to the
-- existing digest invitations. Additive: no existing table is altered and
-- unlinked digests keep their registration path.
CREATE TABLE IF NOT EXISTS "invite_offers" (
  "id" text PRIMARY KEY NOT NULL,
  "tier" text NOT NULL,
  "registry" text NOT NULL,
  "email" text NOT NULL,
  "issuer_iss" text NOT NULL,
  "issuer_sub" text NOT NULL,
  "tenant_id" text,
  "workspace_id" text,
  "page_id" text,
  "role" text NOT NULL,
  "client" text NOT NULL,
  "proof_generation" integer NOT NULL DEFAULT 1,
  "state" text NOT NULL DEFAULT 'queued',
  "enqueued_at" timestamp with time zone NOT NULL DEFAULT now(),
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "invite_proofs" (
  "digest_id" text PRIMARY KEY NOT NULL,
  "offer_id" text NOT NULL REFERENCES "invite_offers"("id") ON DELETE cascade,
  "token_hash" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "invite_offers_open_target_idx" ON "invite_offers" USING btree ("tier","registry","workspace_id","email") WHERE "state" IN ('queued','held','committing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invite_offers_expires_at_idx" ON "invite_offers" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "invite_proofs_offer_id_idx" ON "invite_proofs" USING btree ("offer_id");
