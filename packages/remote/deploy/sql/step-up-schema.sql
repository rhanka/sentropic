-- Remote Monday Option B state: single-use step-up JTI store, durable latch
-- control state and broker-generation fencing (schema, ownership, restricted
-- functions and least-privilege grants).
--
-- Applied by a NON-application owner role (migration Job), never by remote_app.
-- The file may run BEFORE the login roles exist, so every statement naming one
-- of them is guarded. Idempotent: safe to replay on an existing database.

begin;

-- Owning role never logs in.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'remote_owner') then
    create role remote_owner nologin;
  end if;
end
$$;

create schema if not exists remote authorization remote_owner;

-- Single-use step-up JTI table (S1 / SAT-01).
create table if not exists remote.step_up_jti (
  jti uuid primary key,
  site_session_id text,
  user_id text,
  purpose text,
  target_id text,
  binding_kind text check (binding_kind is null or binding_kind in ('connection', 'pop-jkt')),
  binding_value text,
  consumed_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create index if not exists step_up_jti_expires_at_idx
  on remote.step_up_jti (expires_at);

-- Durable control state (MONDAY §4.3.8 / §4.3.9): one row of independent
-- latches plus monotonic state and broker generations. The effective state is
-- `active` only when no latch is set. The table shape is the authority document's
-- and must not grow state columns: transitions are statement shapes, not
-- states. The single exception is `reconcile_lock` below, which carries no
-- state at all — no statement reads or writes it — and exists only to carry
-- the UPDATE privilege that a row-locking clause on this table requires.
create table if not exists remote.v1_control_state (
  singleton_id boolean primary key default true check (singleton_id),
  killed boolean not null default false,
  quarantined boolean not null default false,
  recovery_required boolean not null default false,
  overlap_observed boolean not null default false,
  revoked_node_fingerprints text[] not null default '{}',
  state_generation bigint not null default 0,
  broker_generation bigint not null default 0,
  fenced_through_generation bigint not null default 0,
  boot_id text,
  run_state text not null default 'clean' check (run_state in ('running', 'clean')),
  heartbeat_at timestamptz,
  updated_at timestamptz not null default now(),
  -- §4.3.5 lock column: semantically inert. Every row-locking clause (FOR
  -- UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY SHARE) requires the UPDATE
  -- privilege on at least one column of each table so selected, so the
  -- reconciler's row lock on the control row is carried by a column-scoped
  -- grant on this one column instead of a table-level UPDATE grant. The CHECK
  -- pins it to 0: no statement ever writes it, and now no statement can.
  reconcile_lock smallint not null default 0,
  -- Named exactly as the corrective migration below adds them, so a fresh
  -- install and an r3 upgrade end with the same constraint names (and the
  -- migration's not-exists guards skip them instead of duplicating them).
  constraint v1_control_state_state_generation_check check (state_generation >= 0),
  constraint v1_control_state_broker_generation_check check (broker_generation >= 0),
  constraint v1_control_state_fenced_through_generation_check check (fenced_through_generation >= 0),
  constraint v1_control_state_fenced_through_le_broker_check check (fenced_through_generation <= broker_generation),
  constraint v1_control_state_reconcile_lock_check check (reconcile_lock = 0)
);

-- The r2 single-enum shape is gone. Dropped before the singleton row is
-- inserted so a replay of this file never depends on the old columns.
alter table remote.v1_control_state drop column if exists state;
alter table remote.v1_control_state drop column if exists reason;
alter table remote.v1_control_state drop column if exists simultaneous_custody_confirmed;

-- r4 corrective migration (MONDAY §4.3.8 / §4.3.9): the durable fencing
-- watermark. Additive only — an r3 schema that already ran keeps its rows and
-- its defaults; existing rows must not be reset.
alter table remote.v1_control_state
  add column if not exists fenced_through_generation bigint not null default 0;

-- §4.3.5 lock column, added idempotently so an existing install gets it too.
-- Semantically inert: no statement reads or writes it (the CHECK added below
-- pins it to 0); it exists only so the audit owner can hold the column-scoped
-- UPDATE grant that the reconciler's FOR UPDATE on this row requires (see the
-- grant and the guard below).
alter table remote.v1_control_state
  add column if not exists reconcile_lock smallint not null default 0;

-- Display metadata only. Neither eligibility nor the generation fence reads
-- this value. A heartbeat, permit or clean restart must not redate a stop.
alter table remote.v1_control_state
  add column if not exists last_stop jsonb;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'remote.v1_control_state'::regclass and conname = 'v1_control_state_state_generation_check') then
    alter table remote.v1_control_state add constraint v1_control_state_state_generation_check check (state_generation >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'remote.v1_control_state'::regclass and conname = 'v1_control_state_broker_generation_check') then
    alter table remote.v1_control_state add constraint v1_control_state_broker_generation_check check (broker_generation >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'remote.v1_control_state'::regclass and conname = 'v1_control_state_fenced_through_generation_check') then
    alter table remote.v1_control_state add constraint v1_control_state_fenced_through_generation_check check (fenced_through_generation >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conrelid = 'remote.v1_control_state'::regclass and conname = 'v1_control_state_fenced_through_le_broker_check') then
    alter table remote.v1_control_state add constraint v1_control_state_fenced_through_le_broker_check check (fenced_through_generation <= broker_generation);
  end if;
  -- The lock column is pinned to its inert value on existing installs too.
  if not exists (select 1 from pg_constraint where conrelid = 'remote.v1_control_state'::regclass and conname = 'v1_control_state_reconcile_lock_check') then
    alter table remote.v1_control_state add constraint v1_control_state_reconcile_lock_check check (reconcile_lock = 0);
  end if;
