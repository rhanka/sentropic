-- Feedbacks batch moderation (second round): text revision, waiting queue, decision log.
-- Additive only. The host installs this file after 001-ratings.sql with its schema placeholder replaced.

ALTER TABLE __FEEDBACKS_SCHEMA__.feedbacks_ratings
  ADD COLUMN text_revision integer NOT NULL DEFAULT 0,
  ADD COLUMN text_changed_at timestamptz;

-- Rows written before this file keep their text queue position at their last update.
UPDATE __FEEDBACKS_SCHEMA__.feedbacks_ratings
SET text_revision = 1, text_changed_at = updated_at
WHERE text IS NOT NULL;

ALTER TABLE __FEEDBACKS_SCHEMA__.feedbacks_ratings
  ADD CONSTRAINT feedbacks_ratings_text_revision_range
    CHECK (text_revision >= 0),
  ADD CONSTRAINT feedbacks_ratings_text_changed_pair
    CHECK ((text IS NULL) = (text_changed_at IS NULL));

-- Serves the waiting list of one app: received texts, oldest text change first.
CREATE INDEX feedbacks_ratings_waiting
  ON __FEEDBACKS_SCHEMA__.feedbacks_ratings (app, text_changed_at ASC, target_kind, target_id, account_id)
  WHERE text_state = 'received' AND text IS NOT NULL;

-- Append-only decision log: one row per decision, never updated by the module.
CREATE TABLE __FEEDBACKS_SCHEMA__.feedbacks_decisions (
  id bigserial PRIMARY KEY,
  app text NOT NULL,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  account_id text NOT NULL,
  revision integer NOT NULL,
  verdict text NOT NULL,
  actor_kind text NOT NULL,
  actor_ref text NOT NULL,
  reason_code text,
  decided_at timestamptz NOT NULL,
  CONSTRAINT feedbacks_decisions_revision_range CHECK (revision >= 1),
  CONSTRAINT feedbacks_decisions_verdict_values CHECK (verdict IN ('approved', 'refused')),
  CONSTRAINT feedbacks_decisions_actor_kind_values CHECK (actor_kind IN ('human', 'automatic')),
  CONSTRAINT feedbacks_decisions_reason_values CHECK (
    reason_code IS NULL OR reason_code IN ('ok', 'spam', 'abuse', 'off_topic', 'legal', 'other')
  )
);

CREATE INDEX feedbacks_decisions_app_decided
  ON __FEEDBACKS_SCHEMA__.feedbacks_decisions (app, decided_at DESC, id DESC);

CREATE INDEX feedbacks_decisions_target_decided
  ON __FEEDBACKS_SCHEMA__.feedbacks_decisions (app, target_kind, target_id, decided_at DESC, id DESC);

CREATE INDEX feedbacks_decisions_author
  ON __FEEDBACKS_SCHEMA__.feedbacks_decisions (account_id);

CREATE INDEX feedbacks_decisions_actor
  ON __FEEDBACKS_SCHEMA__.feedbacks_decisions (actor_ref);
