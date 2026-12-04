import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceStoreKeyV1, workspaceStoreLockHashV1, type WorkspaceStoreRecipeV1 } from '../src/workspace-store/identity.js';
import { openLocalWorkspaceStoreV1 } from '../src/workspace-store/local-broker.js';

const hash = workspaceStoreLockHashV1(Buffer.from('lock\n'));
const scope = { tenant: 'tenant-a', repo: 'repo-a' };
const recipe = {
  manifestLayoutHash: hash, localInputsHash: hash, patchesHash: hash,
  workspaces: 'all', includeWorkspaceRoot: true,
  nodeVersion: '24.0.0', nodeModuleAbi: '137', npmVersion: '11.0.0',
  os: 'linux', cpu: 'x64', libc: 'glibc-2.36', builderImageDigest: `sha256:${hash}`,
  rebuildPolicyHash: hash, resolverSettingsHash: hash,
} satisfies WorkspaceStoreRecipeV1;

describe('workspace store identity v1', () => {
  it.each([
    { nodeModuleAbi: '138' },
    { rebuildPolicyHash: 'e'.repeat(64) },
    { resolverSettingsHash: 'f'.repeat(64) },
    { workspaces: ['packages/api'] },
  ])('should isolate the recipe change %o', (change) => {
    expect(workspaceStoreKeyV1(hash, { ...recipe, ...change }, scope)).not.toBe(workspaceStoreKeyV1(hash, recipe, scope));
  });

  it('should bind exact lock bytes and tenant/repository scope', () => {
    const key = workspaceStoreKeyV1(hash, recipe, scope);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(workspaceStoreKeyV1(workspaceStoreLockHashV1(Buffer.from('lock')), recipe, scope)).not.toBe(key);
    expect(workspaceStoreKeyV1(hash, recipe, { ...scope, repo: 'repo-b' })).not.toBe(key);
    expect(workspaceStoreKeyV1(hash, recipe, { ...scope, tenant: 'tenant-b' })).not.toBe(key);
    expect(workspaceStoreKeyV1(hash, { ...recipe }, { repo: scope.repo, tenant: scope.tenant })).toBe(key);
  });

  it('should reject missing compatibility evidence', () => {
    expect(() => workspaceStoreKeyV1(hash, { ...recipe, nodeModuleAbi: '' }, scope)).toThrow(TypeError);
  });
});

it('should replay a lease and fence takeover until predecessor readers detach', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-broker-'));
  let detached = false;
  const host = {
    lock: async <T>(operation: () => Promise<T>) => operation(),
    build: async () => ({ tarballs: [], installScripts: [], workspaceClosure: [] }),
    detached: () => detached, collectable: () => true,
  };
  const first = openLocalWorkspaceStoreV1(root, host);
  const reservation = await first.ensure(hash, recipe, scope, 'request');
  if (!reservation.ok) throw new Error(reservation.error.message);
  const owner = { sessionId: 'session', laneId: 'lane' }, lease = await first.lease(reservation.value, owner, 1);
  if (!lease.ok) throw new Error(lease.error.message);
  const broker = openLocalWorkspaceStoreV1(root, host);
  expect(await broker.lease(reservation.value, owner, 1)).toEqual(lease);
  const { leaseId: id } = lease.value;
  expect(await broker.transfer(id, 1, 2)).toEqual({ ok: true, value: undefined });
  expect(await broker.release(id, 1)).toMatchObject({ error: { code: 'stale_generation' } });
  expect(await broker.release(id, 2)).toMatchObject({ error: { code: 'detach_required' } });
  detached = true;
  for (let attempt = 0; attempt < 2; attempt++) expect((await broker.release(id, 2)).ok).toBe(true);
});
