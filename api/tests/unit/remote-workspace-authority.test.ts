import { describe, expect, it } from 'vitest';
import { verifyRemoteWorkspaceAccess, type WorkspaceAuthorityDeps } from '../../src/services/cluster-mesh/workspace-authority';

function deps(overrides: Partial<WorkspaceAuthorityDeps> = {}): WorkspaceAuthorityDeps {
  return {
    findWorkspace: async (id) => (id === 'ws-1' ? { workspaceId: 'ws-1', tenantId: 't-1' } : null),
    findMembership: async (userId, tenantId) => (userId === 'u-1' && tenantId === 't-1' ? { status: 'approved' } : null),
    getWorkspaceRole: async (userId, wsId) => (userId === 'u-1' && wsId === 'ws-1' ? 'editor' : null),
    findWorkspaceName: async (id) => (id === 'ws-1' ? 'Alpha Workspace' : null),
    ...overrides,
  };
}

describe('verifyRemoteWorkspaceAccess', () => {
  it('returns verified workspaceId and authoritative name when tenant, membership and role pass', async () => {
    const result = await verifyRemoteWorkspaceAccess(
      { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
      deps(),
    );
    expect(result).toEqual({ workspaceId: 'ws-1', name: 'Alpha Workspace' });
  });

  it('fails closed on missing workspace, wrong tenant, unapproved membership, missing role or empty name', async () => {
    expect(await verifyRemoteWorkspaceAccess({ principalId: 'u-1', tenantId: 't-1', workspaceId: 'missing' }, deps())).toBeNull();
    expect(await verifyRemoteWorkspaceAccess({ principalId: 'u-1', tenantId: 't-other', workspaceId: 'ws-1' }, deps())).toBeNull();
    expect(await verifyRemoteWorkspaceAccess(
      { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
      deps({ findMembership: async () => ({ status: 'pending' }) }),
    )).toBeNull();
    expect(await verifyRemoteWorkspaceAccess(
      { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
      deps({ getWorkspaceRole: async () => null }),
    )).toBeNull();
    expect(await verifyRemoteWorkspaceAccess(
      { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
      deps({ findWorkspaceName: async () => '   ' }),
    )).toBeNull();
  });
});
