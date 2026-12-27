-- SPDX-License-Identifier: Apache-2.0

\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'games' OR current_user <> 'games_migration' THEN
    RAISE EXCEPTION 'Games migration: connect to games as games_migration';
  END IF;
END
$$;
SELECT pg_advisory_xact_lock('games'::regnamespace::oid::bigint);
SET LOCAL search_path TO pg_catalog, games;

CREATE TABLE IF NOT EXISTS games.adults (
  subject text PRIMARY KEY CHECK (subject <> ''),
  id uuid NOT NULL UNIQUE,
  age text NOT NULL CHECK (age IN ('declared', 'verified'))
);

CREATE TABLE IF NOT EXISTS games.catalog (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  ids jsonb NOT NULL CHECK (jsonb_typeof(ids) = 'array')
);

CREATE TABLE IF NOT EXISTS games.restore_epoch (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  replay_epoch text,
  replay_after text
);
INSERT INTO games.restore_epoch (singleton) VALUES (true) ON CONFLICT DO NOTHING;
GRANT SELECT ON games.restore_epoch TO games_runtime;
GRANT UPDATE (replay_epoch, replay_after) ON games.restore_epoch TO games_runtime;

CREATE TABLE IF NOT EXISTS games.schema_versions (version int PRIMARY KEY);
SELECT NOT EXISTS (SELECT FROM games.schema_versions WHERE version = 1) AS install_feedbacks \gset
\if :install_feedbacks
\i :feedbacks_sql
INSERT INTO games.schema_versions VALUES (1);
\endif

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA games FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON games.adults, games.catalog,
  games.feedbacks_apps, games.feedbacks_ratings, games.feedbacks_decisions TO games_runtime;
GRANT USAGE ON SEQUENCE games.feedbacks_apps_lock_id_seq, games.feedbacks_decisions_id_seq TO games_runtime;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA games TO games_runtime;

COMMIT;
