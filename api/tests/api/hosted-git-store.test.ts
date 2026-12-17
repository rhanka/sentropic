import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../src/db/client';
import { liveGitDeclarations } from '../../src/db/control-schema';
import { createLiveDeclaration, PostgresLiveDeclarationStore, reviseLiveDeclaration,
  revokeLiveDeclaration } from '../../src/services/cluster-mesh/live-declarations';

const store = new PostgresLiveDeclarationStore(undefined, { authorizeProductBinding: async () => {} });
const tenant = 'tenant-' + crypto.randomUUID();
const first = createLiveDeclaration({ tenant, principal: 'alice', declarationId: 'decl:one',
  cloneId: 'clone:first', worktreeId: 'wt:main', authorizedRoots: ['/src'], liveCapability: 'live',
  policyVersion: 'live-git-indexing/1', identityUncertainty: ['missing_history'] });
const next = reviseLiveDeclaration(first, { authorizedRoots: ['/other'] });
const withdraw = () => store.recordWithdrawal(revokeLiveDeclaration(first, 'owner-request'), new Date().toISOString());

describe('PostgreSQL hosted Git declaration concurrency', () => {
  afterEach(async () => {
    await db.delete(liveGitDeclarations).where(eq(liveGitDeclarations.tenantId, tenant));
  });

  it('refuses a withdrawal if the declaration changed after the read', async () => {
    await store.save(first);
    await store.save(next);
    expect(await withdraw()).toBe(false);
    const [row] = await db.select().from(liveGitDeclarations).where(eq(liveGitDeclarations.tenantId, tenant));
    expect(row).toMatchObject({ payload: { declarationRevision: 2 }, status: 'declared',
      withdrawal: null, withdrawalReason: null, withdrawnAt: null });
  });

  it('allows only one competing withdrawal to update a live row', async () => {
    await store.save(first);
    expect((await Promise.all([withdraw(), withdraw()])).sort()).toEqual([false, true]);
    await expect(store.save(next)).rejects.toThrow(/revision conflict/);
  });

  it('linearizes a concurrent withdrawal and revision at the same revision', async () => {
    await store.save(first);
    const [changed, withdrawn] = await Promise.all([
      store.save(next).then(() => true, error => {
        expect(error).toMatchObject({ code: 'DECLARATION_REVISION_CONFLICT' });
        return false;
      }),
      withdraw(),
    ]);
    expect(changed).toBe(!withdrawn);
    const [row] = await db.select().from(liveGitDeclarations).where(eq(liveGitDeclarations.tenantId, tenant));
    expect(row).toMatchObject({ status: withdrawn ? 'withdrawn' : 'declared',
      payload: { declarationRevision: withdrawn ? 1 : 2 } });
  });

  it('applies tenant, owner, status and request filters before the two-column seek', async () => {
    const declaration = (id: string) => ({ ...first, declarationId: 'decl:' + id });
    for (const row of [declaration('a'), declaration('b'), declaration('z'),
      { ...declaration('0'), principal: 'other' }, { ...declaration('1'), cloneId: 'clone:other' }]) {
      await store.save(row);
    }
    await store.recordWithdrawal(revokeLiveDeclaration(declaration('a'), 'workspace-remove'), new Date().toISOString());
    await db.update(liveGitDeclarations).set({ updatedAt: new Date('2026-12-01T00:00:00Z') })
      .where(eq(liveGitDeclarations.tenantId, tenant));
    const args = { tenant, principal: first.principal, workspaceIds: [], cloneId: first.cloneId, limit: 1 };
    const page = await store.listPage(args);
    expect(page.items.map(row => row.payload.declarationId)).toEqual(['decl:b']);
    expect(page.next).not.toBeNull();
    const last = await store.listPage({ ...args, after: page.next! });
    expect(last.items.map(row => row.payload.declarationId)).toEqual(['decl:z']);
    expect(last.next).toBeNull();
    const all = await store.listPage({ ...args, includeWithdrawn: true, limit: 3 });
    expect(all.items.map(row => row.payload.declarationId)).toEqual(['decl:a', 'decl:b', 'decl:z']);
    expect((await store.listPage({ ...args, tenant: 'other' })).items).toEqual([]);
  });
});
