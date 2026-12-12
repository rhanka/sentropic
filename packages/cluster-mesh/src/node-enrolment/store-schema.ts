// WET-2.2 clause 8 persistence schema. Dialect-neutral DDL: TEXT ISO-8601
// UTC timestamps (compared lexicographically), INTEGER 0/1 booleans, JSON
// serialized in TEXT columns. All DDL is idempotent (IF NOT EXISTS) so an
// interrupted apply can be re-run and converge.

export interface EnrolmentMigration {
  readonly version: number;
  readonly sql: string;
}

export const ENROLMENT_SCHEMA_VERSION = 5;

export const ENROLMENT_TABLE_PREFIX = 'cme_';

const V1_SQL = `
CREATE TABLE IF NOT EXISTS cme_enrolments (
  enrolment_ref TEXT PRIMARY KEY,
  mesh_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  device_name TEXT NOT NULL,
  usages TEXT NOT NULL,
  workspace_scope TEXT NOT NULL,
  approval TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  hard_expires_at TEXT NOT NULL,
  last_refreshed_at TEXT NOT NULL,
  refresh_expires_at TEXT NOT NULL,
  link_auth_expires_at TEXT NOT NULL,
  status TEXT NOT NULL,
  step_up_required INTEGER NOT NULL DEFAULT 0,
  step_up_challenge_id TEXT,
  step_up_set_at TEXT,
  step_up_snapshot TEXT,
  anomaly_action TEXT,
  anomaly_signal_codes TEXT,
  anomaly_last_evaluated_at TEXT,
  previous_enrolment_ref TEXT,
  revoked_at TEXT,
  revoked_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS cme_enrolments_tuple_uidx
  ON cme_enrolments (mesh_id, tenant_id, user_id, node_id);
CREATE TABLE IF NOT EXISTS cme_enrolment_instances (
  enrolment_ref TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  instance_public_key TEXT NOT NULL,
  instance_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT,
  PRIMARY KEY (enrolment_ref, instance_id)
);
CREATE INDEX IF NOT EXISTS cme_instances_fingerprint_idx
  ON cme_enrolment_instances (instance_fingerprint);
CREATE TABLE IF NOT EXISTS cme_consumed_step_up_jtis (
  jti TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  target_id TEXT NOT NULL,
  site_session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cme_consumed_refresh_nonces (
  enrolment_ref TEXT NOT NULL,
  nonce_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  PRIMARY KEY (enrolment_ref, nonce_id)
);
CREATE TABLE IF NOT EXISTS cme_habit_networks (
  enrolment_ref TEXT NOT NULL,
  asn TEXT NOT NULL,
  country TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (enrolment_ref, asn, country)
);
CREATE TABLE IF NOT EXISTS cme_habit_fingerprints (
  enrolment_ref TEXT NOT NULL,
  client_family TEXT NOT NULL,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (enrolment_ref, client_family, platform, arch)
);
CREATE TABLE IF NOT EXISTS cme_habit_last_observed (
  enrolment_ref TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL,
  asn TEXT,
  country TEXT,
  client_meta TEXT
);
CREATE TABLE IF NOT EXISTS cme_revoked_public_keys (
  public_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cme_schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const V2_SQL = `
CREATE TABLE IF NOT EXISTS cme_propagation_allow_rules (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  from_mesh_id TEXT NOT NULL,
  from_tenant_id TEXT NOT NULL,
  resource_kinds TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id, from_mesh_id, from_tenant_id)
);
CREATE TABLE IF NOT EXISTS cme_propagation_user_grants (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  from_mesh_id TEXT NOT NULL,
  from_tenant_id TEXT NOT NULL,
  validated INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id, user_id, from_mesh_id, from_tenant_id)
);
CREATE INDEX IF NOT EXISTS cme_user_grants_lookup_idx
  ON cme_propagation_user_grants (mesh_id, tenant_id, user_id);
CREATE TABLE IF NOT EXISTS cme_state_revisions (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  state_revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (mesh_id, tenant_id)
);
CREATE TABLE IF NOT EXISTS cme_review_clock (
  review_clock_id INTEGER NOT NULL PRIMARY KEY CHECK (review_clock_id = 1),
  first_enrolled_at TEXT NOT NULL,
  write_review_at TEXT NOT NULL
);
`;

const V3_SQL = `
DROP INDEX IF EXISTS cme_enrolments_tuple_uidx;
CREATE UNIQUE INDEX IF NOT EXISTS cme_enrolments_tuple_uidx
  ON cme_enrolments (mesh_id, tenant_id, user_id, node_id)
  WHERE status <> 'revoked';
CREATE TABLE IF NOT EXISTS cme_ceremonies (
  ceremony_ref TEXT PRIMARY KEY,
  mesh_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  device_name TEXT NOT NULL,
  client_meta TEXT NOT NULL,
  requested_usages TEXT NOT NULL,
  workspace_scope TEXT NOT NULL,
  instances TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  wrong_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  poll_nonce TEXT NOT NULL,
  status TEXT NOT NULL,
  approved_enrolment_ref TEXT,
  asn TEXT,
  country TEXT
);
CREATE INDEX IF NOT EXISTS cme_ceremonies_pending_idx
  ON cme_ceremonies (mesh_id, public_key, user_id, status, expires_at);
CREATE TABLE IF NOT EXISTS cme_expiry_warnings (
  enrolment_ref TEXT NOT NULL,
  threshold_days INTEGER NOT NULL,
  fired_at TEXT NOT NULL,
  PRIMARY KEY (enrolment_ref, threshold_days)
);
CREATE TABLE IF NOT EXISTS cme_tenants (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by_subject TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id)
);
CREATE TABLE IF NOT EXISTS cme_tenant_members (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id, user_id)
);
CREATE TABLE IF NOT EXISTS cme_workspaces (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id, workspace_id)
);
CREATE TABLE IF NOT EXISTS cme_tenant_policies (
  mesh_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  usages_enabled TEXT NOT NULL,
  max_nodes_per_user INTEGER NOT NULL DEFAULT 10,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (mesh_id, tenant_id)
);
`;

const V4_SQL = `
CREATE TABLE IF NOT EXISTS cme_minted_step_up_proofs (
  jti TEXT PRIMARY KEY,
  purpose TEXT NOT NULL,
  target_id TEXT NOT NULL,
  site_session_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  acr TEXT NOT NULL,
  amr TEXT NOT NULL,
  auth_time TEXT NOT NULL,
  step_up_issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cme_ceremony_wrong_attempts (
  user_id TEXT NOT NULL,
  ceremony_ref TEXT NOT NULL,
  attempted_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cme_wrong_attempts_idx
  ON cme_ceremony_wrong_attempts (user_id, attempted_at);
`;

// V5 binds a minted proof to the RP client and the tenant of the verified ID
// token, so the canonical `client`/`tenantId` fields are compared, never
// inferred. Both columns default to the empty string for rows minted before
// this migration; such rows fail the equality check and cannot authorize an act.
const V5_SQL = `
ALTER TABLE cme_minted_step_up_proofs ADD COLUMN client TEXT NOT NULL DEFAULT '';
ALTER TABLE cme_minted_step_up_proofs ADD COLUMN tenant_id TEXT NOT NULL DEFAULT '';
`;

export const ENROLMENT_MIGRATIONS: readonly EnrolmentMigration[] = [
  { version: 1, sql: V1_SQL },
  { version: 2, sql: V2_SQL },
  { version: 3, sql: V3_SQL },
  { version: 4, sql: V4_SQL },
  { version: 5, sql: V5_SQL },
];
