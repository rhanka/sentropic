-- SQLite Storage Asset 001: Indexed Generations, Delta Manifests, Evidence (E1/E1L/E2/E3) and Leased Pins (v1/v2)
-- Conforms to SPEC_L3A v4.2 §§8.3, 12.2, 14.1, 16.1 (S2g).

CREATE TABLE IF NOT EXISTS cm_gen_incarnations (
  module_id TEXT NOT NULL,
  store_incarnation TEXT NOT NULL,
  descriptor_digest TEXT,
  token_secret TEXT NOT NULL,
  PRIMARY KEY (module_id, store_incarnation)
);

CREATE TABLE IF NOT EXISTS cm_gen_view_registry (
  scope_key TEXT NOT NULL,
  view_name TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('committed', 'private')),
  PRIMARY KEY (scope_key, view_name)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_view_registry_ref
  ON cm_gen_view_registry (scope_key, view_ref);

CREATE TABLE IF NOT EXISTS cm_gen_private_keys (
  scope_key TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  key_hex TEXT NOT NULL,
  PRIMARY KEY (scope_key, view_ref)
);

CREATE TABLE IF NOT EXISTS cm_gen_views (
  scope_key TEXT NOT NULL,
  view_name TEXT NOT NULL,
  generation TEXT,
  version INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  metadata_sealed INTEGER NOT NULL DEFAULT 0,
  frontier_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (scope_key, view_name)
);

CREATE TABLE IF NOT EXISTS cm_gen_receipts (
  scope_key TEXT NOT NULL,
  view_name TEXT NOT NULL,
  generation TEXT NOT NULL,
  receipt TEXT NOT NULL,
  pointer_version INTEGER NOT NULL,
  PRIMARY KEY (scope_key, view_name, generation)
);

CREATE TABLE IF NOT EXISTS cm_gen_journal (
  scope_key TEXT NOT NULL,
  view_name TEXT NOT NULL,
  pointer_version INTEGER NOT NULL,
  generation TEXT NOT NULL,
  receipt TEXT NOT NULL,
  PRIMARY KEY (scope_key, view_name, pointer_version)
);

CREATE TABLE IF NOT EXISTS cm_gen_generations (
  scope_key TEXT NOT NULL,
  generation TEXT NOT NULL,
  view_name TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  state TEXT NOT NULL,
  base_generation TEXT,
  base_pointer_version INTEGER NOT NULL,
  pointer_version INTEGER,
  records_json TEXT NOT NULL DEFAULT '{}',
  canonical_refs_json TEXT NOT NULL DEFAULT '[]',
  projections_json TEXT NOT NULL DEFAULT '{}',
  memberships_json TEXT NOT NULL DEFAULT '{}',
  relationships_json TEXT NOT NULL DEFAULT '{}',
  stamps_json TEXT NOT NULL DEFAULT '{}',
  frozen_json TEXT,
  frozen_values_json TEXT NOT NULL DEFAULT '{}',
  sealed INTEGER NOT NULL DEFAULT 0,
  min_stamp_json TEXT NOT NULL DEFAULT '{}',
  content_json TEXT,
  content_projections_json TEXT,
  content_memberships_json TEXT,
  content_relationships_json TEXT,
  corrupted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, generation)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_generations_view_state
  ON cm_gen_generations (scope_key, view_name, state);

CREATE TABLE IF NOT EXISTS cm_gen_deltas (
  scope_key TEXT NOT NULL,
  generation TEXT NOT NULL,
  view_name TEXT NOT NULL,
  pointer_version INTEGER NOT NULL,
  base_generation TEXT,
  base_pointer_version INTEGER NOT NULL,
  records_json TEXT NOT NULL DEFAULT '{}',
  memberships_json TEXT NOT NULL DEFAULT '{}',
  projections_json TEXT NOT NULL DEFAULT '[]',
  relationships_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (scope_key, generation)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_deltas_view_ver
  ON cm_gen_deltas (scope_key, view_name, pointer_version);

CREATE TABLE IF NOT EXISTS cm_gen_staged_entries (
  scope_key TEXT NOT NULL,
  generation TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('r', 'p', 'm', 'l')),
  entry_key TEXT NOT NULL,
  is_canonical_ref INTEGER NOT NULL DEFAULT 0,
  value_text TEXT,
  is_null INTEGER NOT NULL DEFAULT 0,
  stamp TEXT,
  PRIMARY KEY (scope_key, generation, kind, entry_key)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_staged_refs
  ON cm_gen_staged_entries (scope_key, generation, is_canonical_ref);

CREATE TABLE IF NOT EXISTS cm_gen_seal_items (
  scope_key TEXT NOT NULL,
  generation TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('r', 'p', 'm', 'l')),
  entry_key TEXT NOT NULL,
  expected_value_text TEXT,
  expected_is_null INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (scope_key, generation, ordinal)
);

