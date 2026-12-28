-- Cluster Mesh schema v5. The parity test compares this block to the package migrations.
begin;
set local role remote_owner;
set local search_path = remote, pg_catalog;
select pg_advisory_xact_lock(721408);
do $migration$
begin
  if to_regclass('remote.cme_schema_meta') is null then
-- Begin mesh migrations
CREATE TABLE IF NOT EXISTS cme_enrolments ( enrolment_ref TEXT PRIMARY KEY, mesh_id TEXT NOT NULL,
    endpoint TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, node_id TEXT NOT NULL,
    public_key TEXT NOT NULL, fingerprint TEXT NOT NULL, device_name TEXT NOT NULL, usages TEXT NOT NULL,
    workspace_scope TEXT NOT NULL, approval TEXT NOT NULL, approved_at TEXT NOT NULL, hard_expires_at TEXT NOT NULL,
    last_refreshed_at TEXT NOT NULL, refresh_expires_at TEXT NOT NULL, link_auth_expires_at TEXT NOT NULL,
    status TEXT NOT NULL, step_up_required INTEGER NOT NULL DEFAULT 0, step_up_challenge_id TEXT,
    step_up_set_at TEXT, step_up_snapshot TEXT, anomaly_action TEXT, anomaly_signal_codes TEXT,
    anomaly_last_evaluated_at TEXT, previous_enrolment_ref TEXT, revoked_at TEXT,
    revoked_by TEXT );
CREATE UNIQUE INDEX IF NOT EXISTS cme_enrolments_tuple_uidx ON cme_enrolments (mesh_id, tenant_id, user_id,
    node_id);
CREATE TABLE IF NOT EXISTS cme_enrolment_instances ( enrolment_ref TEXT NOT NULL, instance_id TEXT NOT NULL,
    instance_public_key TEXT NOT NULL, instance_fingerprint TEXT NOT NULL, status TEXT NOT NULL,
    bound_at TEXT NOT NULL, revoked_at TEXT, revoked_by TEXT, PRIMARY KEY (enrolment_ref,
    instance_id) );
CREATE INDEX IF NOT EXISTS cme_instances_fingerprint_idx ON cme_enrolment_instances (instance_fingerprint);
CREATE TABLE IF NOT EXISTS cme_consumed_step_up_jtis ( jti TEXT PRIMARY KEY, purpose TEXT NOT NULL,
    target_id TEXT NOT NULL, site_session_id TEXT NOT NULL, user_id TEXT NOT NULL, consumed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS cme_consumed_refresh_nonces ( enrolment_ref TEXT NOT NULL, nonce_id TEXT NOT NULL,
    expires_at TEXT NOT NULL, consumed_at TEXT NOT NULL, PRIMARY KEY (enrolment_ref,
    nonce_id) );
CREATE TABLE IF NOT EXISTS cme_habit_networks ( enrolment_ref TEXT NOT NULL, asn TEXT NOT NULL,
    country TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, PRIMARY KEY (enrolment_ref, asn,
    country) );
CREATE TABLE IF NOT EXISTS cme_habit_fingerprints ( enrolment_ref TEXT NOT NULL, client_family TEXT NOT NULL,
    platform TEXT NOT NULL, arch TEXT NOT NULL, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
    PRIMARY KEY (enrolment_ref, client_family, platform, arch) );
CREATE TABLE IF NOT EXISTS cme_habit_last_observed ( enrolment_ref TEXT PRIMARY KEY, observed_at TEXT NOT NULL,
    asn TEXT, country TEXT, client_meta TEXT );
CREATE TABLE IF NOT EXISTS cme_revoked_public_keys ( public_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
    revoked_at TEXT NOT NULL, reason TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS cme_schema_meta ( key TEXT PRIMARY KEY, value TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS cme_propagation_allow_rules ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    from_mesh_id TEXT NOT NULL, from_tenant_id TEXT NOT NULL, resource_kinds TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY (mesh_id, tenant_id, from_mesh_id, from_tenant_id) );
CREATE TABLE IF NOT EXISTS cme_propagation_user_grants ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL, from_mesh_id TEXT NOT NULL, from_tenant_id TEXT NOT NULL,
    validated INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (mesh_id, tenant_id, user_id,
    from_mesh_id, from_tenant_id) );
CREATE INDEX IF NOT EXISTS cme_user_grants_lookup_idx ON cme_propagation_user_grants (mesh_id, tenant_id,
    user_id);
CREATE TABLE IF NOT EXISTS cme_state_revisions ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    state_revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (mesh_id, tenant_id) );
CREATE TABLE IF NOT EXISTS cme_review_clock ( review_clock_id INTEGER NOT NULL PRIMARY KEY CHECK (review_clock_id = 1),
    first_enrolled_at TEXT NOT NULL, write_review_at TEXT NOT NULL );
