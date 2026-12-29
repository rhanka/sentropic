-- A page without a row is private.
CREATE TABLE pages_app.public_pages (
  artifact_id uuid PRIMARY KEY REFERENCES artifacts.artifacts (id) ON DELETE CASCADE,
  visibility text NOT NULL CHECK (visibility IN ('public', 'neutral')),
  actor_id text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The rows already there passed the former, shorter list: NOT VALID checks new rows only, and the
-- table is not read while it is locked.
ALTER TABLE pages_app.access_audit DROP CONSTRAINT access_audit_action_check;
ALTER TABLE pages_app.access_audit ADD CONSTRAINT access_audit_action_check CHECK (action IN
  ('invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw', 'public', 'neutral', 'private', 'block', 'unblock')) NOT VALID;
