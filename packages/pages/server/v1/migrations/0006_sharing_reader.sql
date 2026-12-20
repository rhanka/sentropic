-- Pages varies the role attached to a nominative package grant. Deleting the
-- package grant (including from MCP) ends that role in the same transaction.
ALTER TABLE artifacts.artifacts ADD CONSTRAINT pages_named_access_only
  CHECK (storage_scope_id NOT IN ('pages-preprod', 'pages-prod') OR
         (access_mode = 'restricted' AND NOT is_public));

CREATE TABLE pages_app.access_roles (
  artifact_id uuid NOT NULL,
  principal_id text NOT NULL,
  grant_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  role text NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer', 'commenter')),
  PRIMARY KEY (artifact_id, principal_id),
  FOREIGN KEY (artifact_id, principal_id)
    REFERENCES artifacts.artifact_access (artifact_id, principal_id) ON DELETE CASCADE
);

CREATE FUNCTION pages_app.new_access_role() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO pages_app.access_roles (artifact_id, principal_id)
  SELECT NEW.artifact_id, NEW.principal_id FROM artifacts.artifacts
    WHERE id = NEW.artifact_id AND storage_scope_id IN ('pages-preprod', 'pages-prod');
  RETURN NEW;
END;
$$;

CREATE TRIGGER pages_access_role AFTER INSERT ON artifacts.artifact_access
  FOR EACH ROW EXECUTE FUNCTION pages_app.new_access_role();

INSERT INTO pages_app.access_roles (artifact_id, principal_id)
SELECT g.artifact_id, g.principal_id FROM artifacts.artifact_access g
JOIN artifacts.artifacts a ON a.id = g.artifact_id
WHERE a.storage_scope_id IN ('pages-preprod', 'pages-prod');

CREATE TABLE pages_app.invitations (
  grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  artifact_id uuid NOT NULL REFERENCES artifacts.artifacts (id) ON DELETE CASCADE,
  email text NOT NULL,
  grantor_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('viewer', 'commenter')),
  expires_at timestamptz NOT NULL,
  UNIQUE (artifact_id, email)
);
CREATE INDEX pages_invitations_by_email ON pages_app.invitations (email, artifact_id);

CREATE TABLE pages_app.access_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  artifact_id uuid NOT NULL,
  actor_id text NOT NULL,
  grant_id uuid,
  action text NOT NULL CHECK (action IN ('invite', 'redeem', 'revoke', 'viewer', 'commenter', 'withdraw')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- The raw origin cannot receive the site's host-only OIDC cookie.
-- The verified session remains independently revocable during ticket exchange.
CREATE TABLE pages_app.reader_sessions (
  storage_scope_id text NOT NULL,
  session_id text NOT NULL,
  principal_id text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (storage_scope_id, session_id)
);
CREATE INDEX pages_reader_sessions_by_expiry ON pages_app.reader_sessions (expires_at);
