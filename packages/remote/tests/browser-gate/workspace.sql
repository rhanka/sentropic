-- The gate owner's two workspaces, in the authority the candidate reads: the page names the
-- workspace of a session when there are several. An operator loads the same kind of rows on a
-- deployed tier (deploy/README.md).
begin;
insert into cm_identity.cm_tenants (tenant_id, slug, status, created_at)
  values ('sentropic', 'sentropic', 'active', '2026-01-01T00:00:00.000Z');
insert into cm_identity.cm_tenant_memberships (user_id, tenant_id, status, tenant_role, updated_at)
  values ('gate-owner', 'sentropic', 'approved', 'member', '2026-01-01T00:00:00.000Z');
insert into cm_identity.cm_workspaces (workspace_id, tenant_id, aliases, enrolled_at)
  values ('ws-gate', 'sentropic', '["Gate Workspace"]', '2026-01-01T00:00:00.000Z'),
         ('ws-gate-grant', 'sentropic', '["Grant Workspace"]', '2026-01-01T00:00:00.000Z');
insert into cm_identity.cm_workspace_members (workspace_id, user_id, role)
  values ('ws-gate', 'gate-owner', 'editor'), ('ws-gate-grant', 'gate-owner', 'editor');
commit;
