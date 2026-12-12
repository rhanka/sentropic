-- Remote append-only audit trail: schema, ownership and grants.
--
-- INTERIM PATH. This reviewed SQL file is applied by a NON-application owner
-- role (a migration Job run by the platform), never by the Remote app. The
-- target state is the sentbase-cloudnative role/grant declaration; this file is
-- the stopgap until those roles and grants are declared there.
--
-- Ordering inside this file matters: PUBLIC loses every privilege first, the
-- writer is granted only what it needs, and the application role is granted
-- nothing. The file is idempotent: it can be replayed on an existing database.

begin;

-- The owning role never logs in.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'audit_owner') then
    create role audit_owner nologin;
  end if;
end
$$;

-- Schema and table are owned by audit_owner, not by the applying role.
create schema if not exists audit authorization audit_owner;

create table if not exists audit.events (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  event text not null,
  count integer not null check (count > 0),
  payload jsonb not null
);

-- Write-ahead intent / outcome pairs (MONDAY §4.3.5). An intent row is committed
-- before a mutating frame is forwarded; its outcome row carries the same `op_id`
-- with phase `outcome`. `broker_generation` and `boot_id` fence reconciliation:
-- an intent from an earlier generation is orphaned by definition.
alter table audit.events add column if not exists op_id text;
alter table audit.events add column if not exists phase text;
alter table audit.events add column if not exists broker_generation bigint;
alter table audit.events add column if not exists boot_id text;

-- Constraint `if not exists` syntax.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'audit.events'::regclass
      and conname = 'events_phase_check'
  ) then
    alter table audit.events
      add constraint events_phase_check check (phase is null or phase in ('intent', 'outcome'));
  end if;
end
$$;

-- A unique (op_id, phase) makes reconciliation idempotent: a second run
-- conflicts instead of appending a duplicate outcome. The partial predicate keeps
-- legacy rows without an `op_id` unconstrained.
create unique index if not exists events_op_id_phase_key
  on audit.events (op_id, phase)
  where op_id is not null;

-- Reconciliation lookup: orphan intents are found by phase.
create index if not exists events_phase_occurred_at_idx
  on audit.events (phase, occurred_at)
  where phase = 'intent';

alter table audit.events owner to audit_owner;
alter schema audit owner to audit_owner;

-- The identity sequence follows the table and belongs to the owner role.
do $$
declare
  sequence_name text;
begin
  select pg_get_serial_sequence('audit.events', 'id') into sequence_name;
  if sequence_name is not null then
    execute format('alter sequence %s owner to audit_owner', sequence_name);
  end if;
end
$$;

-- Nothing is inherited from PUBLIC.
revoke all on schema audit from public;
revoke all on audit.events from public;
revoke all on all sequences in schema audit from public;

-- Reconciliation without replay (MONDAY r4 §4.3.5 M6 / SAT-18). A committed
-- intent does not guarantee a recorded outcome: the broker or PostgreSQL may
-- fail between the intent commit and the outcome append. This function appends
-- the missing outcome rows and does nothing else.
--
-- r4 M6 — prior generations only, never age-based: the reconciler finalizes an
-- unmatched intent only when the caller is the current claimed generation and
-- boot identity, the intent belongs to a strictly earlier generation, and that
-- generation is covered by the durable `fenced_through_generation` watermark
-- read from the control row (never from a caller-supplied watermark). There is
-- no "older than 10 s" condition: a legitimate current-generation operation may
-- stay pending indefinitely.
--
-- The obsolete one-argument overload is removed, including any remaining
-- grants; the two-argument signature below is the only one.
drop function if exists audit.reconcile_unmatched_intents(bigint);

