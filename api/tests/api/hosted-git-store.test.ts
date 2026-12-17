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
        expect(error).toThrow(/revision conflict/);
        return false;
      }),
      withdraw(),
    ]);
    expect(changed).toBe(!withdrawn);
    const [row] = await db.select().from(liveGitDeclarations).where(eq(liveGitDeclarations.tenantId, tenant));
    expect(row).toMatchObject({ status: withdrawn ? 'withdrawn' : 'declared',
      payload: { declarationRevision: withdrawn ? 1 : 2 } });
  });
});
