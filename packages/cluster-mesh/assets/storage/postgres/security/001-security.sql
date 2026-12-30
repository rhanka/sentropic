-- Security module: how many uses each account has made, and its bad results.
-- The host creates the schema and installs this file with its schema
-- placeholder replaced. Times are those of this server.
--
-- `account` is for the host only and is never shown.

CREATE FUNCTION "__SECURITY_SCHEMA__".security_now()
RETURNS timestamptz LANGUAGE sql VOLATILE AS $$
  SELECT date_trunc('milliseconds', clock_timestamp());
$$;

-- One row per account and action, updated when a use is admitted.
CREATE TABLE "__SECURITY_SCHEMA__".security_counts (
  app text NOT NULL,
  account text NOT NULL,
  action text NOT NULL,
  minute_start timestamptz NOT NULL,
  minute_used bigint NOT NULL,
  hour_start timestamptz NOT NULL,
  hour_used bigint NOT NULL,
  day_start timestamptz NOT NULL,
  day_used bigint NOT NULL,
  last_used_at timestamptz NOT NULL,
  PRIMARY KEY (app, account, action)
);
CREATE INDEX security_counts_idle ON "__SECURITY_SCHEMA__".security_counts (app, last_used_at);

-- Account suspensions are computed from these reports.
CREATE TABLE "__SECURITY_SCHEMA__".security_strikes (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  app text NOT NULL,
  account text NOT NULL,
  at timestamptz NOT NULL DEFAULT "__SECURITY_SCHEMA__".security_now(),
  admitted_at timestamptz NOT NULL CHECK (admitted_at <= at),
  admission_id text NOT NULL,
  trace boolean NOT NULL,
  ref text NOT NULL,
  reasons jsonb NOT NULL,
  lifted_at timestamptz,
  lifted_by text,
  cancelled_at timestamptz,
  cancelled_by text
);
CREATE INDEX security_strikes_account ON "__SECURITY_SCHEMA__".security_strikes (app, account, at, id);
CREATE INDEX security_strikes_age ON "__SECURITY_SCHEMA__".security_strikes (app, at, id);
CREATE INDEX security_strikes_active_order ON "__SECURITY_SCHEMA__".security_strikes (app, account, at, id)
  INCLUDE (lifted_at, admitted_at) WHERE cancelled_at IS NULL AND NOT trace;
CREATE INDEX security_strikes_admission ON "__SECURITY_SCHEMA__".security_strikes (app, account, admission_id);
CREATE INDEX security_strikes_active_id ON "__SECURITY_SCHEMA__".security_strikes (app, account, id)
  WHERE cancelled_at IS NULL;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_lock_key(app_name text, account_key text)
RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT hashtextextended(
    jsonb_build_array('"__SECURITY_SCHEMA__".security_strikes'::regclass::oid, app_name, account_key)::text, 0);
$$;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_lock(app_name text, account_key text)
RETURNS void LANGUAGE sql VOLATILE AS $$
  SELECT pg_advisory_xact_lock("__SECURITY_SCHEMA__".security_lock_key(app_name, account_key));
$$;

-- Follow the steps by seeking directly to the first strike after each suspension.
-- A trace cannot extend a suspension, and the next step is forgotten only after its full memory window.
CREATE FUNCTION "__SECURITY_SCHEMA__".security_last_strike(
  app_name text, account_key text, steps integer[], remember_hours integer, observed_at timestamptz,
  through_at timestamptz DEFAULT 'infinity'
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
    WHERE s.app = app_name AND s.account = account_key AND s.cancelled_at IS NULL AND NOT s.trace
      AND s.at <= through_at
      AND s.at >= last_end AND s.admitted_at >= last_end AND (s.at, s.id) > (last_at, last_id)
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

CREATE FUNCTION "__SECURITY_SCHEMA__".security_add_strike(
  app_name text, account_key text, bad_ref text, why jsonb, permit_id text, permitted_at timestamptz,
  steps integer[], remember_hours integer
) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  observed_at timestamptz;
BEGIN
  PERFORM "__SECURITY_SCHEMA__".security_lock(app_name, account_key);
  observed_at := "__SECURITY_SCHEMA__".security_now();
  INSERT INTO "__SECURITY_SCHEMA__".security_strikes (app, account, at, admitted_at, admission_id, ref, reasons, trace)
  VALUES (app_name, account_key, observed_at, permitted_at, permit_id, bad_ref, why,
    permitted_at <= observed_at - interval '8760 hours' OR EXISTS (
    SELECT 1 FROM "__SECURITY_SCHEMA__".security_last_strike(app_name, account_key, steps, remember_hours, permitted_at) AS state
    WHERE state.ends_at > permitted_at
  ) OR EXISTS (
    SELECT 1 FROM "__SECURITY_SCHEMA__".security_strikes AS s
    WHERE s.app = app_name AND s.account = account_key AND s.admission_id = permit_id
  ));
END;
$$;

-- An older chain can be discarded once it has been forgotten at the next retained report.
CREATE FUNCTION "__SECURITY_SCHEMA__".security_keep_strike_prefix(
  app_name text, account_key text, steps integer[], remember_hours integer, observed_at timestamptz, cutoff timestamptz
) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM "__SECURITY_SCHEMA__".security_last_strike(
      app_name, account_key, steps, remember_hours,
      COALESCE((
        SELECT min(s.at) FROM "__SECURITY_SCHEMA__".security_strikes AS s
        WHERE s.app = app_name AND s.account = account_key AND s.at > cutoff
          AND s.cancelled_at IS NULL AND NOT s.trace
      ), observed_at), cutoff
    )
  );
