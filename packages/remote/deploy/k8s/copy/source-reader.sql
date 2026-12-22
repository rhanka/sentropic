-- Temporary read-only login `pages_copy_reader` on the old Pages database, for
-- the copy Job (direction `forward`). Run it as the superuser of the old server,
-- connected to the old Pages database: `pages_rehearsal` in preprod, `pages` in
-- production. A replay rotates the password.
--
-- Create. The password arrives on STDIN, never in argv. Generate it with
-- `openssl rand -hex 24`: a quote, a backslash or a space would break the \set line:
--   { printf "\\set reader_password '%s'\n" "$PAGES_COPY_READER_PASSWORD"; cat source-reader.sql; } \
--     | kubectl -n "$OLD_NS" exec -i postgres-0 -- sh -ec 'psql -X -q -U app -d pages_rehearsal -v ON_ERROR_STOP=1'
-- Remove, at the closing receipt, connected to the same database:
--   the same command with `-v remove=yes`, without the password line.

\set ON_ERROR_STOP on
\if :{?remove}
  -- DROP OWNED revokes the grants of this database, then the login goes. The
  -- login owns no object, so no data can be dropped here.
  begin;
  do $$
  begin
    if exists (select 1 from pg_shdepend where refclassid = 'pg_authid'::regclass and deptype = 'o'
                and refobjid = (select oid from pg_roles where rolname = 'pages_copy_reader')) then
      raise exception 'pages_copy_reader owns objects: nothing was removed';
    end if;
  end
  $$;
  drop owned by pages_copy_reader;
  drop role pages_copy_reader;
  commit;
  \echo 'source reader: removed'
\else
  select length(:'reader_password') >= 16 as password_ok \gset
  \if :password_ok
  \else
    do $$ begin raise exception 'source reader: the password needs at least 16 characters'; end $$;
  \endif
  begin;
  select 'create role pages_copy_reader login nosuperuser nocreatedb nocreaterole noreplication nobypassrls'
   where not exists (select 1 from pg_roles where rolname = 'pages_copy_reader')
  \gexec
  alter role pages_copy_reader with password :'reader_password';
  alter role pages_copy_reader set default_transaction_read_only = on;
  select format('grant connect on database %I to pages_copy_reader', current_database()) \gexec
  -- Fails if one of the five schemas is missing: then this is not the database of Pages.
  grant usage on schema artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox to pages_copy_reader;
  grant select on all tables in schema artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox to pages_copy_reader;
  grant select on all sequences in schema artifacts, artifact_host, pages_app, cluster_mesh, cluster_mesh_outbox to pages_copy_reader;

  -- TEMP is not checked: PostgreSQL gives it to every login, and taking it away would
  -- change the live database.
  do $$
  declare
    offenders text;
  begin
    if exists (select 1 from pg_roles r where r.rolname = 'pages_copy_reader'
                and (r.rolsuper or r.rolcreaterole or r.rolcreatedb or r.rolreplication or r.rolbypassrls
                     or r.oid in (select member from pg_auth_members)))
       or has_database_privilege('pages_copy_reader', current_database(), 'CREATE') then
      raise exception 'source reader: pages_copy_reader holds more than reading';
    end if;
    select string_agg(c.oid::regclass::text, ', ') into offenders
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
       and has_table_privilege('pages_copy_reader', c.oid, 'INSERT, UPDATE, DELETE, TRUNCATE');
    if offenders is not null then
      raise exception 'source reader: pages_copy_reader may write %', offenders;
    end if;
    -- Not a refusal: the right comes from PUBLIC, on a live database.
    select string_agg(c.oid::regclass::text, ', ') into offenders
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname !~ '^pg_'
       and n.nspname not in ('information_schema', 'artifacts', 'artifact_host', 'pages_app', 'cluster_mesh', 'cluster_mesh_outbox')
       and has_schema_privilege('pages_copy_reader', n.oid, 'USAGE') and has_table_privilege('pages_copy_reader', c.oid, 'SELECT');
    if offenders is not null then
      raise warning 'source reader: pages_copy_reader also reads, through PUBLIC, %', offenders;
    end if;
  end
  $$;
  commit;
  \echo 'source reader: pages_copy_reader reads the five Pages schemas and writes nothing'
\endif