-- Insert-only: no UPDATE, no DELETE, no dynamic SQL. Idempotent twice over: the
-- `not exists` clause skips an intent that already holds an outcome, and the
-- unique (op_id, phase) index rejects a race with a live writer. `ON CONFLICT DO
-- NOTHING` turns that race into zero rows instead of an error.
--
-- Exactly one uncertain outcome per orphan holds structurally, even with two
-- passes running concurrently on two connections: passes serialize on the
-- control row's row lock (the guard read below is FOR UPDATE, held until the
-- pass's transaction commits), so the second pass re-reads the trail only
-- after the first has committed; and even without that lock the unique
-- (op_id, phase) index plus `ON CONFLICT DO NOTHING` make the second append of
-- the same (op_id, 'outcome') a no-op, so the constraint itself is the
-- exactly-once guarantee.
--
-- Only a `phase = 'intent'` row can be orphaned. A `phase = 'outcome'` row
-- without an intent is the writer's problem, not this function's.
--
-- Bounded batches (MINOR-6). One unbounded INSERT over the whole orphan backlog
-- has no ceiling: a large crash backlog can run past the 5 s statement timeout
-- on every pass, so the function fails as a unit and reconciles nothing, silently
-- (the caller answers 0). The pass therefore appends at most
-- `v_batch_size` rows per statement, at most `v_max_batches` statements, and
-- gives up cleanly once it has spent `v_budget` of wall clock. Each batch
-- returns the rows it appended, so the loop always makes progress and never
-- re-reads an intent it already answered; whatever is left is reconciled by the
-- next pass. The caller gets the number of rows this pass appended, which may be
-- lower than the backlog — that is the bound, not a partial failure.
--
-- Timeouts, stated precisely: `lock_timeout = '5s'` bounds only lock waits —
-- today the FOR UPDATE wait on the control row — and is NOT a deadline for the
-- pass or its transaction. The wall-clock `v_budget` below bounds the batch
-- loop between statements. The `set statement_timeout = '5s'` on this function
-- CANNOT bound the outer `select audit.reconcile_unmatched_intents(...)`
-- statement: PostgreSQL fixes a statement's deadline when the statement
-- starts, so a SET inside PL/pgSQL only affects later statements, never the
-- already-running caller. The server-side bound on the outer statement is set
-- by the caller itself: src/audit/reconciler.ts opens the pass's transaction
-- and issues `set local statement_timeout = <ms>` BEFORE the reconciliation
-- query, so a stalled pass is cancelled by the server with 57014. There is no
-- whole-transaction deadline: a pass that cannot take the row lock within
-- lock_timeout raises (55P03), and the server caller logs a fixed label,
-- answers 0 and retries on its next 30 s tick.
create or replace function audit.reconcile_unmatched_intents(p_current_generation bigint, p_boot_id text)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
set lock_timeout = '5s'
set statement_timeout = '5s'
as $$
declare
  -- Rows appended per statement. Each batch is one INSERT, so the statement
  -- timeout applies to a bounded row count instead of an unbounded backlog.
  v_batch_size constant integer := 100;
  -- Statements per pass: 20 * 100 = 2000 rows, leaving margin for the guard and
  -- the index work inside the 5 s statement timeout.
  v_max_batches constant integer := 20;
  -- Wall-clock budget for the whole pass, below the statement timeout so a slow
  -- batch stops the loop instead of being cancelled by PostgreSQL. The first
  -- batch always runs, so a pass never ends without doing its share.
  v_budget constant interval := interval '4 seconds';
  v_started timestamptz;
  v_fenced_through bigint;
  v_count integer := 0;
  v_batch integer;
  v_batches integer := 0;
