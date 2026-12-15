-- Session-turn adoption recovery markers (review fix6 N9-N12).
--
-- One row per attachment that a live request has not settled yet. While the row exists, the
-- binding it names is NOT authority: the lease issuance path, the authorizer binding lookup and
-- the claim surface all decide from a snapshot that includes this table, so a marker is never
-- absence-of-evidence but the record of an outstanding adoption.
--
-- Why a dedicated control table and not public.job_queue: the workspace and queue maintenance
-- sweeps delete public rows by workspace_id (`deleteCmBusinessWorkspaces` walks every public
-- table with a workspace_id column), while the binding a marker protects lives in
-- control.session_workspace_bindings, outside that sweep. A queue-stored marker could therefore
-- disappear while its attachment survived. control rows are only removed by this module.
--
-- Nothing is copied from public.job_queue because no queue-backed marker was ever deployed: that
-- variant exists only in commits of the unmerged feat/stp-session-turn-auth branch (no remote
-- branch and no tag contains them), so there is no stored marker this migration could miss and a
-- later reader could mistake for a settled adoption.
--
-- Drift policy: plain CREATE TABLE / CREATE INDEX (no IF NOT EXISTS) so a pre-existing
-- incompatible schema fails loudly instead of being validated silently. Soft references only
-- (control-namespace rule: no FK).
--
-- Retention: rows are deleted when the adoption settles, when the exact binding is released, or
-- when the scheduler finds the adoption superseded. Nothing else deletes them.
--
-- Reversible: DROP TABLE control.session_turn_adoptions.
CREATE TABLE control.session_turn_adoptions (
  marker_id text PRIMARY KEY,
  session_id text NOT NULL,
  workspace_id text NOT NULL,
  tenant_id text NOT NULL,
  principal_id text NOT NULL,
  binding_id text NOT NULL,
  binding_version integer NOT NULL CHECK (binding_version >= 1),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamp with time zone NOT NULL DEFAULT now(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX session_turn_adoptions_binding_unique
  ON control.session_turn_adoptions (binding_id, binding_version);
--> statement-breakpoint
CREATE INDEX session_turn_adoptions_due_idx
  ON control.session_turn_adoptions (next_attempt_at, attempts);
