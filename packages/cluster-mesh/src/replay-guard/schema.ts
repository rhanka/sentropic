// R24 ledger schema (design §3.3): composite key over the uniqueness
// namespace, digests only, database-generated consumption time, index
// on expires_at for bounded purge. Idempotent DDL, safe to re-apply.

export const REPLAY_LEDGER_TABLE = 'cm_replay_ledger';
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
`;
