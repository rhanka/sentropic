-- Exact configuration and secret postconditions, after every transaction pass.
-- `required_acr`, `allowed_user_ids`, `magic_link_sign_in`, and
-- `refresh_max_session_age_seconds` are tier-local policy (like `client_secret_hash`):
-- set at registration per tier, never synced prod→preprod, so they are excluded here.
-- The client metadata document provenance columns (migration 0052) are excluded for
-- the same reason: tier-local provisioning stamps, absent from the sync projection.
DO $$
BEGIN
  IF EXISTS ((SELECT to_jsonb(d) - 'has_secret' FROM desired_clients d
              EXCEPT SELECT to_jsonb(c) - ARRAY['id', 'client_secret_hash', 'required_acr', 'allowed_user_ids', 'magic_link_sign_in', 'refresh_max_session_age_seconds', 'client_metadata_document_url', 'client_metadata_document_digest', 'client_metadata_checked_at'] FROM oauth_clients c
                     WHERE c.client_id IN (SELECT client_id FROM desired_clients))
             UNION ALL
             (SELECT to_jsonb(c) - ARRAY['id', 'client_secret_hash', 'required_acr', 'allowed_user_ids', 'magic_link_sign_in', 'refresh_max_session_age_seconds', 'client_metadata_document_url', 'client_metadata_document_digest', 'client_metadata_checked_at'] FROM oauth_clients c
              WHERE c.client_id IN (SELECT client_id FROM desired_clients)
              EXCEPT SELECT to_jsonb(d) - 'has_secret' FROM desired_clients d))
     OR EXISTS (SELECT FROM desired_clients d JOIN oauth_clients c USING (client_id)
                WHERE NOT d.has_secret AND c.client_secret_hash IS NOT NULL)
    THEN RAISE EXCEPTION 'client post-condition failed'; END IF;
END $$;
