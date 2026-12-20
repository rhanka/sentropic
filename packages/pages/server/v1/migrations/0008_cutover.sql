ALTER TABLE pages_app.artifact_principals ADD COLUMN verified_email_at timestamptz;

CREATE TABLE pages_app.v0_import_completions (
  storage_scope_id text PRIMARY KEY REFERENCES artifacts.storage_scopes (id),
  manifest_digest text NOT NULL CHECK (manifest_digest ~ '^[0-9a-f]{64}$'),
  page_count integer NOT NULL CHECK (page_count >= 0),
  completed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