DROP INDEX IF EXISTS cme_enrolments_tuple_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS cme_enrolments_tuple_uidx ON cme_enrolments (mesh_id, tenant_id, user_id,
    node_id) WHERE status <> 'revoked';
CREATE TABLE IF NOT EXISTS cme_ceremonies ( ceremony_ref TEXT PRIMARY KEY, mesh_id TEXT NOT NULL,
    endpoint TEXT NOT NULL, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, node_id TEXT NOT NULL,
    public_key TEXT NOT NULL, fingerprint TEXT NOT NULL, device_name TEXT NOT NULL, client_meta TEXT NOT NULL,
    requested_usages TEXT NOT NULL, workspace_scope TEXT NOT NULL, instances TEXT NOT NULL, code_hash TEXT NOT NULL,
    wrong_attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
    poll_nonce TEXT NOT NULL, status TEXT NOT NULL, approved_enrolment_ref TEXT, asn TEXT,
    country TEXT );
CREATE INDEX IF NOT EXISTS cme_ceremonies_pending_idx ON cme_ceremonies (mesh_id, public_key, user_id, status,
    expires_at);
CREATE TABLE IF NOT EXISTS cme_expiry_warnings ( enrolment_ref TEXT NOT NULL, threshold_days INTEGER NOT NULL,
    fired_at TEXT NOT NULL, PRIMARY KEY (enrolment_ref, threshold_days) );
CREATE TABLE IF NOT EXISTS cme_tenants ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    created_at TEXT NOT NULL, created_by_subject TEXT NOT NULL, PRIMARY KEY (mesh_id,
    tenant_id) );
CREATE TABLE IF NOT EXISTS cme_tenant_members ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL, role TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (mesh_id, tenant_id,
    user_id) );
CREATE TABLE IF NOT EXISTS cme_workspaces ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL,
    PRIMARY KEY (mesh_id, tenant_id, workspace_id) );
CREATE TABLE IF NOT EXISTS cme_tenant_policies ( mesh_id TEXT NOT NULL, tenant_id TEXT NOT NULL,
    usages_enabled TEXT NOT NULL, max_nodes_per_user INTEGER NOT NULL DEFAULT 10, created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY (mesh_id, tenant_id) );
CREATE TABLE IF NOT EXISTS cme_minted_step_up_proofs ( jti TEXT PRIMARY KEY, purpose TEXT NOT NULL,
    target_id TEXT NOT NULL, site_session_id TEXT NOT NULL, user_id TEXT NOT NULL, acr TEXT NOT NULL,
    amr TEXT NOT NULL, auth_time TEXT NOT NULL, step_up_issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL );
CREATE TABLE IF NOT EXISTS cme_ceremony_wrong_attempts ( user_id TEXT NOT NULL, ceremony_ref TEXT NOT NULL,
    attempted_at TEXT NOT NULL );
CREATE INDEX IF NOT EXISTS cme_wrong_attempts_idx ON cme_ceremony_wrong_attempts (user_id,
    attempted_at);
ALTER TABLE cme_minted_step_up_proofs ADD COLUMN client TEXT NOT NULL DEFAULT '';
ALTER TABLE cme_minted_step_up_proofs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
-- End mesh migrations
    insert into cme_schema_meta (key, value) values ('version', '5');
  elsif (select value from cme_schema_meta where key = 'version') is distinct from '5' then
    raise exception 'Unexpected enrollment schema version';
  end if;
