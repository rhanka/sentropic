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
 * role. Every miss or error refuses the workspace, and nothing is cached.
 */
export function createClusterMeshWorkspaceVerifier(
  client: PostgresStoreClient, onError: () => void = () => {},
): WorkspaceVerifier {
  const stores = createPostgresIdentityStores(client, { schema: identitySchema });
  const boundary = createTenantBoundaryPortV1(stores);
  return async ({ userId, tenantId, workspaceId }): Promise<VerifiedWorkspace | null> => {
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
    } catch {
      onError();
      return null;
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


export interface WorkspaceVerifierOptions {
  readonly apiBaseUrl: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
  readonly bearerToken?: () => string | undefined;
}

const defaultTimeoutMs = 2_000;

/**
 * HTTP adapter delegating Remote catalogue workspaceId verification to the
 * Sentropic API authority. Never stores or caches workspace membership in
 * Remote's database; fails closed on every error, timeout or mismatched reply.
 */
export function createApiWorkspaceVerifier(options: WorkspaceVerifierOptions): WorkspaceVerifier {
  const base = new URL(options.apiBaseUrl);
  if (base.protocol !== 'https:' && base.protocol !== 'http:') {
    throw new Error('Workspace verifier API URL must use http or https');
  }
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;

  return async ({ userId, tenantId, workspaceId }): Promise<VerifiedWorkspace | null> => {
    if (!userId || !tenantId || !workspaceId) return null;
    const url = new URL('/api/v1/workspaces/' + encodeURIComponent(workspaceId) + '/remote-verify', base);
    url.searchParams.set('principalId', userId);
    url.searchParams.set('tenantId', tenantId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    try {
      const token = options.bearerToken?.();
      const response = await fetchFn(url, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers: token ? { authorization: 'Bearer ' + token } : undefined,
      });
      if (!response.ok) return null;
      const body: unknown = await response.json().catch(() => null);
      if (!body || typeof body !== 'object') return null;
      const record = body as Record<string, unknown>;
      if (record.workspaceId !== workspaceId || typeof record.name !== 'string' || !record.name.trim()) {
        return null;
      }
      return { workspaceId, name: record.name };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}
