import { eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { workspaces } from '../../db/schema';
import { findCmMembership, findCmWorkspace } from '../identity/cm-tenancy';
import { getWorkspaceRole } from '../workspace-access';

export interface VerifiedWorkspaceAccess {
  readonly workspaceId: string;
  readonly name: string;
}

export interface WorkspaceAuthorityDeps {
  readonly findWorkspace: (workspaceId: string) => Promise<{ readonly workspaceId: string; readonly tenantId: string } | null>;
  readonly findMembership: (userId: string, tenantId: string) => Promise<{ readonly status: string } | null>;
  readonly getWorkspaceRole: (userId: string, workspaceId: string) => Promise<string | null>;
  readonly findWorkspaceName: (workspaceId: string) => Promise<string | null>;
}

export const defaultWorkspaceAuthorityDeps: WorkspaceAuthorityDeps = {
  findWorkspace: (workspaceId) => findCmWorkspace(workspaceId),
  findMembership: (userId, tenantId) => findCmMembership(userId, tenantId),
  getWorkspaceRole: (userId, workspaceId) => getWorkspaceRole(userId, workspaceId),
  async findWorkspaceName(workspaceId) {
    const [row] = await db.select({ name: workspaces.name }).from(workspaces)
      .where(eq(workspaces.id, workspaceId)).limit(1);
    return row?.name ?? null;
  },
};

/**
 * Verify a Remote catalogue row's workspaceId against the Sentropic API authority:
 * strict tenant match, approved tenant membership, workspace role access, and
 * authoritative workspace name. Fails closed with null on any mismatch.
 */
export async function verifyRemoteWorkspaceAccess(
  input: { readonly principalId: string; readonly tenantId: string; readonly workspaceId: string },
  deps: WorkspaceAuthorityDeps = defaultWorkspaceAuthorityDeps,
): Promise<VerifiedWorkspaceAccess | null> {
  if (!input.principalId || !input.tenantId || !input.workspaceId) return null;
  const workspace = await deps.findWorkspace(input.workspaceId);
  if (!workspace || workspace.tenantId !== input.tenantId) return null;
  const membership = await deps.findMembership(input.principalId, workspace.tenantId);
  if (!membership || membership.status !== 'approved') return null;
  const role = await deps.getWorkspaceRole(input.principalId, input.workspaceId);
  if (role === null) return null;
  const name = await deps.findWorkspaceName(input.workspaceId);
  if (!name || !name.trim()) return null;
  return { workspaceId: workspace.workspaceId, name };
}