begin
  v_started := clock_timestamp();
  -- Reconciliation barrier guard (MONDAY r4 §4.3.5/§4.3.9; stepup §R4 item 18):
  -- run_state = 'running' AND broker_generation = p_current_generation AND
  -- boot_id = p_boot_id AND fenced_through_generation >= p_current_generation - 1.
  --
  -- §4.3.5 (normative): the singleton control row is read FOR UPDATE. Every
  -- row-locking clause (FOR UPDATE, FOR NO KEY UPDATE, FOR SHARE, FOR KEY
  -- SHARE) requires the UPDATE privilege on at least one column of each table
  -- so selected, so the least-privilege grant gives this function's owner UPDATE
  -- on exactly one dedicated, semantically inert column of the control row
  -- (`reconcile_lock`, step-up-schema.sql) plus SELECT on the table; with
  -- table-level SELECT only, the locking clause would fail here with 42501.
  -- The function never writes any column — the lock itself modifies nothing.
  --
  -- The row lock is taken at this read and held until the pass's transaction
  -- commits. It therefore serializes passes: the second pass waits here,
  -- bounded by lock_timeout, until the first pass has committed, and then
  -- re-reads a control row and a trail that already include the first pass's
  -- appends. It also blocks a concurrent generation claim — the claim UPDATEs
  -- this very row — until the pass commits, so a later generation cannot claim
  -- ownership while an earlier generation's pass can still append outcomes.
  -- Under READ COMMITTED the guard additionally re-evaluates against the newest
  -- committed row version once a concurrent claim commits, so a superseded
  -- caller is rejected instead of appending.
  --
  -- Guard and watermark are read in ONE statement, so under READ COMMITTED (the
  -- cluster default; nothing here changes the isolation level) that statement's
  -- snapshot ties them to the same committed row version: the pass cannot
  -- validate its caller against one version of the control row and fence
  -- against another. The watermark is then cached in v_fenced_through and the
  -- control row is never read again in this pass, so no concurrent commit can
  -- move the watermark under the pass — all batches of the pass fence against
  -- exactly one committed watermark value. That value is a durable fence by
  -- construction: the only production writer of fenced_through_generation is the
  -- barrier-completed broker's greatest() advance to its own generation minus
  -- one (src/server/broker-generation.ts, brokerAdvanceWatermarkSql, issued only
  -- after the 7 s predecessor barrier and only while its generation, boot id
  -- and run_state still match), so any value the pass reads was durably fenced
  -- before the pass's read statement began; a later advance only extends
  -- coverage for later passes and is invisible to the cached read.
  select fenced_through_generation into v_fenced_through
  from remote.v1_control_state
  where singleton_id = true
    and run_state = 'running'
    and broker_generation = p_current_generation
    and boot_id = p_boot_id
    and fenced_through_generation >= p_current_generation - 1
  for update;
  if not found then
    raise exception 'reconciliation caller rejected: generation or boot identity mismatch';
  end if;

  -- One bounded batch per iteration. The predicate is re-evaluated every time,
  -- so the rows the previous batch appended drop out of the candidate set and
  -- the loop converges.
  loop
    exit when v_batches >= v_max_batches;
    exit when v_batches > 0
      and clock_timestamp() - v_started > v_budget;

    with orphans as (
      select intents.op_id, intents.broker_generation, intents.boot_id, intents.event
      from audit.events intents
      where intents.phase = 'intent'
        and intents.op_id is not null
        and intents.broker_generation is not null
        and intents.broker_generation < p_current_generation
        and intents.broker_generation <= v_fenced_through
        and not exists (
          select 1 from audit.events outcomes
          where outcomes.op_id = intents.op_id
            and outcomes.phase = 'outcome'
        )
      limit v_batch_size
    ),
    inserted as (
      insert into audit.events (event, count, payload, op_id, phase, broker_generation, boot_id)
      select
        'operation-outcome',
        1,
        jsonb_build_object(
          'opId', orphans.op_id,
          'operation', orphans.event,
          'outcome', 'uncertain',
          'reason', 'reconciled-no-outcome',
          -- MINOR-3 (§4.3.8): generations are canonical decimal strings, never
          -- JSON numbers, in durable audit metadata.
          'brokerGeneration', orphans.broker_generation::text,
          'bootId', orphans.boot_id
        ),
        orphans.op_id,
        'outcome',
        orphans.broker_generation,
        orphans.boot_id
      from orphans
      on conflict (op_id, phase) where op_id is not null do nothing
      returning 1
    )
    select count(*)::integer into v_batch from inserted;

    v_count := v_count + v_batch;
    v_batches := v_batches + 1;
    -- A batch that appended nothing means this 100-candidate slice was
    -- answered by concurrent writers (`ON CONFLICT DO NOTHING`); more
    -- backlog may remain, so this defers the rest to the next pass rather
    -- than claiming the backlog is exhausted.
    exit when v_batch = 0;
  end loop;
  return v_count;
