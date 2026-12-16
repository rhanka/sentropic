-- Remote tenant roles: the database precondition the pre-install migration Job
-- was reviewed against (deploy/requests/sentropic-remote.md, migration
-- precondition). Run once per tier, before the first migration Job, and again
-- on every credential rotation.
--
-- Creates exactly this, and nothing else:
--   * the NOLOGIN owner roles remote_owner and audit_owner;
--   * the LOGIN roles remote_migration, remote_app and remote_audit_writer;
--   * membership of remote_migration in BOTH owner roles, WITH INHERIT and
--     without the admin option, so the reviewed SQL issues its object grants
--     as inheriting member of the owning roles;
--   * CREATE on database remote for remote_migration, which creates the
--     `remote` and `audit` schemas itself.
-- No superuser, no CREATEROLE, no other grant, and no membership beyond the two
-- above: every remaining privilege the migration needs is an object grant it
-- makes itself.
--
-- Idempotent. A replay rotates the three passwords from the psql variables and
-- changes nothing else: roles, memberships and grants are created only when
-- absent, and the ALTERs touch PASSWORD alone. Passwords are stored as the
-- server's password_encryption hash (SCRAM-SHA-256 on PostgreSQL 17), never in
-- clear.
--
-- Requires PostgreSQL 16 or newer: the membership options below and the
-- pg_auth_members.inherit_option column this file verifies do not exist before.
--
-- Invocation (README.md, step c): the passwords arrive on STDIN as psql
-- variables, never in argv, and are never echoed:
--   kubectl -n <tier namespace> exec -i remote-postgres-0 -- \
--     sh -ec 'psql -U "$POSTGRES_USER" -d remote -v ON_ERROR_STOP=1'
-- A password value appears nowhere in this file.

\set ON_ERROR_STOP on

-- An undefined psql variable interpolates as an empty string, and an empty
-- password CLEARS a role's credential instead of setting it. Fail closed before
-- any role is touched. 16 characters is the floor; the README generates 64 hex
-- characters, so the DSNs need no percent-encoding either.
select (length(:'remote_migration_password') >= 16) as migration_ok,
       (length(:'remote_app_password') >= 16) as app_ok,
       (length(:'remote_audit_writer_password') >= 16) as audit_ok
\gset
\if :migration_ok
\else
  do $$ begin raise exception 'bootstrap: remote_migration_password is missing or shorter than 16 characters'; end $$;
\endif
\if :app_ok
\else
  do $$ begin raise exception 'bootstrap: remote_app_password is missing or shorter than 16 characters'; end $$;
\endif
\if :audit_ok
\else
  do $$ begin raise exception 'bootstrap: remote_audit_writer_password is missing or shorter than 16 characters'; end $$;
\endif

-- One transaction: a failure in any statement or in the verification at the end
-- leaves the database exactly as it was, so a half-provisioned tier never
-- reaches the migration Job.
begin;

-- Creating roles and granting with ADMIN FALSE both need the superuser the
-- server was initialized with; the migration identity never runs this file.
do $$
declare
  is_superuser boolean;
begin
  select rolsuper into is_superuser from pg_roles where rolname = current_user;
  if not coalesce(is_superuser, false) then
    raise exception 'bootstrap: run this file as a superuser, not as %', current_user;
  end if;
end
$$;

-- Owner roles: never log in, and hold no authority of their own beyond the
-- object ownership the migration transfers to them.
select format('create role %I nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls', wanted.rolname)
  from (values ('remote_owner'), ('audit_owner')) as wanted (rolname)
 where not exists (select 1 from pg_roles where rolname = wanted.rolname)
\gexec

-- Application identities: login only. Nothing is granted to them here; the
-- reviewed SQL decides their object privileges, and remote_audit_writer stays
-- INSERT-only on audit.events.
select format('create role %I login nosuperuser nocreatedb nocreaterole noreplication nobypassrls', wanted.rolname)
  from (values ('remote_migration'), ('remote_app'), ('remote_audit_writer')) as wanted (rolname)
 where not exists (select 1 from pg_roles where rolname = wanted.rolname)
\gexec

-- Inheritance without the admin option: the migration acts AS the owning roles
-- through its own session, and can neither re-grant nor hand the membership on.
-- Replaying this is a no-op on an unchanged membership. The SET option keeps
-- the server default and is never used by the reviewed SQL.
grant remote_owner to remote_migration with inherit true, admin false;
grant audit_owner to remote_migration with inherit true, admin false;

-- The one schema-creation privilege the migration needs: it creates the
-- `remote` and `audit` schemas itself, then hands them to the owner roles.
grant create on database remote to remote_migration;

-- Rotation. PASSWORD is the only attribute a replay rewrites: a LOGIN or
-- NOLOGIN flag, a membership or a grant that already exists is left untouched.
alter role remote_migration with password :'remote_migration_password';
alter role remote_app with password :'remote_app_password';
alter role remote_audit_writer with password :'remote_audit_writer_password';

-- Self-verification, in the same transaction: the receipt the platform asks for
-- is proven here rather than asserted by the operator.
do $$
declare
  offenders text;
begin
  select string_agg(wanted.rolname, ', ' order by wanted.rolname)
    into offenders
    from (values ('remote_owner'), ('audit_owner'),
                 ('remote_migration'), ('remote_app'), ('remote_audit_writer'))
         as wanted (rolname)
   where not exists (select 1 from pg_roles where rolname = wanted.rolname);
  if offenders is not null then
    raise exception 'bootstrap: missing role(s): %', offenders;
  end if;

  -- Owner roles never authenticate and never hold cluster-wide authority.
  select string_agg(rolname, ', ' order by rolname)
    into offenders
    from pg_roles
   where rolname in ('remote_owner', 'audit_owner')
     and (rolcanlogin or rolsuper or rolcreaterole or rolreplication or rolbypassrls);
  if offenders is not null then
    raise exception 'bootstrap: owner role(s) not NOLOGIN-restricted: %', offenders;
  end if;

  -- The three application identities log in, and hold nothing beyond LOGIN.
  select string_agg(rolname, ', ' order by rolname)
    into offenders
    from pg_roles
   where rolname in ('remote_migration', 'remote_app', 'remote_audit_writer')
     and (not rolcanlogin or rolsuper or rolcreaterole or rolreplication or rolbypassrls);
  if offenders is not null then
    raise exception 'bootstrap: application role(s) not LOGIN-restricted: %', offenders;
  end if;

  -- Both memberships exist, inherit, and carry no admin option.
  select string_agg(wanted.rolname, ', ' order by wanted.rolname)
    into offenders
    from (values ('remote_owner'), ('audit_owner')) as wanted (rolname)
   where not exists (
     select 1
       from pg_auth_members membership
       join pg_roles parent on parent.oid = membership.roleid
       join pg_roles member on member.oid = membership.member
      where parent.rolname = wanted.rolname
        and member.rolname = 'remote_migration'
        and membership.inherit_option
        and not membership.admin_option
   );
  if offenders is not null then
    raise exception 'bootstrap: remote_migration is not an inheriting, non-admin member of: %', offenders;
  end if;

  if not has_database_privilege('remote_migration', 'remote', 'CREATE') then
    raise exception 'bootstrap: remote_migration lacks CREATE on database remote';
  end if;
end
$$;

commit;

\echo 'bootstrap: roles, memberships, CREATE on database remote and the three passwords are in place'
