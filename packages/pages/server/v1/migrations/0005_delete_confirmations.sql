CREATE TABLE pages_app.artifact_delete_confirmations (
  ref uuid PRIMARY KEY,
  storage_scope_id text NOT NULL,
  actor_id text NOT NULL,
  artifact_id uuid NOT NULL,
  expected_release_id uuid,
  command_hash text NOT NULL,
  internal_key text NOT NULL,
  expires_at timestamptz NOT NULL,
  approved_at timestamptz,
  consumed_at timestamptz,
  UNIQUE (storage_scope_id, internal_key, command_hash)
);
