-- The version that visitors see. NULL: none yet.
ALTER TABLE pages_app.public_pages ADD COLUMN release_id uuid;

-- One line for each version of a page opened to everyone. `verdict` NULL: not checked yet.
CREATE TABLE pages_app.public_checks (
  release_id uuid PRIMARY KEY,
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts (id) ON DELETE CASCADE,
  verdict text CHECK (verdict IN ('ok', 'refused', 'bad')),
  reasons jsonb NOT NULL DEFAULT '[]',
  -- The revision of the rules that gave the verdict.
  rules integer NOT NULL DEFAULT 0,
  -- Written before the reading: a version that stops the process is not read for ever.
  tries integer NOT NULL DEFAULT 0,
  -- The administrator who decided. NULL: the rules.
  decided_by text,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX public_checks_artifact_id_idx ON pages_app.public_checks (artifact_id);

-- NOT VALID, for the reason given in 0010.
ALTER TABLE pages_app.access_audit DROP CONSTRAINT access_audit_action_check;
ALTER TABLE pages_app.access_audit ADD CONSTRAINT access_audit_action_check CHECK (action IN
  ('invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw', 'public', 'neutral', 'private', 'block', 'unblock',
   'accept', 'refuse', 'suspend', 'lift')) NOT VALID;
