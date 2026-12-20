ALTER TABLE pages_app.v0_import_completions ADD COLUMN completion_id uuid;
ALTER TABLE pages_app.reader_sessions ADD COLUMN revoked_at timestamptz;
