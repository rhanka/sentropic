CREATE TABLE pages_app.artifact_policy (
  storage_scope_id TEXT PRIMARY KEY,
  revision TEXT NOT NULL
);

CREATE TABLE pages_app.artifact_principals (
  storage_scope_id TEXT NOT NULL REFERENCES pages_app.artifact_policy (storage_scope_id),
  actor_id TEXT NOT NULL CHECK (actor_id ~ '^[0-9a-f]{64}$'),
  user_ref UUID NOT NULL DEFAULT gen_random_uuid(),
  display_name TEXT NOT NULL,
  email TEXT NOT NULL,
  approved BOOLEAN NOT NULL DEFAULT true,
  PRIMARY KEY (storage_scope_id, actor_id),
  UNIQUE (storage_scope_id, user_ref)
);

CREATE TABLE pages_app.artifact_attempts (
  storage_scope_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upload', 'lookup')),
  window_start TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts > 0),
  PRIMARY KEY (storage_scope_id, actor_id, operation),
  FOREIGN KEY (storage_scope_id, actor_id) REFERENCES pages_app.artifact_principals (storage_scope_id, actor_id)
);
