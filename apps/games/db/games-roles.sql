-- SPDX-License-Identifier: Apache-2.0

-- Supply hex passwords through psql variables on stdin. Run as the tier operator.
\set ON_ERROR_STOP on
\set ECHO none
BEGIN;
SET LOCAL log_statement = 'none';
SET LOCAL log_min_duration_statement = -1;
SET LOCAL log_min_duration_sample = -1;
SET LOCAL log_min_error_statement = 'panic';
SELECT length(:'games_migration_password') >= 32 AND length(:'games_runtime_password') >= 32 AS passwords_ok \gset
\if :passwords_ok
\else
DO $$ BEGIN RAISE EXCEPTION 'Games roles: missing or short passwords'; END $$;
\endif

DO $$
BEGIN
  IF current_database() <> 'games' OR NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Games roles: connect as a superuser to games';
  END IF;
END
$$;

SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', name)
FROM (VALUES ('games_migration'), ('games_runtime')) AS wanted(name)
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = name)
\gexec

ALTER ROLE games_migration PASSWORD :'games_migration_password';
ALTER ROLE games_runtime PASSWORD :'games_runtime_password' CONNECTION LIMIT 5;
ALTER ROLE games_runtime IN DATABASE games SET statement_timeout = '3s';
ALTER ROLE games_runtime IN DATABASE games SET idle_in_transaction_session_timeout = '3s';
ALTER ROLE games_runtime IN DATABASE games SET search_path = pg_catalog, games;

REVOKE ALL ON DATABASE games FROM PUBLIC;
GRANT CONNECT ON DATABASE games TO games_migration, games_runtime;
CREATE SCHEMA IF NOT EXISTS games AUTHORIZATION games_migration;
REVOKE ALL ON SCHEMA games FROM PUBLIC;
GRANT USAGE ON SCHEMA games TO games_runtime;

DO $$
DECLARE
  games_roles constant text[] := ARRAY['games_migration', 'games_runtime'];
  other_schemas constant text[] := ARRAY['remote', 'audit', 'cm_identity', 'artifacts', 'artifact_host',
                                         'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'];
  other_roles constant text[] := ARRAY['remote_owner', 'audit_owner', 'remote_migration', 'remote_app',
                                       'remote_audit_writer', 'pages_migration', 'pages_runtime'];
  offenders text;
BEGIN
  SELECT string_agg(rolname, ', ') INTO offenders FROM pg_roles
    WHERE rolname = ANY(games_roles)
      AND (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls OR NOT rolcanlogin
           OR oid IN (SELECT member FROM pg_auth_members) OR oid IN (SELECT roleid FROM pg_auth_members)
           OR has_database_privilege(oid, 'games', 'CREATE') OR has_database_privilege(oid, 'games', 'TEMP'));
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'Games roles: unexpected role attributes or grants on %', offenders;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'games' AND nspowner = 'games_migration'::regrole)
    OR has_schema_privilege('games_runtime', 'games', 'CREATE') THEN
    RAISE EXCEPTION 'Games roles: unexpected schema owner or runtime grant';
  END IF;
  SELECT string_agg(format('%s on %s', r.rolname, n.nspname), ', ') INTO offenders
  FROM pg_roles r CROSS JOIN pg_namespace n
  WHERE ((r.rolname = ANY(games_roles) AND n.nspname = ANY(other_schemas))
         OR (r.rolname = ANY(other_roles) AND n.nspname = 'games'))
    AND (has_schema_privilege(r.oid, n.oid, 'USAGE') OR has_schema_privilege(r.oid, n.oid, 'CREATE'));
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'Games roles: unexpected access across schemas: %', offenders;
  END IF;
END
$$;
COMMIT;
