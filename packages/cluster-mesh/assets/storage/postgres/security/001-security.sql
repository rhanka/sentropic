-- Security module: how many uses each account has made, and its bad results.
-- The host creates the schema and installs this file with its schema
-- placeholder replaced. Times are those of this server.
--
-- `account` is for the host only and is never shown.

-- One row per account and action, written again at each use: nothing to clean.
CREATE TABLE "__SECURITY_SCHEMA__".security_counts (
  app text NOT NULL,
  account text NOT NULL,
  action text NOT NULL,
  minute_start timestamptz NOT NULL,
  minute_used integer NOT NULL,
  day_start timestamptz NOT NULL,
  day_used integer NOT NULL,
  admitted boolean NOT NULL,
  PRIMARY KEY (app, account, action)
);

-- Rows are never deleted: the suspension of an account is computed from them.
CREATE TABLE "__SECURITY_SCHEMA__".security_strikes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app text NOT NULL,
  account text NOT NULL,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ref text NOT NULL,
  reasons jsonb NOT NULL,
  lifted_at timestamptz,
  lifted_by text,
  cancelled_at timestamptz,
  cancelled_by text
);
CREATE INDEX security_strikes_account ON "__SECURITY_SCHEMA__".security_strikes (app, account, at, id);

CREATE FUNCTION "__SECURITY_SCHEMA__".security_lock(app_name text, account_key text)
RETURNS void LANGUAGE sql VOLATILE AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array('"__SECURITY_SCHEMA__".security_strikes'::regclass::oid, app_name, account_key)::text, 0));
$$;
