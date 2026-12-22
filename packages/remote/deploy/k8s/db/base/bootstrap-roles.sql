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
--   * on database remote: CONNECT for the three LOGIN roles, and CREATE for
--     remote_migration, which creates the `remote`, `audit` and `cm_identity` schemas itself.
--     The default PUBLIC grant on the database is revoked first, so those four
--     privileges are the whole database-level ACL.
-- No superuser, no CREATEROLE/CREATEDB, no REPLICATION, no BYPASSRLS, no other
-- grant, and no membership beyond the two above: every remaining privilege the
-- migration needs is an object grant it makes itself.
--
-- The transaction ends with a verification of all of the above, in both
-- directions: present grants, absent privileges, the exact membership set and
-- the exact database-level privileges. Any drift raises an exception, so the
-- transaction rolls back and a half-provisioned or over-provisioned tier never
-- reaches the migration Job.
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

-- An undefined psql variable stays unexpanded and ON_ERROR_STOP aborts on
-- the syntax error. Reject explicit empty and short passwords below before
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

-- The database-level privileges, and only those. A new database grants PUBLIC
-- CONNECT and TEMP, so every role would hold TEMP whether or not this file
-- meant it, and the verification at the end could not tell a deliberate grant
-- from the default. Revoke the default first, then grant CONNECT to the three
-- LOGIN identities and additionally CREATE to the migration, which creates the
-- `remote`, `audit` and `cm_identity` schemas itself and hands them to the owner roles.
-- TEMP is therefore not granted to anyone: none of the reviewed migration SQL
-- creates a temporary table. A future migration that does needs an explicit
-- `grant temp on database remote` here, and the assertion below updated with it.
revoke all on database remote from public;
grant connect on database remote to remote_migration, remote_app, remote_audit_writer;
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

  -- Cluster-wide attributes, for all five roles: never SUPERUSER, CREATEROLE,
  -- CREATEDB, REPLICATION or BYPASSRLS.
  select string_agg(rolname || ' (' || concat_ws(', ',
           case when rolsuper then 'SUPERUSER' end,
           case when rolcreaterole then 'CREATEROLE' end,
           case when rolcreatedb then 'CREATEDB' end,
           case when rolreplication then 'REPLICATION' end,
           case when rolbypassrls then 'BYPASSRLS' end) || ')', '; ' order by rolname)
    into offenders
    from pg_roles
   where rolname in ('remote_owner', 'audit_owner',
                     'remote_migration', 'remote_app', 'remote_audit_writer')
     and (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls);
  if offenders is not null then
    raise exception 'bootstrap: role(s) hold a cluster-wide privilege they must not have: %', offenders;
  end if;

  -- Owner roles never authenticate; the three application identities do.
  select string_agg(rolname, ', ' order by rolname)
    into offenders
    from pg_roles
   where rolname in ('remote_owner', 'audit_owner')
     and rolcanlogin;
  if offenders is not null then
    raise exception 'bootstrap: owner role(s) must be NOLOGIN: %', offenders;
  end if;

  select string_agg(rolname, ', ' order by rolname)
    into offenders
    from pg_roles
   where rolname in ('remote_migration', 'remote_app', 'remote_audit_writer')
     and not rolcanlogin;
  if offenders is not null then
    raise exception 'bootstrap: application role(s) must be LOGIN: %', offenders;
  end if;

  -- The membership set, both directions and exact: remote_migration is a member
  -- of the two owner roles and of nothing else, each owner role has that one
  -- member and no other, and the other three roles are members of nothing and
  -- have no member. An unexpected grant in either direction is an offender,
  -- which is what "no membership beyond the two above" means operationally.
  select string_agg(format('%s: member of {%s}, expected {%s}; member set {%s}, expected {%s}',
                           wanted.rolname,
                           array_to_string(actual.parents, ','),
                           array_to_string(wanted.parents, ','),
                           array_to_string(actual.members, ','),
                           array_to_string(wanted.members, ',')), '; ' order by wanted.rolname)
    into offenders
    from (values ('remote_owner',        array[]::text[],                       array['remote_migration']::text[]),
                 ('audit_owner',         array[]::text[],                       array['remote_migration']::text[]),
                 ('remote_migration',    array['audit_owner', 'remote_owner']::text[], array[]::text[]),
                 ('remote_app',          array[]::text[],                       array[]::text[]),
                 ('remote_audit_writer', array[]::text[],                       array[]::text[]))
         as wanted (rolname, parents, members)
   cross join lateral (
     select coalesce((select array_agg(parent.rolname::text order by parent.rolname)
                        from pg_auth_members edge
                        join pg_roles parent on parent.oid = edge.roleid
                        join pg_roles member on member.oid = edge.member
                       where member.rolname = wanted.rolname), array[]::text[]) as parents,
            coalesce((select array_agg(child.rolname::text order by child.rolname)
                        from pg_auth_members edge
                        join pg_roles child on child.oid = edge.member
                        join pg_roles parent on parent.oid = edge.roleid
                       where parent.rolname = wanted.rolname), array[]::text[]) as members
   ) actual
   where actual.parents <> wanted.parents
      or actual.members <> wanted.members;
  if offenders is not null then
    raise exception 'bootstrap: membership set is not the expected one: %', offenders;
  end if;

  -- No membership touching these roles carries the admin option, and the two
  -- the migration holds are inheriting: the migration acts as the owning roles
  -- through its own session and can neither re-grant nor hand the membership on.
  select string_agg(format('%s -> %s (admin=%s, inherit=%s)',
                           member.rolname, parent.rolname,
                           edge.admin_option, edge.inherit_option), '; '
                    order by member.rolname, parent.rolname)
    into offenders
    from pg_auth_members edge
    join pg_roles parent on parent.oid = edge.roleid
    join pg_roles member on member.oid = edge.member
   where (member.rolname in ('remote_owner', 'audit_owner', 'remote_migration',
                             'remote_app', 'remote_audit_writer')
          or parent.rolname in ('remote_owner', 'audit_owner', 'remote_migration',
                                'remote_app', 'remote_audit_writer'))
     and (edge.admin_option
          or (member.rolname in ('remote_owner', 'audit_owner', 'remote_migration',
                                 'remote_app', 'remote_audit_writer')
              and not edge.inherit_option));
  if offenders is not null then
    raise exception 'bootstrap: unexpected membership options: %', offenders;
  end if;

  -- Database privileges on `remote`, exactly: CONNECT for the three LOGIN
  -- roles, CONNECT and CREATE for the migration, and nothing at all for the two
  -- owner roles. TEMP is the privilege that would otherwise hide behind the
  -- PUBLIC default, which is why the grant block above revokes it. This reads
  -- pg_database only, so the object grants the migration creates for schema
  -- `remote` and `audit` are untouched by it.
  select string_agg(format('%s: CONNECT=%s CREATE=%s TEMP=%s, expected %s/%s/%s',
                           wanted.rolname,
                           has_database_privilege(wanted.rolname, 'remote', 'CONNECT'),
                           has_database_privilege(wanted.rolname, 'remote', 'CREATE'),
                           has_database_privilege(wanted.rolname, 'remote', 'TEMP'),
                           wanted.connect_ok, wanted.create_ok, wanted.temp_ok), '; '
                    order by wanted.rolname)
    into offenders
    from (values ('remote_owner',        false, false, false),
                 ('audit_owner',         false, false, false),
                 ('remote_migration',    true,  true,  false),
                 ('remote_app',          true,  false, false),
                 ('remote_audit_writer', true,  false, false))
         as wanted (rolname, connect_ok, create_ok, temp_ok)
   where has_database_privilege(wanted.rolname, 'remote', 'CONNECT') <> wanted.connect_ok
      or has_database_privilege(wanted.rolname, 'remote', 'CREATE') <> wanted.create_ok
      or has_database_privilege(wanted.rolname, 'remote', 'TEMP') <> wanted.temp_ok;
  if offenders is not null then
    raise exception 'bootstrap: unexpected database privileges on remote: %', offenders;
  end if;
  -- And no PUBLIC grant left on the database, or every role would hold CONNECT
  -- and TEMP again and the check above would prove nothing. A null ACL means the
  -- default one, which grants PUBLIC both.
  if exists (
    select 1
      from pg_database db
      cross join lateral aclexplode(coalesce(db.datacl, acldefault('d', db.datdba))) acl
     where db.datname = 'remote'
       and acl.grantee = 0
       and acl.privilege_type in ('CONNECT', 'CREATE', 'TEMP')
  ) then
    raise exception 'bootstrap: database remote still grants a database privilege to PUBLIC';
  end if;
end
$$;

commit;

\echo 'bootstrap: roles, memberships, database privileges on remote and the three passwords are in place'
