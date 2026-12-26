BEGIN;

ALTER TABLE __FEEDBACKS_SCHEMA__.feedbacks_ratings
  ADD COLUMN version text CHECK (version ~ '^[A-Za-z0-9._-]{1,32}$');

LOCK TABLE __FEEDBACKS_SCHEMA__.feedbacks_decisions IN SHARE ROW EXCLUSIVE MODE;

-- Old withdrawals could leave decisions behind. Remove them before adding the foreign key.
DELETE FROM __FEEDBACKS_SCHEMA__.feedbacks_decisions AS decision
WHERE NOT EXISTS (
  SELECT 1 FROM __FEEDBACKS_SCHEMA__.feedbacks_ratings AS rating
  WHERE rating.rating_id = decision.rating_id
);

CREATE INDEX feedbacks_decisions_rating_fk
  ON __FEEDBACKS_SCHEMA__.feedbacks_decisions (rating_id);

ALTER TABLE __FEEDBACKS_SCHEMA__.feedbacks_decisions
  ADD CONSTRAINT feedbacks_decisions_rating_fk FOREIGN KEY (rating_id)
  REFERENCES __FEEDBACKS_SCHEMA__.feedbacks_ratings (rating_id) ON DELETE CASCADE;

CREATE INDEX feedbacks_ratings_app_updated
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (app, updated_at DESC, rating_id);
CREATE INDEX feedbacks_ratings_owner_updated
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (app, account_id, updated_at DESC, rating_id);
CREATE INDEX feedbacks_ratings_target_version_updated
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (app, target_id, version, updated_at DESC, rating_id);

CREATE FUNCTION __FEEDBACKS_SCHEMA__.feedbacks_erase_account(account text, application text, erased_actor text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE deleted integer;
BEGIN
  -- Serialize erasures on ratings, which other writes lock before touching decisions.
  LOCK TABLE __FEEDBACKS_SCHEMA__.feedbacks_ratings IN SHARE ROW EXCLUSIVE MODE;
  DELETE FROM __FEEDBACKS_SCHEMA__.feedbacks_ratings WHERE account_id = account AND app = application;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  UPDATE __FEEDBACKS_SCHEMA__.feedbacks_decisions SET actor_ref = erased_actor
    WHERE app = application AND actor_ref = account;
  RETURN deleted;
END;
$$;

COMMIT;