end
$$;

alter function audit.reconcile_unmatched_intents(bigint, text) owner to audit_owner;

-- A SECURITY DEFINER function is PUBLIC-executable by default and would run with
-- the owner's privileges for every role. Strip that before granting: no PUBLIC
-- execution, ever (§4.3.8 r4: REVOKE EXECUTE FROM PUBLIC on both maintenance
-- functions; execution goes to remote_app only).
revoke all on function audit.reconcile_unmatched_intents(bigint, text) from public;
revoke execute on function audit.reconcile_unmatched_intents(bigint, text) from public;

-- The SECURITY DEFINER body reads the control row as its owner and locks it
-- FOR UPDATE (see the function body); it needs schema USAGE on `remote`
-- (PostgreSQL checks the schema before the table) plus SELECT on the control
-- row and UPDATE on exactly one inert lock column of it (`reconcile_lock`),
-- and nothing else — never a table-level UPDATE. Membership in remote_owner is
-- forbidden on purpose: with default inheritance it would carry effective
-- UPDATE, DELETE and TRUNCATE on the control-state tables while staying
-- invisible to the direct-grant guards, so the reconciler gets exactly the
-- object grants its body needs and nothing else. The grant is mirrored here
-- (audit_owner is created above) for the apply order where the remote schema
-- already exists. step-up-schema.sql holds the mirrored grant.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_owner')
     and exists (select 1 from pg_roles where rolname = 'audit_owner')
     and to_regnamespace('remote') is not null
     and to_regclass('remote.v1_control_state') is not null then
    if pg_has_role('audit_owner', 'remote_owner', 'member') then
      raise exception 'audit_owner must not be a member of remote_owner: use the explicit control-row grants';
    end if;
    grant usage on schema remote to audit_owner;
    -- Clean table ACL on replay, then exactly the read plus the one lock
    -- column. The column-scoped UPDATE is what lets the reconciler's FOR UPDATE
    -- succeed without a table-level UPDATE grant.
    revoke all on remote.v1_control_state from audit_owner;
    grant select on remote.v1_control_state to audit_owner;
    if exists (
      select 1 from information_schema.columns
      where table_schema = 'remote' and table_name = 'v1_control_state'
        and column_name = 'reconcile_lock'
    ) then
      grant update (reconcile_lock) on remote.v1_control_state to audit_owner;
    end if;
  end if;
end
$$;

-- The writer may append and nothing else: no SELECT, UPDATE, DELETE or TRUNCATE.
-- Inserting into an identity column needs no privilege on its sequence, so the
-- writer is granted nothing beyond the schema and the table. The login role is
-- a platform precondition, not an object of this file: create it when it is
-- missing so the grants apply on a fresh cluster, and grant only if it exists.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
    create role remote_audit_writer login;
  end if;
  if exists (select 1 from pg_roles where rolname = 'remote_audit_writer') then
    grant usage on schema audit to remote_audit_writer;
    grant insert on audit.events to remote_audit_writer;
    -- No EXECUTE on the restricted reconciliation function: append-only means
    -- append-only, and the function would let the writer insert as its owner.
    revoke all on function audit.reconcile_unmatched_intents(bigint, text) from remote_audit_writer;
  end if;
end
$$;

-- The application role keeps no privilege on any object of the audit trail: it
-- reaches the restricted reconciliation function only, and PostgreSQL resolves a
-- function's schema before it checks EXECUTE, so the role needs USAGE on schema
-- audit for that call to work. USAGE on the schema grants no table privilege by
-- itself, and the revokes below stay idempotent so a replay drops any table grant
-- added by mistake. The identity sequence also loses its PUBLIC grants so this
-- role cannot use it. Every statement is guarded: the DDL may run before
-- remote_app exists.
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'remote_app') then
    revoke all on audit.events from remote_app;
    revoke all on all sequences in schema audit from remote_app;
    grant usage on schema audit to remote_app;
    grant execute on function audit.reconcile_unmatched_intents(bigint, text) to remote_app;
  end if;
