// One workspace and its member in cm_identity, written the way an operator
// loads them: with the owner's rights, never with the application role.
import type pg from 'pg';

export interface SeededWorkspace {
  readonly tenantId: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly name: string;
}

export async function seedWorkspace(db: Pick<pg.Client, 'query'>, { tenantId, userId, workspaceId, name }: SeededWorkspace) {
  const at = new Date().toISOString();
  await db.query(`insert into cm_identity.cm_tenants (tenant_id, slug, status, created_at)
    values ($1, $1, 'active', $2) on conflict do nothing`, [tenantId, at]);
  await db.query(`insert into cm_identity.cm_tenant_memberships (user_id, tenant_id, status, tenant_role, updated_at)
    values ($1, $2, 'approved', 'member', $3) on conflict do nothing`, [userId, tenantId, at]);
  await db.query(`insert into cm_identity.cm_workspaces (workspace_id, tenant_id, aliases, enrolled_at)
    values ($1, $2, $3, $4)`, [workspaceId, tenantId, JSON.stringify([name]), at]);
  await db.query(`insert into cm_identity.cm_workspace_members (workspace_id, user_id, role)
    values ($1, $2, 'viewer')`, [workspaceId, userId]);
}