$$;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_purge_strikes(app_name text, steps integer[], remember_hours integer)
RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  observed_at timestamptz := "__SECURITY_SCHEMA__".security_now();
  cutoff timestamptz := observed_at - interval '8760 hours';
  target text;
  keep_prefix boolean;
  batch_count integer;
  removed integer := 0;
BEGIN
  FOR target IN
    SELECT s.account FROM "__SECURITY_SCHEMA__".security_strikes AS s
    WHERE s.app = app_name AND s.at <= cutoff
    GROUP BY s.account
    HAVING bool_or(s.trace OR s.cancelled_at IS NOT NULL) OR NOT "__SECURITY_SCHEMA__".security_keep_strike_prefix(
      app_name, s.account, steps, remember_hours, observed_at, cutoff
    )
    ORDER BY min(s.at), s.account
  LOOP
    EXIT WHEN removed >= 1000;
    IF NOT pg_try_advisory_xact_lock("__SECURITY_SCHEMA__".security_lock_key(app_name, target)) THEN
      CONTINUE;
    END IF;
    keep_prefix := "__SECURITY_SCHEMA__".security_keep_strike_prefix(app_name, target, steps, remember_hours, observed_at, cutoff);
    DELETE FROM "__SECURITY_SCHEMA__".security_strikes WHERE id IN (
      SELECT s.id FROM "__SECURITY_SCHEMA__".security_strikes AS s
      WHERE s.app = app_name AND s.account = target AND s.at <= cutoff
        AND (NOT keep_prefix OR s.trace OR s.cancelled_at IS NOT NULL)
      ORDER BY s.at, s.id LIMIT 1000 - removed
    );
    GET DIAGNOSTICS batch_count = ROW_COUNT;
    removed := removed + batch_count;
  END LOOP;
  RETURN removed;
END;
$$;

