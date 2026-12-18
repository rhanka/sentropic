-- Included under the migration and journal locks, before the original INSERT.
LOCK TABLE control.artifact_image_rollback_receipts IN SHARE MODE;
DO $$
BEGIN
  IF NOT (/* qualified archive */) THEN
    RAISE EXCEPTION 'Resume requires exactly the six archived receipt hashes and slots';
  END IF;
  IF EXISTS (
    SELECT FROM public.__drizzle_control_migrations m
    JOIN control.artifact_image_rollback_receipts a
      ON m.asset_id = a.asset_id OR m.created_at = a.created_at
  ) THEN
    RAISE EXCEPTION 'Resume refused: receipt or slot already active';
  END IF;
END $$;
