-- Durable site-session logout revocations: the `@sentropic/auth-hono`
-- 0.19.8 packaged schema (`assets/storage/postgres/`
-- `001-site-session-revocations.sql`: one row per revoked site session,
-- keyed by `site_session_id`, retained through the cookie's absolute
-- expiry), adapted to this tree's ownership and grant discipline.
--
-- Applied by the migration Job after `step-up-schema.sql` (which owns the
-- `remote` schema and the `remote_owner` role) and before any application
-- pod serves auth traffic. Idempotent: safe to replay on an existing
-- database. Every statement naming a login role is guarded, so the file
-- may also run before those roles exist.

begin;

create table if not exists remote.site_session_revocations (
  site_session_id text primary key,
  expires_at_ms bigint not null
);

create index if not exists site_session_revocations_expiry_idx
  on remote.site_session_revocations (expires_at_ms);

alter table remote.site_session_revocations owner to remote_owner;

-- Retired revocations are deleted by this function, never by a table
-- privilege — the same posture as `remote_purge_expired_stepup_jtis`
-- (§3.5 D4: a table-level DELETE cannot be limited to expired rows): the
-- application role holds no DELETE on the table, and only the owner can
-- remove rows, solely through this predicate. The caller supplies the
-- cutoff (its clock minus the configured clock-skew bound, exactly as
-- the auth-hono adapter computes it); the clamp to the database clock
-- keeps a caller with a fast clock from deleting rows within Remote's
-- five-second reader skew budget.
create or replace function remote.remote_purge_expired_session_revocations(p_cutoff_ms bigint)
returns integer
language sql
strict
security definer
set search_path = pg_catalog, pg_temp
as $$
  with purged as (
    delete from remote.site_session_revocations
    where expires_at_ms <= least(p_cutoff_ms, floor(extract(epoch from now()) * 1000)::bigint - 5000)
    returning 1
  )
  select count(*)::integer from purged
$$;

alter function remote.remote_purge_expired_session_revocations(bigint) owner to remote_owner;

-- A SECURITY DEFINER function is PUBLIC-executable by default and would
-- run with the owner's privileges for any role. Strip that before
-- granting, and strip PUBLIC inheritance on the table.
revoke all on function remote.remote_purge_expired_session_revocations(bigint) from public;
revoke all on remote.site_session_revocations from public;

-- Least-privilege grants for remote_app: SELECT, INSERT, UPDATE (the
-- adapter's idempotent upsert) and EXECUTE on the purge function — no
-- DELETE, no TRUNCATE. The ACL is rebuilt on replay so a stray earlier
-- grant cannot survive. There is no separate purge LOGIN role in this
-- deployment: the owning role `remote_owner` is the purge role, reached
-- only through the function above.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    revoke all on remote.site_session_revocations from remote_app;
    revoke all on function remote.remote_purge_expired_session_revocations(bigint) from remote_app;
    grant select, insert, update on remote.site_session_revocations to remote_app;
    grant execute on function remote.remote_purge_expired_session_revocations(bigint) to remote_app;
  end if;
end
$$;

-- The append-only audit writer holds zero privileges on revocations.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
    revoke all on remote.site_session_revocations from remote_audit_writer;
    revoke all on function remote.remote_purge_expired_session_revocations(bigint) from remote_audit_writer;
  end if;
end
$$;

-- Self-verification guard: fail closed if any unexpected privilege
-- exists on the table or the purge function.
do $$
declare
  platform_roles text[] := '{}';
  app_privileges text[] := array['SELECT', 'INSERT', 'UPDATE'];
  leaking record;
begin
  for leaking in
    select privilege_type as privilege, 'remote.site_session_revocations' as object
    from information_schema.role_table_grants
    where table_schema = 'remote' and table_name = 'site_session_revocations'
      and grantee = 'remote_app'
      and privilege_type <> all (app_privileges)
    union all
    select 'GRANT OPTION' as privilege, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name = 'site_session_revocations'
      and grantee = 'remote_app'
      and is_grantable = 'YES'
  loop
    raise exception 'unexpected privilege % on % for remote_app', leaking.privilege, leaking.object;
  end loop;

  for leaking in
    select distinct grantee, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name = 'site_session_revocations'
      and grantee <> all (array['remote_owner', 'remote_app'] || platform_roles)
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;

  -- Functions are not tables: their EXECUTE grant lives in the routine
  -- ACL. Only remote_app may execute the purge; the implicit owner grant
  -- is skipped by comparing against the routine owner.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_proc procedures
    join pg_namespace namespaces on namespaces.oid = procedures.pronamespace
    cross join lateral aclexplode(procedures.proacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote'
      and procedures.proname = 'remote_purge_expired_session_revocations'
      and acl.grantee <> procedures.proowner
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['remote_app'] || platform_roles)
  loop
    raise exception 'unexpected function EXECUTE on remote.remote_purge_expired_session_revocations for %', leaking.grantee;
  end loop;

  -- Column-level ACLs are policed the same way as the step-up table: no
  -- grantee holds any column privilege on this table.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee,
           attrs.attname as column_name, acl.privilege_type as privilege
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and tables.relname = 'site_session_revocations'
      and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') <> 'remote_owner'
  loop
    raise exception 'unexpected column privilege % on remote.site_session_revocations.% for %',
      leaking.privilege, leaking.column_name, leaking.grantee;
  end loop;
end
$$;

commit;
