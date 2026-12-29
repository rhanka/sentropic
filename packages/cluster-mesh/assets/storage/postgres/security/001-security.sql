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
CREATE INDEX security_strikes_active_order ON "__SECURITY_SCHEMA__".security_strikes (app, account, at, id)
  INCLUDE (lifted_at) WHERE cancelled_at IS NULL;
CREATE INDEX security_strikes_active_id ON "__SECURITY_SCHEMA__".security_strikes (app, account, id)
  WHERE cancelled_at IS NULL;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_lock(app_name text, account_key text)
RETURNS void LANGUAGE sql VOLATILE AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(
    jsonb_build_array('"__SECURITY_SCHEMA__".security_strikes'::regclass::oid, app_name, account_key)::text, 0));
$$;

-- Follow the steps by seeking directly to the first strike after each suspension.
-- A trace cannot extend a suspension, and the next step is forgotten only after its full memory window.
CREATE FUNCTION "__SECURITY_SCHEMA__".security_last_strike(
  app_name text, account_key text, steps integer[], remember_hours integer, observed_at timestamptz
) RETURNS TABLE (strike_id bigint, step integer, ends_at timestamptz) LANGUAGE plpgsql STABLE AS $$
DECLARE
  candidate record;
  last_at timestamptz := '-infinity';
  last_id bigint := 0;
  last_step integer := 0;
  last_end timestamptz := '-infinity';
  memory interval := make_interval(hours => remember_hours);
BEGIN
  LOOP
    SELECT s.at, s.id, s.lifted_at INTO candidate
    FROM "__SECURITY_SCHEMA__".security_strikes AS s
    WHERE s.app = app_name AND s.account = account_key AND s.cancelled_at IS NULL
      AND s.at >= last_end AND (s.at, s.id) > (last_at, last_id)
    ORDER BY s.at, s.id LIMIT 1;
    EXIT WHEN NOT FOUND;

    last_step := CASE WHEN candidate.at < last_end + memory THEN last_step + 1 ELSE 1 END;
    last_at := candidate.at;
    last_id := candidate.id;
    last_end := COALESCE(LEAST(last_at + make_interval(mins => steps[last_step]), candidate.lifted_at), 'infinity');
    EXIT WHEN last_end = 'infinity';
  END LOOP;

  IF observed_at < last_end + memory THEN
    RETURN QUERY SELECT last_id, last_step, last_end;
  END IF;
END;
$$;
