-- SQLite Storage Asset 002: Durable Visibility Barriers, Coverage, Physical Purge Jobs,
-- Temporary File Tracking, and m12 Terminal Progress Compaction + Idempotence Receipts
-- Conforms to SPEC_L3A v4.2 §§10.1-10.4, 14.1, 16.1 (S3) and plan/09 L6b m12.

CREATE TABLE IF NOT EXISTS cm_visibility_barriers (
  scope_key TEXT NOT NULL,
  boundary TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, boundary)
);

CREATE TABLE IF NOT EXISTS cm_coverage_edges (
  scope_key TEXT NOT NULL,
  child TEXT NOT NULL,
  parent TEXT NOT NULL,
  PRIMARY KEY (scope_key, child)
);

CREATE INDEX IF NOT EXISTS idx_cm_coverage_edges_parent
  ON cm_coverage_edges (scope_key, parent);

CREATE TABLE IF NOT EXISTS cm_purge_jobs (
  scope_key TEXT NOT NULL,
  intent_id TEXT NOT NULL,
  target TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('committed', 'private')),
  state TEXT NOT NULL CHECK (state IN ('pending', 'held', 'complete', 'failed')),
  outcome_id TEXT,
  payload_disposition TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  completed_at TEXT,
  PRIMARY KEY (scope_key, intent_id)
);

CREATE TABLE IF NOT EXISTS cm_purge_holds (
  scope_key TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (scope_key, target)
);

CREATE TABLE IF NOT EXISTS cm_purge_temp_files (
  scope_key TEXT NOT NULL,
  file_path TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, file_path)
);

CREATE TABLE IF NOT EXISTS cm_progress_entries (
  scope_key TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_progress', 'terminal')),
  cursor TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, operation_key)
);

CREATE INDEX IF NOT EXISTS idx_cm_progress_entries_status_seq
  ON cm_progress_entries (scope_key, status, seq);

CREATE TABLE IF NOT EXISTS cm_idempotence_receipts (
  scope_key TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  result_receipt TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (scope_key, operation_key)
);
