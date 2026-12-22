-- Pages logins on the tier database `remote`. Run once per tier, after
-- ../db/base/bootstrap-roles.sql, and again after the copy (then the checks also
-- cover the copied schemas) and on every password rotation.
--
--   * pages_migration: CONNECT and CREATE on database remote. It owns the five
--     Pages schemas, which the copy Job creates. Pages itself uses it until its
--     install command exists.
--   * pages_runtime: CONNECT only. It reads and writes the rows of whatever
--     pages_migration creates, and creates nothing. Idle for now.
--
-- One transaction, checked before it commits: Pages has no right on the schemas
-- of Remote, and the logins of Remote have none on the schemas of Pages.
-- Idempotent: a replay only rotates the two passwords.
--
-- Invocation, as the superuser of the server. The passwords arrive on STDIN,
-- never in argv, and are never echoed. Generate them with `openssl rand -hex 24`: a
-- quote, a backslash or a space would break the \set line:
--   { printf "\\set pages_migration_password '%s'\n" "$PAGES_MIGRATION_PASSWORD"
--     printf "\\set pages_runtime_password '%s'\n" "$PAGES_RUNTIME_PASSWORD"
--     cat pages-roles.sql
--   } | kubectl -n "$NS" exec -i remote-postgres-0 -- \
--     sh -ec 'psql -X -q -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1'

\set ON_ERROR_STOP on
select (length(:'pages_migration_password') >= 16 and length(:'pages_runtime_password') >= 16) as passwords_ok \gset
\if :passwords_ok
\else
  do $$ begin raise exception 'pages roles: both passwords need at least 16 characters'; end $$;
\endif

begin;
do $$
begin
  if current_database() <> 'remote' then
    raise exception 'pages roles: connect to database remote, not %', current_database();
  end if;
  if not (select rolsuper from pg_roles where rolname = current_user) then
    raise exception 'pages roles: run this file as a superuser';
  end if;
end
$$;

select format('create role %I login nosuperuser nocreatedb nocreaterole noreplication nobypassrls', wanted.rolname)
  from (values ('pages_migration'), ('pages_runtime')) as wanted (rolname)
 where not exists (select 1 from pg_roles where rolname = wanted.rolname)
\gexec
alter role pages_migration with password :'pages_migration_password';
alter role pages_runtime with password :'pages_runtime_password';

grant connect on database remote to pages_migration, pages_runtime;
grant create on database remote to pages_migration;
-- The schemas do not exist yet, and the copy carries no grant: these defaults
-- give pages_runtime its rights when pages_migration creates the objects.
alter default privileges for role pages_migration grant usage on schemas to pages_runtime;
alter default privileges for role pages_migration grant select, insert, update, delete on tables to pages_runtime;
alter default privileges for role pages_migration grant usage, select on sequences to pages_runtime;

do $$
declare
  pages constant text[] := array['artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox'];
  remote constant text[] := array['remote', 'audit', 'cm_identity'];
  offenders text;
begin
  select string_agg(rolname, ', ') into offenders from pg_roles
   where rolname in ('pages_migration', 'pages_runtime')
     and (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls or not rolcanlogin
          or oid in (select member from pg_auth_members) or oid in (select roleid from pg_auth_members));
  if offenders is not null then
    raise exception 'pages roles: unexpected attribute or membership on %', offenders;
  end if;

  if not has_database_privilege('pages_migration', 'remote', 'CONNECT')
     or not has_database_privilege('pages_migration', 'remote', 'CREATE')
     or not has_database_privilege('pages_runtime', 'remote', 'CONNECT')
     or has_database_privilege('pages_runtime', 'remote', 'CREATE')
     or has_database_privilege('pages_migration', 'remote', 'TEMP')
     or has_database_privilege('pages_runtime', 'remote', 'TEMP') then
    raise exception 'pages roles: unexpected privilege on database remote (was bootstrap-roles.sql run first?)';
  end if;

  -- Each side is refused on the schemas of the other. Without USAGE or CREATE on
  -- a schema, no grant on an object inside it can be used.
  select string_agg(format('%s on %s', r.rolname, n.nspname), ', ' order by r.rolname, n.nspname) into offenders
    from pg_roles r cross join pg_namespace n
   where ((r.rolname in ('pages_migration', 'pages_runtime') and n.nspname = any (remote))
          or (r.rolname in ('remote_owner', 'audit_owner', 'remote_migration', 'remote_app', 'remote_audit_writer')
              and n.nspname = any (pages)))
     and (has_schema_privilege(r.oid, n.oid, 'USAGE') or has_schema_privilege(r.oid, n.oid, 'CREATE'));
  if offenders is not null then
    raise exception 'pages roles: one side may use a schema of the other: %', offenders;
  end if;

  select string_agg(n.nspname, ', ') into offenders from pg_namespace n
   where n.nspname = any (pages)
     and (n.nspowner <> 'pages_migration'::regrole
          or not has_schema_privilege('pages_runtime', n.oid, 'USAGE')
          or has_schema_privilege('pages_runtime', n.oid, 'CREATE'));
  if offenders is not null then
    raise exception 'pages roles: unexpected owner or runtime right on %', offenders;
  end if;
end
$$;
commit;

\echo 'pages roles: pages_migration and pages_runtime are in place, each side refused on the other'