end
$$;

-- Exactly one control row. Column defaults already carry the initial values.
insert into remote.v1_control_state (singleton_id)
values (true)
on conflict (singleton_id) do nothing;

alter table remote.step_up_jti owner to remote_owner;
alter table remote.v1_control_state owner to remote_owner;
alter schema remote owner to remote_owner;

-- Retired rows are deleted by this function, never by a table privilege
-- (§3.5 D4: a table-level DELETE cannot be limited to expired rows). The
-- predicate is fixed here: one hour of grace keeps a recently expired
-- single-use proof readable long enough to explain a refusal.
create or replace function remote.remote_purge_expired_stepup_jtis()
returns integer
language sql
security definer
set search_path = pg_catalog, pg_temp
as $$
  with purged as (
    delete from remote.step_up_jti
    where expires_at < now() - interval '1 hour'
    returning 1
  )
  select count(*)::integer from purged
$$;

alter function remote.remote_purge_expired_stepup_jtis() owner to remote_owner;

-- A SECURITY DEFINER function is PUBLIC-executable by default and would run
-- with the owner's privileges for any role. Strip that before granting.
revoke all on function remote.remote_purge_expired_stepup_jtis() from public;

-- Strip PUBLIC inheritance first.
revoke all on schema remote from public;
revoke all on remote.step_up_jti from public;
revoke all on remote.v1_control_state from public;

