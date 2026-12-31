-- Allowlisted client metadata documents: provenance of a provisioned client row.
-- Additive, backward-compatible: all three columns stay NULL on every existing
-- hand-registered client, which keeps its ordinary semantics unchanged. The
-- provisioning entry stamps the approved document URL and the digest of its
-- security-relevant fields at each check; handlers never read these columns.
ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "client_metadata_document_url" text;
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "client_metadata_document_digest" text;
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD COLUMN IF NOT EXISTS "client_metadata_checked_at" timestamp;
--> statement-breakpoint
ALTER TABLE "oauth_clients" ADD CONSTRAINT "oauth_clients_client_metadata_provenance_check"
  CHECK (("client_metadata_document_url" IS NULL) = ("client_metadata_checked_at" IS NULL));
