-- Cluster Mesh identity tables: the authority Remote reads to verify that a
-- catalogue workspace belongs to the caller's tenant and that the caller is a
-- member of it. The parity test compares the marked block to the frozen A2.2
-- DDL of the package. No row is written here: loading tenants, memberships,
-- workspaces and members is an operator step (deploy/README.md).
--
-- Applied by the migration Job as remote_migration. Idempotent.
begin;
create schema if not exists cm_identity authorization remote_owner;
set local role remote_owner;
set local search_path = cm_identity, pg_catalog;
-- Begin mesh tables
CREATE TABLE IF NOT EXISTS "cm_identity".cm_tenants (
  tenant_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS "cm_identity".cm_tenant_memberships (
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  status TEXT NOT NULL,
  tenant_role TEXT NOT NULL,
  decided_by TEXT,
  decided_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, tenant_id)
);
CREATE TABLE IF NOT EXISTS "cm_identity".cm_workspaces (
  workspace_id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  repo_identity TEXT,
  aliases TEXT NOT NULL DEFAULT '[]',
  enrolled_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS cm_workspaces_repo_uidx
  ON "cm_identity".cm_workspaces (tenant_id, repo_identity) WHERE repo_identity IS NOT NULL;
CREATE TABLE IF NOT EXISTS "cm_identity".cm_workspace_members (
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
);
-- End mesh tables

revoke all on schema cm_identity from public, remote_app;
revoke all on cm_tenants, cm_tenant_memberships, cm_workspaces, cm_workspace_members from public, remote_app;
grant usage on schema cm_identity to remote_app;
grant select on cm_tenants, cm_tenant_memberships, cm_workspaces, cm_workspace_members to remote_app;

-- Fail closed: a table that already existed with another shape, and any
-- privilege beyond the owner's and the two grants above, roll the file back.
do $$
declare
  shape text;
  keys text[];
  leaking record;
begin
  select string_agg(format('%s.%s:%s:%s', c.relname, a.attname, format_type(a.atttypid, a.atttypmod), a.attnotnull),
                    ' ' order by c.relname collate "C", a.attnum) into shape
    from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   where c.oid in ('cm_tenants'::regclass, 'cm_tenant_memberships'::regclass,
                   'cm_workspaces'::regclass, 'cm_workspace_members'::regclass);
  if shape is distinct from
      'cm_tenant_memberships.user_id:text:t cm_tenant_memberships.tenant_id:text:t cm_tenant_memberships.status:text:t '
      'cm_tenant_memberships.tenant_role:text:t cm_tenant_memberships.decided_by:text:f '
      'cm_tenant_memberships.decided_at:text:f cm_tenant_memberships.updated_at:text:t '
      'cm_tenants.tenant_id:text:t cm_tenants.slug:text:t cm_tenants.status:text:t cm_tenants.created_at:text:t '
      'cm_workspace_members.workspace_id:text:t cm_workspace_members.user_id:text:t cm_workspace_members.role:text:t '
      'cm_workspaces.workspace_id:text:t cm_workspaces.tenant_id:text:t cm_workspaces.repo_identity:text:f '
      'cm_workspaces.aliases:text:t cm_workspaces.enrolled_at:text:t' then
    raise exception 'unexpected cm_identity table shape: %', shape;
  end if;

  -- `if not exists` keeps an index of the same name whatever it covers.
  select array_agg(regexp_replace(pg_get_indexdef(i.indexrelid), '^.* USING btree ', c.relname || ' ')) into keys
    from pg_index i join pg_class c on c.oid = i.indrelid
   where i.indisunique and i.indisvalid and c.relnamespace = 'cm_identity'::regnamespace;
  if not coalesce(keys, '{}') @> array[
      'cm_tenants (tenant_id)', 'cm_tenants (slug)', 'cm_tenant_memberships (user_id, tenant_id)',
      'cm_workspaces (workspace_id)', 'cm_workspace_members (workspace_id, user_id)',
      'cm_workspaces (tenant_id, repo_identity) WHERE (repo_identity IS NOT NULL)'] then
    raise exception 'missing cm_identity key, found: %', keys;
  end if;
  if (select pg_get_expr(d.adbin, d.adrelid) from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
       where d.adrelid = 'cm_workspaces'::regclass and a.attname = 'aliases') is distinct from '''[]''::text' then
    raise exception 'unexpected default of cm_workspaces.aliases';
  end if;

  for leaking in
    select c.relname as object, acl.privilege_type, coalesce(r.rolname, 'PUBLIC') as grantee
      from pg_class c cross join lateral aclexplode(c.relacl) acl left join pg_roles r on r.oid = acl.grantee
     where c.oid in ('cm_tenants'::regclass, 'cm_tenant_memberships'::regclass,
                     'cm_workspaces'::regclass, 'cm_workspace_members'::regclass)
       and acl.grantee <> c.relowner
       and not (coalesce(r.rolname, 'PUBLIC') = 'remote_app' and acl.privilege_type = 'SELECT' and not acl.is_grantable)
    union all
    select 'schema cm_identity', acl.privilege_type, coalesce(r.rolname, 'PUBLIC')
      from pg_namespace n cross join lateral aclexplode(n.nspacl) acl left join pg_roles r on r.oid = acl.grantee
     where n.nspname = 'cm_identity' and acl.grantee <> n.nspowner
       and not (coalesce(r.rolname, 'PUBLIC') = 'remote_app' and acl.privilege_type = 'USAGE' and not acl.is_grantable)
  loop
    raise exception 'unexpected privilege % on % for %', leaking.privilege_type, leaking.object, leaking.grantee;
  end loop;
end
$$;
commit;
