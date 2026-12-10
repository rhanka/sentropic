CREATE TABLE pages_app.v0_imports (
  artifact_id uuid PRIMARY KEY,
  storage_scope_id text NOT NULL REFERENCES artifacts.storage_scopes (id),
  source_digest text NOT NULL,
  target_digest text NOT NULL,
  display_title text NOT NULL,
  releases jsonb NOT NULL,
  grant_audit jsonb NOT NULL,
  imported_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