CREATE TABLE IF NOT EXISTS cm_gen_published_entries (
  scope_key TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('r', 'p', 'm', 'l')),
  entry_key TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  generation TEXT NOT NULL,
  value_text TEXT,
  PRIMARY KEY (scope_key, view_ref, kind, entry_key, valid_from)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_pub_lookup
  ON cm_gen_published_entries (scope_key, view_ref, kind, entry_key, valid_from, valid_to);

CREATE INDEX IF NOT EXISTS idx_cm_gen_pub_active
  ON cm_gen_published_entries (scope_key, view_ref, kind, entry_key)
  WHERE valid_to IS NULL;

CREATE INDEX IF NOT EXISTS idx_cm_gen_pub_gen
  ON cm_gen_published_entries (scope_key, generation);

CREATE TABLE IF NOT EXISTS cm_gen_canonical_records (
  scope_key TEXT NOT NULL,
  record_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  PRIMARY KEY (scope_key, record_key)
);

CREATE TABLE IF NOT EXISTS cm_gen_private_canonical_records (
  scope_key TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  record_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  PRIMARY KEY (scope_key, view_ref, record_key)
);

CREATE TABLE IF NOT EXISTS cm_gen_e1 (
  scope_key TEXT NOT NULL,
  generation TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  lineage TEXT NOT NULL,
  base_generation TEXT,
  base_pointer_version INTEGER NOT NULL,
  state TEXT NOT NULL,
  retention TEXT NOT NULL,
  retirement_json TEXT,
  PRIMARY KEY (scope_key, generation)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_e1_view_ref
  ON cm_gen_e1 (scope_key, view_ref);

CREATE TABLE IF NOT EXISTS cm_gen_e1l (
  scope_key TEXT NOT NULL,
  lineage TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  tip TEXT NOT NULL,
  steps INTEGER NOT NULL DEFAULT 0,
  binding TEXT NOT NULL,
  purged TEXT,
  PRIMARY KEY (scope_key, lineage)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_e1l_view_ref
  ON cm_gen_e1l (scope_key, view_ref);

CREATE TABLE IF NOT EXISTS cm_gen_e2 (
  scope_key TEXT NOT NULL,
  predecessor TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('committed', 'private')),
  semantic_options_digest TEXT NOT NULL,
  effective_producer TEXT,
  sealed_producer TEXT,
  PRIMARY KEY (scope_key, predecessor)
);

CREATE TABLE IF NOT EXISTS cm_gen_e3 (
  scope_key TEXT NOT NULL,
  predecessor TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('committed', 'private')),
  report_available INTEGER NOT NULL DEFAULT 1,
  advanced_steps INTEGER NOT NULL,
  dropped_records_json TEXT NOT NULL DEFAULT '[]',
  dropped_memberships_json TEXT NOT NULL DEFAULT '[]',
  dropped_projections_json TEXT NOT NULL DEFAULT '[]',
  sealed_report TEXT,
  PRIMARY KEY (scope_key, predecessor)
);

CREATE TABLE IF NOT EXISTS cm_gen_producers (
  scope_key TEXT NOT NULL,
  producer_id TEXT NOT NULL,
  lineage TEXT NOT NULL,
  view_ref TEXT NOT NULL,
  privacy TEXT NOT NULL CHECK (privacy IN ('committed', 'private')),
  sealed_producer TEXT,
  PRIMARY KEY (scope_key, producer_id)
);

CREATE INDEX IF NOT EXISTS idx_cm_gen_producers_lineage
  ON cm_gen_producers (scope_key, lineage);

CREATE TABLE IF NOT EXISTS cm_gen_pins (
  scope_key TEXT NOT NULL,
  pin TEXT NOT NULL,
  profile TEXT NOT NULL DEFAULT 'leased-snapshots-v1',
  module_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  store_incarnation TEXT NOT NULL,
  authority_binding_json TEXT,
  generations_json TEXT,
  generations_by_ref_json TEXT,
  token TEXT,
  issued_at TEXT,
  expires_at TEXT NOT NULL,
  expires_at_ms INTEGER,
  released INTEGER NOT NULL DEFAULT 0,
  released_at TEXT,
  PRIMARY KEY (scope_key, pin)
);

CREATE TABLE IF NOT EXISTS cm_gen_boundary_tokens (
  scope_key TEXT NOT NULL,
  token TEXT NOT NULL,
  token_id TEXT NOT NULL,
  module_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  store_incarnation TEXT NOT NULL,
  view_refs_json TEXT NOT NULL,
  authority_binding_json TEXT,
  generations_by_ref_json TEXT NOT NULL,
  null_at_zero_by_ref_json TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  horizon_ms INTEGER NOT NULL,
  PRIMARY KEY (scope_key, token)
);
