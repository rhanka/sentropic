import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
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
  const reopened = openLocalWorkspaceStoreV1(root, host);
  const second = await reopened.ensure(hash, { ...recipe, nodeModuleAbi: '138' }, scope, 'second');
  if (!second.ok) throw new Error(second.error.message);
  expect(await reopened.lease(second.value, owner, 1)).toMatchObject({ error: { code: 'stale_generation' } });
  const secondLease = await reopened.lease(second.value, owner, 2);
  if (!secondLease.ok) throw new Error(secondLease.error.message);
  expect((await reopened.transfer(id, 2, 3)).ok).toBe(true);
  expect(await broker.renew(secondLease.value.leaseId, 2)).toMatchObject({ error: { code: 'stale_generation' } });
  expect((await broker.renew(secondLease.value.leaseId, 3)).ok).toBe(true);
  expect(await broker.release(id, 1)).toMatchObject({ error: { code: 'stale_generation' } });
  expect(await broker.release(id, 3)).toMatchObject({ error: { code: 'detach_required' } });
  detached = true;
  for (let attempt = 0; attempt < 2; attempt++) expect((await broker.release(id, 3)).ok).toBe(true);
});

it.each(['attach', 'materialize'])('should fence a predecessor attempting to %s a lane view', async operation => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-view-fence-'));
  const lane = join(root, 'lane');
  mkdirSync(lane);
  const host = {
    lock: async <T>(callback: () => Promise<T>) => callback(),
    build: async (_input: unknown, directory: string) => {
      writeFileSync(join(directory, 'dep'), 'payload');
      return { tarballs: [], installScripts: [], workspaceClosure: [] };
    },
    detached: () => false, collectable: () => true,
    laneDirectory: () => lane,
  };
  const broker = openLocalWorkspaceStoreV1(root, host);
  const reservation = await broker.ensure(hash, recipe, scope, 'request');
  if (!reservation.ok) throw new Error(reservation.error.message);
  const lease = await broker.lease(reservation.value, { sessionId: 's', laneId: 'lane' }, 1);
  if (!lease.ok) throw new Error(lease.error.message);
  const id = lease.value.leaseId;
  if (operation === 'materialize') expect((await broker.attachView(lane, id, 1, [])).ok).toBe(true);
  const reopened = openLocalWorkspaceStoreV1(root, host);
  expect((await reopened.transfer(id, 1, 2)).ok).toBe(true);
  if (operation === 'attach') {
    const result = await broker.attachView(lane, id, 1, []);
    expect(existsSync(join(lane, 'node_modules'))).toBe(false);
    expect(result).toMatchObject({ error: { code: 'stale_generation' } });
    expect((await reopened.attachView(lane, id, 2, [])).ok).toBe(true);
  } else {
    const result = await broker.materializeView(lane, id, 1);
    expect(lstatSync(join(lane, 'node_modules/dep')).isSymbolicLink()).toBe(true);
    expect(result).toMatchObject({ error: { code: 'stale_generation' } });
    expect((await reopened.materializeView(lane, id, 2)).ok).toBe(true);
  }
});

it.each([
  ['attach', false], ['attach', true], ['materialize', false], ['materialize', true],
])('should fence cross-lane %s (after takeover: %s)', async (operation, takeover) => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-view-owner-'));
  const a = join(root, 'a'), b = join(root, 'b'), alias = join(root, 'alias');
  mkdirSync(a);
  mkdirSync(b);
  symlinkSync(a, alias);
  const host = {
    lock: async <T>(callback: () => Promise<T>) => callback(),
    build: async (_input: unknown, directory: string) => {
      writeFileSync(join(directory, 'dep'), 'payload');
      return { tarballs: [], installScripts: [], workspaceClosure: [] };
    },
    detached: () => false, collectable: () => true,
    laneDirectory: ({ laneId, sessionId }: { laneId: string; sessionId: string }, generation: number) => {
      if (sessionId !== 's') return;
      if (laneId === 'a' && generation === (takeover ? 2 : 1)) return a;
      if (laneId === 'b' && generation === 1) return b;
    },
  };
  const broker = openLocalWorkspaceStoreV1(root, host);
  async function lease(laneId: string) {
    const handle = await broker.ensure(hash, recipe, scope, laneId);
    if (!handle.ok) throw new Error(handle.error.message);
    const result = await broker.lease(handle.value, { sessionId: 's', laneId }, 1);
    if (!result.ok) throw new Error(result.error.message);
    return result.value;
  }
  const first = await lease('a'), second = await lease('b');
  expect(first.mount).toEqual(second.mount);
  if (takeover) expect((await broker.transfer(first.leaseId, 1, 2)).ok).toBe(true);
  const reopened = openLocalWorkspaceStoreV1(root, host);
  const generation = takeover ? 2 : 1;
  if (operation === 'attach') {
    const attached = await reopened.attachView(alias, second.leaseId, 1, []);
    expect(existsSync(join(a, 'node_modules'))).toBe(false);
    expect(attached).toMatchObject({ error: { code: 'stale_generation' } });
  }
  expect((await reopened.attachView(alias, first.leaseId, generation, [])).ok).toBe(true);
  if (operation === 'materialize') {
    const materialized = await reopened.materializeView(alias, second.leaseId, 1);
    expect(lstatSync(join(a, 'node_modules/dep')).isSymbolicLink()).toBe(true);
    expect(materialized).toMatchObject({ error: { code: 'stale_generation' } });
  }
  expect((await reopened.materializeView(a, first.leaseId, generation)).ok).toBe(true);
  expect((await reopened.attachView(b, second.leaseId, 1, [])).ok).toBe(true);
});

it('should collect the recorded stage of a failed build after reopening and retrying', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-stage-replay-'));
  let interrupted = true;
  const host = {
    lock: async <T>(callback: () => Promise<T>) => callback(),
    build: async (_input: unknown, directory: string) => {
      writeFileSync(join(directory, 'dep'), 'payload');
      if (interrupted) throw new Error('Interrupted build');
      return { tarballs: [], installScripts: [], workspaceClosure: [] };
    },
    detached: () => false, collectable: () => true,
  };
  expect((await openLocalWorkspaceStoreV1(root, host).ensure(hash, recipe, scope, 'request')).ok).toBe(false);
  interrupted = false;
  const reopened = openLocalWorkspaceStoreV1(root, host);
  const winner = await reopened.ensure(hash, recipe, scope, 'request');
  if (!winner.ok) throw new Error(winner.error.message);
  expect(await reopened.gc(scope, Number.MAX_SAFE_INTEGER, false)).toMatchObject({ value: { reclaimed: 1, protected: 1 } });
  expect(readdirSync(join(root, 'trees'))).toEqual([winner.value.treeGeneration]);
});
