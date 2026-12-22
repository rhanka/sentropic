-- Feedbacks module (first lot): one rating per account and target, optional moderated text.
-- Additive only: own schema, own table. The host installs this file with its schema placeholder replaced.
CREATE SCHEMA IF NOT EXISTS __FEEDBACKS_SCHEMA__;

CREATE TABLE __FEEDBACKS_SCHEMA__.feedbacks_ratings (
  app text NOT NULL,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  account_id text NOT NULL,
  stars integer NOT NULL,
  text text,
  text_state text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (app, target_kind, target_id, account_id),
  CONSTRAINT feedbacks_ratings_stars_range CHECK (stars BETWEEN 1 AND 5),
  CONSTRAINT feedbacks_ratings_text_length CHECK (text IS NULL OR char_length(text) BETWEEN 1 AND 500),
  CONSTRAINT feedbacks_ratings_text_state_pair CHECK ((text IS NULL) = (text_state IS NULL)),
  CONSTRAINT feedbacks_ratings_text_state_values CHECK (
    text_state IS NULL OR text_state IN ('received', 'approved', 'refused')
  )
);

CREATE INDEX feedbacks_ratings_target_state_updated
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (app, target_kind, target_id, text_state, updated_at DESC, account_id);

CREATE INDEX feedbacks_ratings_account
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (account_id);