-- Least-privilege grants for remote_app. No DELETE on step_up_jti: the purge
-- function above is the only deletion path the application role holds. Schema
-- USAGE stays even though the schema owner changes later in this file: USAGE is
-- an object grant, so it survives the ALTER SCHEMA ... OWNER TO.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    grant usage on schema remote to remote_app;
    grant select, insert on remote.step_up_jti to remote_app;
    -- §3.5 D4 r4: remote_app holds SELECT, UPDATE on the seeded singleton
    -- control row and nothing else — no INSERT (the seed is the migration's)
    -- and no DELETE.
    grant select, update on remote.v1_control_state to remote_app;
    grant execute on function remote.remote_purge_expired_stepup_jtis() to remote_app;
  end if;
  -- The SECURITY DEFINER reconciliation function (audit schema) reads the
  -- control row to validate its caller and obtain the fencing watermark; it
  -- needs schema USAGE on `remote` and SELECT on the control row. Its guard
  -- read is FOR UPDATE, and every row-locking clause requires UPDATE on at
  -- least one column of the table, so the owner additionally gets UPDATE on
  -- exactly one dedicated, semantically inert lock column — never a
  -- table-level UPDATE. Granted here when audit_owner already exists;
  -- audit-schema.sql holds the mirrored grant for the opposite apply order.
  if exists (select 1 from pg_roles where rolname = 'audit_owner') then
    grant usage on schema remote to audit_owner;
    -- Clean table ACL on replay, then exactly the read plus the one lock
    -- column.
    revoke all on remote.v1_control_state from audit_owner;
    grant select on remote.v1_control_state to audit_owner;
    grant update (reconcile_lock) on remote.v1_control_state to audit_owner;
  end if;
end
$$;

-- Replay safety: an earlier revision of this file granted the table-level
-- DELETE (and control-state INSERT/DELETE), so drop them unconditionally
-- rather than rely on the grants above.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    revoke delete on remote.step_up_jti from remote_app;
    revoke insert, delete on remote.v1_control_state from remote_app;
  end if;
end
$$;

-- The append-only audit writer holds zero privileges on schema remote.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
    revoke all on schema remote from remote_audit_writer;
    revoke all on remote.step_up_jti from remote_audit_writer;
    revoke all on remote.v1_control_state from remote_audit_writer;
    revoke all on function remote.remote_purge_expired_stepup_jtis() from remote_audit_writer;
  end if;
end
$$;

-- Self-verification guard: fail closed if any unexpected privilege exists.
do $$
declare
  platform_roles text[] := '{}';
  jti_privileges text[] := array['SELECT', 'INSERT'];
  ctl_privileges text[] := array['SELECT', 'UPDATE'];
  leaking record;
begin
  for leaking in
    select privilege_type as privilege, 'remote.step_up_jti' as object
    from information_schema.role_table_grants
    where table_schema = 'remote' and table_name = 'step_up_jti'
      and grantee = 'remote_app'
      and privilege_type <> all (jti_privileges)
    union all
    select privilege_type as privilege, 'remote.v1_control_state' as object
    from information_schema.role_table_grants
    where table_schema = 'remote' and table_name = 'v1_control_state'
      and grantee = 'remote_app'
      and privilege_type <> all (ctl_privileges)
    union all
    select 'GRANT OPTION' as privilege, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name in ('step_up_jti', 'v1_control_state')
      and grantee = 'remote_app'
      and is_grantable = 'YES'
  loop
    raise exception 'unexpected privilege % on % for remote_app', leaking.privilege, leaking.object;
  end loop;

  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and acl.privilege_type = 'CREATE'
      and coalesce(roles.rolname, 'PUBLIC') <> 'remote_owner'
  loop
    raise exception 'unexpected schema CREATE on remote for %', leaking.grantee;
  end loop;

  -- Schema USAGE with the grant option on `remote` would let a grantee re-grant
  -- access to the namespace: only its owner holds it. pg_namespace.nspacl is
  -- inspected directly because information_schema.role_usage_grants reports
  -- the privilege but not its grant option.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and acl.privilege_type = 'USAGE'
      and acl.is_grantable
      and coalesce(roles.rolname, 'PUBLIC') <> 'remote_owner'
  loop
    raise exception 'unexpected schema USAGE grant option on remote for %', leaking.grantee;
  end loop;

  -- Functions are not tables: their EXECUTE grant lives in the routine ACL.
  -- Only remote_app may execute the purge. The ACL is read directly, so the
  -- IMPLICIT owner grant (see the routine_acls note in audit-schema.sql) is
  -- skipped: an ALTER FUNCTION ... OWNER TO materializes the role as a grantee,
  -- and comparing it to the role name would be the wrong test.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_proc procedures
    join pg_namespace namespaces on namespaces.oid = procedures.pronamespace
    cross join lateral aclexplode(procedures.proacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote'
      and procedures.proname = 'remote_purge_expired_stepup_jtis'
      and acl.grantee <> procedures.proowner
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['remote_app'] || platform_roles)
  loop
    raise exception 'unexpected function EXECUTE on remote.remote_purge_expired_stepup_jtis for %', leaking.grantee;
  end loop;

  for leaking in
    select distinct grantee, table_schema || '.' || table_name as object
    from information_schema.role_table_grants
    where table_schema = 'remote'
      and table_name in ('step_up_jti', 'v1_control_state')
      and grantee <> all (array['remote_owner', 'remote_app'] || platform_roles)
      -- audit_owner holds exactly one table-level SELECT on the control row:
      -- the SECURITY DEFINER reconciler reads the caller guard and the fencing
      -- watermark from it. Its one column-level UPDATE grant on the inert
      -- `reconcile_lock` is checked by the dedicated column loop below.
      -- Anything more is a leak.
      and not (grantee = 'audit_owner' and table_name = 'v1_control_state' and privilege_type = 'SELECT')
    union all
    select distinct grantee, 'schema remote' as object
    from information_schema.role_usage_grants
    where object_schema = 'remote' and object_type = 'SCHEMA'
      and grantee <> all (array['remote_owner', 'remote_app'] || platform_roles)
      -- MINOR-8: audit_owner holds exactly schema USAGE on remote (granted
      -- above when it already exists) so the SECURITY DEFINER reconciler can
      -- read the caller guard and the fencing watermark — symmetric to its
      -- single table SELECT exemption above. Anything more is a leak.
      and not (grantee = 'audit_owner' and privilege_type = 'USAGE')
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;

  -- audit_owner may hold only that one table-level SELECT, never more.
  for leaking in
    select distinct privilege_type, table_name
    from information_schema.role_table_grants
    where table_schema = 'remote' and grantee = 'audit_owner'
      and not (table_name = 'v1_control_state' and privilege_type = 'SELECT')
  loop
    raise exception 'unexpected privilege % on remote.% for audit_owner', leaking.privilege_type, leaking.table_name;
  end loop;

  -- Column-level ACLs of the control row are checked separately: table-level
  -- grants live in pg_class.relacl, column grants in pg_attribute.attacl, and
  -- information_schema.role_table_grants only sees the former. audit_owner may
  -- hold UPDATE on exactly one column — the inert lock column
  -- `reconcile_lock`, which the SECURITY DEFINER reconciler's FOR UPDATE
  -- requires — without grant option, and no privilege on any other column,
  -- for any grantee.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee,
           attrs.attname as column_name, acl.privilege_type as privilege
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and tables.relname = 'v1_control_state'
      and tables.relkind = 'r'
      and not (coalesce(roles.rolname, 'PUBLIC') = 'audit_owner'
               and attrs.attname = 'reconcile_lock'
               and acl.privilege_type = 'UPDATE'
               and not acl.is_grantable)
  loop
    raise exception 'unexpected column privilege % on remote.v1_control_state.% for %',
      leaking.privilege, leaking.column_name, leaking.grantee;
  end loop;

  -- Column-level ACLs of the step-up JTI table are policed the same way:
  -- table-level grants live in pg_class.relacl, column grants in
  -- pg_attribute.attacl, and information_schema.role_table_grants only sees
  -- the former. An unauthorized column grant — for example UPDATE on
  -- expires_at for remote_app — would let the application role extend a
  -- single-use proof's lifetime while every table-level loop stays green.
  -- No grantee holds any column privilege on this table.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee,
           attrs.attname as column_name, acl.privilege_type as privilege
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'remote' and tables.relname = 'step_up_jti'
      and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') <> 'remote_owner'
  loop
    raise exception 'unexpected column privilege % on remote.step_up_jti.% for %',
      leaking.privilege, leaking.column_name, leaking.grantee;
  end loop;

  -- Fail closed if the lock-column grant is missing while the role exists:
  -- without it the reconciler's FOR UPDATE on the control row raises 42501.
  if exists (select 1 from pg_roles where rolname = 'audit_owner')
     and not exists (
      select 1
      from pg_class tables
      join pg_namespace namespaces on namespaces.oid = tables.relnamespace
      join pg_attribute attrs on attrs.attrelid = tables.oid
      cross join lateral aclexplode(attrs.attacl) acl
      where namespaces.nspname = 'remote' and tables.relname = 'v1_control_state'
        and attrs.attname = 'reconcile_lock' and acl.privilege_type = 'UPDATE'
        and acl.grantee = (select oid from pg_roles where rolname = 'audit_owner')
    ) then
    raise exception 'audit_owner lacks UPDATE on remote.v1_control_state.reconcile_lock';
  end if;
end
$$;

commit;
