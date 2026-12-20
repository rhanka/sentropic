-- PV1a: host receipts journal backing the PgHostHistory-shaped port.
CREATE TABLE IF NOT EXISTS pages_app.migration_receipts (
  id TEXT PRIMARY KEY,
  asset_order INTEGER NOT NULL CHECK (asset_order >= 1),
  checksum TEXT NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
  applied_checksum TEXT NOT NULL CHECK (applied_checksum ~ '^[0-9a-f]{64}$'),
  host_migration_id TEXT NOT NULL CHECK (host_migration_id <> ''),
  host_checksum TEXT NOT NULL CHECK (host_checksum ~ '^[0-9a-f]{64}$'),
  schema_fingerprint TEXT NOT NULL CHECK (schema_fingerprint <> ''),
  schema_role TEXT,
  from_version INTEGER NOT NULL,
  to_version INTEGER NOT NULL,
  requires JSONB NOT NULL DEFAULT '[]'
);
