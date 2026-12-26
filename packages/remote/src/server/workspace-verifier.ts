import {
  createPostgresIdentityStores, createTenantBoundaryPortV1, type PostgresStoreClient,
} from '@sentropic/cluster-mesh';
import pg from 'pg';
import type { VerifiedWorkspace, WorkspaceVerifier } from '../broker/broker.ts';

/** The frozen Cluster Mesh identity schema, created by the migration Job. */
const identitySchema = 'cm_identity';
const queryTimeoutMs = 2_000;
const workspaceRoles = new Set<string>(['viewer', 'commenter', 'editor', 'admin']);

// Every column the verifier reads, as the application role: a missing table,
// column or grant fails this statement.
const schemaCheckSql = `select w.workspace_id, w.tenant_id, w.repo_identity, w.aliases, w.enrolled_at,
  t.tenant_id, t.slug, t.status, t.created_at,
  m.user_id, m.tenant_id, m.status, m.tenant_role, m.decided_by, m.decided_at, m.updated_at,
  p.workspace_id, p.user_id, p.role
from ${identitySchema}.cm_workspaces w, ${identitySchema}.cm_tenants t,
  ${identitySchema}.cm_tenant_memberships m, ${identitySchema}.cm_workspace_members p limit 0`;

/**
 * Verifies a catalogue workspace against the Cluster Mesh identity stores, in
 * process. The workspace must belong to the caller's tenant, the tenant must be
 * active, the tenant membership approved, and the user must hold a workspace
 * role. Missing or malformed evidence refuses access. A failed query has no answer.
 */
export function createClusterMeshWorkspaceVerifier(
  client: PostgresStoreClient, onError: () => void = () => {},
): WorkspaceVerifier {
  const unavailable = new Error('Workspace query unavailable');
  const stores = createPostgresIdentityStores({
    async query(text, values) {
      try { return await client.query(text, values); } catch { throw unavailable; }
    },
  }, { schema: identitySchema });
  const boundary = createTenantBoundaryPortV1(stores);
  return async ({ userId, tenantId, workspaceId }): Promise<VerifiedWorkspace | null | undefined> => {
    if (!userId || !tenantId || !workspaceId) return null;
    try {
      const workspace = await stores.workspaces.findWorkspace(workspaceId);
      if (!workspace || workspace.tenantId !== tenantId) return null;
      const resolution = await boundary.resolveApproved({ workspaceId, userId });
      if (!resolution || resolution.tenantId !== tenantId) return null;
      const member = await stores.workspaceMembers.findWorkspaceMember(workspaceId, userId);
      if (!member || !workspaceRoles.has(member.role)) return null;
      // The frozen schema has no name column: the label comes from the aliases.
      const name = [...workspace.aliases, workspace.repoIdentity ?? ''].find((label) => label.trim());
      return { workspaceId, name: name?.trim() ?? workspaceId };
    } catch (error) {
      onError();
      return error === unavailable ? undefined : null;
    }
  };
}

export type WorkspaceAuthorityPool = Pick<pg.Pool, 'query'> & {
  end?(): Promise<void>;
  on?(event: 'error', listener: (error: Error) => void): unknown;
};

export interface WorkspaceAuthorityOptions {
  readonly connectionString?: string;
  readonly pool?: WorkspaceAuthorityPool;
  readonly log?: (message: string) => void;
}

/** The verifier over its own bounded pool, with the probe `/startupz` reads. */
export function createWorkspaceAuthority(options: WorkspaceAuthorityOptions) {
  const pool: WorkspaceAuthorityPool = options.pool ?? new pg.Pool({
    ...(options.connectionString === undefined ? {} : { connectionString: options.connectionString }),
    max: 4,
    connectionTimeoutMillis: queryTimeoutMs,
    query_timeout: queryTimeoutMs,
    statement_timeout: queryTimeoutMs,
  });
  // The raw error is discarded so a DSN never enters logs.
  const unavailable = () => options.log?.('Remote workspace authority unavailable');
  pool.on?.('error', unavailable);
  return {
    verify: createClusterMeshWorkspaceVerifier({
      query: async (text, values) => pool.query(text, values === undefined ? undefined : [...values]),
    }, unavailable),
    async schemaCompatible(): Promise<boolean> {
      try {
        await pool.query(schemaCheckSql);
        return true;
      } catch {
        unavailable();
        return false;
      }
    },
    async close(): Promise<void> { await pool.end?.(); },
  };
}