end
$migration$;

alter table cme_enrolments add column if not exists accepted_services text[] not null default '{}';
alter table cme_enrolments alter column accepted_services set default '{}';
grant select on cme_schema_meta to remote_app;
grant select, insert, update, delete on
  cme_enrolments,
  cme_enrolment_instances,
  cme_consumed_step_up_jtis,
  cme_consumed_refresh_nonces,
  cme_habit_networks,
  cme_habit_fingerprints,
  cme_habit_last_observed,
  cme_revoked_public_keys,
  cme_state_revisions,
  cme_review_clock,
  cme_ceremonies,
  cme_expiry_warnings,
  cme_tenants,
  cme_tenant_members,
  cme_workspaces,
  cme_tenant_policies,
  cme_minted_step_up_proofs,
  cme_ceremony_wrong_attempts
to remote_app;
CREATE TABLE IF NOT EXISTS status_replays (
    digest bytea PRIMARY KEY,
    expires_at timestamptz NOT NULL
);
grant select, insert, delete on status_replays to remote_app;

-- Site-owned records stay separate from the shared mesh migration chain.
CREATE TABLE IF NOT EXISTS workspace_decisions (
    enrolment_ref text NOT NULL REFERENCES cme_enrolments,
    request_id text NOT NULL,
    local_workspace_id text NOT NULL,
    requested_at timestamptz NOT NULL,
    decision text CHECK (decision IN ('create','link','cancel')),
    decided_by text,
    decided_at timestamptz,
    workspace_id text,
    binding_id uuid UNIQUE,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    PRIMARY KEY (enrolment_ref, request_id),
    CHECK ((decision IS NULL) = (decided_by IS NULL)),
    CHECK ((decision IS NULL) = (decided_at IS NULL)),
    CHECK ((binding_id IS NULL) = (workspace_id IS NULL)),
    CHECK ((binding_id IS NULL) = (decision IS NULL OR decision='cancel'))
);
CREATE UNIQUE INDEX IF NOT EXISTS one_workspace_binding
    ON workspace_decisions (enrolment_ref, local_workspace_id) WHERE binding_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS private_run_pairs (
    pair_id uuid PRIMARY KEY,
    binding_id uuid NOT NULL REFERENCES workspace_decisions(binding_id),
    binding_version integer NOT NULL,
    run_id text NOT NULL CHECK (run_id ~ '^run_[A-Za-z0-9_-]{43}$'),
    site_thread_id uuid NOT NULL UNIQUE,
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    reserved_at timestamptz NOT NULL,
    UNIQUE (binding_id, run_id)
);
CREATE TABLE IF NOT EXISTS pair_requests (
    enrolment_ref text NOT NULL REFERENCES cme_enrolments,
    request_id text NOT NULL,
    pair_id uuid NOT NULL REFERENCES private_run_pairs,
    requested_at timestamptz NOT NULL,
    PRIMARY KEY (enrolment_ref, request_id)
);
-- A reservation is pending until both ends confirm its exact scope.
CREATE TABLE IF NOT EXISTS pair_decisions (
    ordinal bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    enrolment_ref text NOT NULL,
    request_id text NOT NULL,
    pair_id uuid NOT NULL REFERENCES private_run_pairs,
    decided_by text NOT NULL,
    policy_revision text NOT NULL,
    share_revision text NOT NULL,
    confirmation_digest text NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('denied','sessions.observe','sessions.operate')),
    decided_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    UNIQUE (enrolment_ref, request_id),
    FOREIGN KEY (enrolment_ref,request_id) REFERENCES pair_requests
);
CREATE UNIQUE INDEX IF NOT EXISTS one_confirmed_revision
    ON pair_decisions (enrolment_ref,share_revision) WHERE outcome <> 'denied';
CREATE INDEX IF NOT EXISTS current_pair_decision ON pair_decisions (pair_id,ordinal DESC);
grant select, insert on pair_decisions to remote_app;
grant select, insert on workspace_decisions, private_run_pairs, pair_requests to remote_app;
grant update (decision, decided_by, decided_at, workspace_id, binding_id) on workspace_decisions to remote_app;
commit;
