import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyRemoteWorkspaceAccess, type WorkspaceAuthorityDeps } from './workspace-authority';

function deps(overrides: Partial<WorkspaceAuthorityDeps> = {}): WorkspaceAuthorityDeps {
  return {
    findWorkspace: async (id) => (id === 'ws-1' ? { workspaceId: 'ws-1', tenantId: 't-1' } : null),
    findMembership: async (userId, tenantId) => (userId === 'u-1' && tenantId === 't-1' ? { status: 'approved' } : null),
    getWorkspaceRole: async (userId, wsId) => (userId === 'u-1' && wsId === 'ws-1' ? 'editor' : null),
    findWorkspaceName: async (id) => (id === 'ws-1' ? 'Alpha Workspace' : null),
    ...overrides,
  };
}

test('returns verified workspaceId and authoritative name when tenant, membership and role pass', async () => {
  const result = await verifyRemoteWorkspaceAccess(
    { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
    deps(),
  );
  assert.deepEqual(result, { workspaceId: 'ws-1', name: 'Alpha Workspace' });
});

test('fails closed on missing workspace, wrong tenant, unapproved membership, missing role or empty name', async () => {
  assert.equal(await verifyRemoteWorkspaceAccess({ principalId: 'u-1', tenantId: 't-1', workspaceId: 'missing' }, deps()), null);
  assert.equal(await verifyRemoteWorkspaceAccess({ principalId: 'u-1', tenantId: 't-other', workspaceId: 'ws-1' }, deps()), null);
  assert.equal(await verifyRemoteWorkspaceAccess(
    { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
    deps({ findMembership: async () => ({ status: 'pending' }) }),
  ), null);
  assert.equal(await verifyRemoteWorkspaceAccess(
    { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
    deps({ getWorkspaceRole: async () => null }),
  ), null);
  assert.equal(await verifyRemoteWorkspaceAccess(
    { principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' },
    deps({ findWorkspaceName: async () => '   ' }),
  ), null);
});