-- The account lock covers both the suspension lookup and the quota decision.
CREATE FUNCTION "__SECURITY_SCHEMA__".security_count(
  app_name text, account_key text, action_name text, per_minute bigint, per_hour bigint, per_day bigint,
  steps integer[], remember_hours integer
) RETURNS TABLE (
  now_at timestamptz, admitted boolean, ends_at timestamptz, reasons jsonb,
  minute_start timestamptz, minute_used bigint, hour_start timestamptz, hour_used bigint, day_start timestamptz, day_used bigint
) LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  current_count "__SECURITY_SCHEMA__".security_counts%ROWTYPE;
BEGIN
  PERFORM "__SECURITY_SCHEMA__".security_lock(app_name, account_key);
  now_at := "__SECURITY_SCHEMA__".security_now();
  SELECT NULLIF(state.ends_at, 'infinity'), s.reasons
  INTO ends_at, reasons
  FROM "__SECURITY_SCHEMA__".security_last_strike(app_name, account_key, steps, remember_hours, now_at) AS state
  JOIN "__SECURITY_SCHEMA__".security_strikes AS s ON s.id = state.strike_id
  WHERE state.ends_at > now_at;
  IF FOUND THEN
    admitted := false;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT c.* INTO current_count FROM "__SECURITY_SCHEMA__".security_counts AS c
  WHERE c.app = app_name AND c.account = account_key AND c.action = action_name;
  minute_start := current_count.minute_start;
  minute_used := current_count.minute_used;
  hour_start := current_count.hour_start;
  hour_used := current_count.hour_used;
  day_start := current_count.day_start;
  day_used := current_count.day_used;
  IF minute_start IS NULL OR now_at >= minute_start + interval '1 minute' THEN
    minute_start := now_at;
    minute_used := 0;
  END IF;
  IF hour_start IS NULL OR now_at >= hour_start + interval '1 hour' THEN
    hour_start := now_at;
    hour_used := 0;
  END IF;
  IF day_start IS NULL OR now_at >= day_start + interval '24 hours' THEN
    day_start := now_at;
    day_used := 0;
  END IF;
  admitted := (per_minute IS NULL OR minute_used < per_minute)
    AND (per_hour IS NULL OR hour_used < per_hour) AND day_used < per_day;
  IF admitted THEN
    INSERT INTO "__SECURITY_SCHEMA__".security_counts AS c
      (app, account, action, minute_start, minute_used, hour_start, hour_used, day_start, day_used, last_used_at)
    VALUES (app_name, account_key, action_name, minute_start, minute_used + 1, hour_start, hour_used + 1, day_start, day_used + 1, now_at)
    ON CONFLICT (app, account, action) DO UPDATE SET
      minute_start = EXCLUDED.minute_start, minute_used = EXCLUDED.minute_used,
      hour_start = EXCLUDED.hour_start, hour_used = EXCLUDED.hour_used,
      day_start = EXCLUDED.day_start, day_used = EXCLUDED.day_used, last_used_at = EXCLUDED.last_used_at;
  END IF;
  RETURN NEXT;
END;
$$;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_purge_counts(app_name text)
RETURNS integer LANGUAGE sql VOLATILE AS $$
  WITH cutoff AS MATERIALIZED (SELECT "__SECURITY_SCHEMA__".security_now() - interval '48 hours' AS at),
  idle AS (
    SELECT app, account, action FROM "__SECURITY_SCHEMA__".security_counts, cutoff
    WHERE app = app_name AND last_used_at <= cutoff.at
    ORDER BY last_used_at, account, action LIMIT 1000 FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM "__SECURITY_SCHEMA__".security_counts c USING idle
    WHERE (c.app, c.account, c.action) = (idle.app, idle.account, idle.action)
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed;
$$;

CREATE FUNCTION "__SECURITY_SCHEMA__".security_cancel(
  app_name text, account_key text, bad_ref text, operated_by text, steps integer[], remember_hours integer
) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  observed_at timestamptz;
  previous_end timestamptz;
  previous_ref text;
  promoted record;
BEGIN
  PERFORM "__SECURITY_SCHEMA__".security_lock(app_name, account_key);
  observed_at := "__SECURITY_SCHEMA__".security_now();
  SELECT previous.ends_at, s.ref INTO previous_end, previous_ref FROM "__SECURITY_SCHEMA__".security_last_strike(
    app_name, account_key, steps, remember_hours, observed_at
  ) AS previous JOIN "__SECURITY_SCHEMA__".security_strikes AS s ON s.id = previous.strike_id;

  UPDATE "__SECURITY_SCHEMA__".security_strikes AS s SET cancelled_at = observed_at, cancelled_by = operated_by
  WHERE s.app = app_name AND s.account = account_key AND s.ref = bad_ref AND s.cancelled_at IS NULL;
  IF NOT FOUND OR (previous_end > observed_at AND previous_ref <> bad_ref) THEN
    RETURN;
  END IF;

  SELECT s.at, s.id INTO promoted
  FROM "__SECURITY_SCHEMA__".security_last_strike(app_name, account_key, steps, remember_hours, observed_at) AS state
  JOIN "__SECURITY_SCHEMA__".security_strikes AS s ON s.id = state.strike_id
  WHERE state.ends_at > observed_at;
  IF FOUND THEN
    UPDATE "__SECURITY_SCHEMA__".security_strikes AS s SET lifted_at = observed_at, lifted_by = operated_by
    WHERE s.app = app_name AND s.account = account_key AND (s.at, s.id) >= (promoted.at, promoted.id)
      AND s.cancelled_at IS NULL AND (s.lifted_at IS NULL OR s.lifted_at > observed_at);
  END IF;
END;
$$;
