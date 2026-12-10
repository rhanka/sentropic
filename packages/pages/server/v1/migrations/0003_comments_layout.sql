-- CP1b: host migration creates the data and outbox schemas (CP0 D6).
-- Installed via the pages_app journal (A02 runner); applyPgMigrations needs them (guide:82).
CREATE SCHEMA IF NOT EXISTS cluster_mesh;
CREATE SCHEMA IF NOT EXISTS cluster_mesh_outbox;
