// R24 ledger schema (design §3.3): composite key over the uniqueness
// namespace, digests only, database-generated consumption time, index
// on expires_at for bounded purge. Idempotent DDL, safe to re-apply.

export const REPLAY_LEDGER_TABLE = 'cm_replay_ledger';
export const REPLAY_POLICY_TABLE = 'cm_replay_policy';
export const REPLAY_CLOCK_TABLE = 'cm_replay_clock_state';
export const REPLAY_META_TABLE = 'cm_replay_meta';
export const REPLAY_SCHEMA_VERSION = 1;

export const REPLAY_LEDGER_DDL = `
CREATE TABLE IF NOT EXISTS cm_replay_ledger (
  tenant_id TEXT NOT NULL,
  mesh_id TEXT NOT NULL,
  replay_domain TEXT NOT NULL,
  principal_digest TEXT NOT NULL,
  nonce_digest TEXT NOT NULL,
  consumed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (tenant_id, mesh_id, replay_domain, principal_digest, nonce_digest)
);
CREATE INDEX IF NOT EXISTS cm_replay_ledger_expires_idx
  ON cm_replay_ledger (expires_at);
CREATE TABLE IF NOT EXISTS cm_replay_policy (
  domain TEXT PRIMARY KEY,
  window_ms BIGINT NOT NULL,
  safety_margin_ms BIGINT NOT NULL,
  max_live_per_principal INTEGER,
  max_live_global INTEGER,
  max_identifier_length INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cm_replay_clock_state (
  id INTEGER PRIMARY KEY,
  high_water_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS cm_replay_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
INSERT INTO cm_replay_meta (key, value) VALUES ('schema_version', '1')
  ON CONFLICT (key) DO NOTHING;
INSERT INTO cm_replay_clock_state (id, high_water_at) VALUES (1, clock_timestamp())
  ON CONFLICT (id) DO NOTHING;
`;