end
$$;

-- The granted privileges stand alone: any other grantee is a silent back door.
-- This guard covers object, column, sequence and schema ACLs only. Role
-- attributes, role memberships, a pre-existing audit_owner definition and a
-- pre-existing audit.events shape are not converged here and stay entirely on
-- the platform side: the writer must already exist (the grants need it), the
-- owner is created NOLOGIN only if absent, and membership/attribute
-- invariants belong to the platform's role administration.
--
-- PLATFORM ALLOWLIST. The platform (sentbase) adds the backup and reader roles,
-- for example a pg_dump role needing schema USAGE and table SELECT. List such a
-- role in platform_roles below when it is introduced; do not grant it in this
-- file. The allowlist is empty today.
do $$
declare
  -- Roles the platform may grant beyond audit_owner and remote_audit_writer.
  platform_roles text[] := '{}';
  -- The only table privilege remote_audit_writer may hold.
  writer_privileges text[] := array['INSERT'];
  -- The only routine privilege remote_app may hold in schema audit: the
  -- restricted reconciliation function. Anything else is a direct-path leak.
  app_routines text[] := array['reconcile_unmatched_intents'];
  leaking record;
begin
  -- remote_audit_writer holds INSERT on audit.events and nothing else: no
  -- SELECT, UPDATE, DELETE or TRUNCATE, and no grant option.
  for leaking in
    select privilege_type as privilege
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee = 'remote_audit_writer'
      and privilege_type <> all (writer_privileges)
    union all
    select 'GRANT OPTION' as privilege
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee = 'remote_audit_writer' and is_grantable = 'YES'
    union all
    -- The writer needs no sequence privilege: an identity insert does not use
    -- the sequence through the role.
    select object_type as privilege
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SEQUENCE'
      and grantee = 'remote_audit_writer'
  loop
    raise exception 'unexpected privilege % for remote_audit_writer', leaking.privilege;
  end loop;

  -- No column privilege exists anywhere on audit.events: the DDL grants none.
  -- A column SELECT or UPDATE would defeat append-only protection while the
  -- table-level loops stay green. Column ACLs come from pg_attribute.attacl.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee,
           attrs.attname as column_name, acl.privilege_type as privilege
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and tables.relname = 'events' and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') = 'remote_audit_writer'
    union all
    select distinct coalesce(roles.rolname, 'PUBLIC'),
           attrs.attname, acl.privilege_type
    from pg_class tables
    join pg_namespace namespaces on namespaces.oid = tables.relnamespace
    join pg_attribute attrs on attrs.attrelid = tables.oid
      and attrs.attnum > 0 and not attrs.attisdropped
    cross join lateral aclexplode(attrs.attacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and tables.relname = 'events' and tables.relkind = 'r'
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['audit_owner', 'remote_audit_writer'] || platform_roles)
  loop
    raise exception 'unexpected column privilege % on audit.events.% for %',
      leaking.privilege, leaking.column_name, leaking.grantee;
  end loop;

  -- Nothing leaks on a sequence, to any grantee. The information-schema view
  -- reports USAGE but not SELECT, so both come from the ACL it derives from.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_class sequences
    join pg_namespace namespaces on namespaces.oid = sequences.relnamespace
    cross join lateral aclexplode(sequences.relacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and sequences.relkind = 'S'
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['audit_owner', 'remote_audit_writer', 'remote_app'] || platform_roles)
    union all
    select distinct coalesce(roles.rolname, 'PUBLIC')
    from pg_class sequences
    join pg_namespace namespaces on namespaces.oid = sequences.relnamespace
    cross join lateral aclexplode(sequences.relacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and sequences.relkind = 'S'
      and coalesce(roles.rolname, 'PUBLIC') = 'remote_audit_writer'
    union all
    select distinct grantee
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SEQUENCE'
      and grantee <> all (array['audit_owner', 'remote_audit_writer', 'remote_app'] || platform_roles)
  loop
    raise exception 'unexpected sequence privilege on schema audit for %', leaking.grantee;
  end loop;

  -- Schema CREATE would let a grantee add objects under audit: only its owner
  -- holds it, never the writer nor a platform role.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and acl.privilege_type = 'CREATE'
      and coalesce(roles.rolname, 'PUBLIC') <> 'audit_owner'
  loop
    raise exception 'unexpected schema CREATE on audit for %', leaking.grantee;
  end loop;

  -- Schema USAGE with the grant option would let a grantee re-grant access to
  -- the namespace: only its owner holds it, as for CREATE.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_namespace namespaces,
    lateral aclexplode(namespaces.nspacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit' and acl.privilege_type = 'USAGE'
      and acl.is_grantable
      and coalesce(roles.rolname, 'PUBLIC') <> 'audit_owner'
  loop
    raise exception 'unexpected schema USAGE grant option on audit for %', leaking.grantee;
  end loop;

  -- Any grantee beyond the declared ones is a silent back door.
  for leaking in
    select distinct grantee, 'audit.events' as object
    from information_schema.role_table_grants
    where table_schema = 'audit' and table_name = 'events'
      and grantee <> all (array['audit_owner', 'remote_audit_writer', 'remote_app'] || platform_roles)
    union all
    select distinct grantee, 'schema audit' as object
    from information_schema.role_usage_grants
    where object_schema = 'audit' and object_type = 'SCHEMA'
      and grantee <> all (array['audit_owner', 'remote_audit_writer', 'remote_app'] || platform_roles)
  loop
    raise exception 'unexpected privilege on % for %', leaking.object, leaking.grantee;
  end loop;

  -- A SECURITY DEFINER function runs with its owner's privileges. Only
  -- remote_app may hold EXECUTE on the reconciliation function: the writer must
  -- not, and neither must PUBLIC or any other role.
  --
  -- ROUTINE ACL NOTE. Unlike information_schema.role_table_grants, which hides
  -- the owner's implicit self-grant, pg_proc.proacl materializes the owner as a
  -- grantee whose EXECUTE is the implicit ownership privilege re-stamped by
  -- ALTER FUNCTION ... OWNER TO. The owner is therefore skipped by OID, not by
  -- name: comparing it to the role name would test the wrong thing.
  for leaking in
    select distinct coalesce(roles.rolname, 'PUBLIC') as grantee
    from pg_proc procedures
    join pg_namespace namespaces on namespaces.oid = procedures.pronamespace
    cross join lateral aclexplode(procedures.proacl) acl
    left join pg_roles roles on roles.oid = acl.grantee
    where namespaces.nspname = 'audit'
      and procedures.proname = 'reconcile_unmatched_intents'
      and acl.grantee <> procedures.proowner
      and coalesce(roles.rolname, 'PUBLIC') <> all (array['remote_app'] || platform_roles)
  loop
    raise exception 'unexpected function EXECUTE on audit.reconcile_unmatched_intents for %',
      leaking.grantee;
  end loop;

  -- The obsolete one-argument overload must be gone, including any remaining
  -- grants: only the two-argument (generation, boot) signature may exist.
  -- Identity is tested both by the argument type list and by regprocedure,
  -- never by the display text, which includes the parameter names and can
  -- never match a bare type list.
  if exists (
    select 1 from pg_proc procedures
    join pg_namespace namespaces on namespaces.oid = procedures.pronamespace
    where namespaces.nspname = 'audit'
      and procedures.proname = 'reconcile_unmatched_intents'
      and (
        pg_get_function_identity_arguments(procedures.oid) = 'bigint'
        or procedures.oid = to_regprocedure('audit.reconcile_unmatched_intents(bigint)')
      )
  ) then
    raise exception 'the one-argument reconcile_unmatched_intents(bigint) overload still exists';
  end if;
end
$$;

commit;
