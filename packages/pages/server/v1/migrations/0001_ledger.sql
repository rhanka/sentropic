-- A02: pages_app migration journal. Keyed by (package, full filename).
CREATE SCHEMA IF NOT EXISTS pages_app;
CREATE TABLE IF NOT EXISTS pages_app.schema_migrations (
  package TEXT NOT NULL,
  filename TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (package, filename)
);
