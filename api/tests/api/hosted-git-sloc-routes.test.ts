import { createJwksService } from '@sentropic/auth-hono';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { liveGitDeclarations } from '../../src/db/control-schema';
import { workspaces } from '../../src/db/schema';
import { createProductGit } from '../../src/routes/namespaces/product-git';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../utils/auth-helper';
import { ensureSigningKey } from '../utils/oauth-consent-flow';

const origin = 'https://product.example.org';
const issuer = 'https://identity.example.org';
const resource = origin + '/api/v1';

describe('SLOC-4b hosted-git-sloc HTTP routes', () => {
  let sub: string;
  let workspaceId: string;
  let declarationId: string;

  const request = async (url: string, scope = 'git:live:read', method = 'GET', body?: unknown) => {
    const service = createJwksService({
      clock: { now: () => new Date(), addSeconds: (d, s) => new Date(d.getTime() + s * 1000) },
      jwksPort: createJwksAdapter(),
    });
    const jwt = await service.signJwt({ client_id: 'h2a-cli', scope, tid: PLATFORM_TENANT_ID },
      { issuer, audience: resource, expiresAt: new Date(Date.now() + 60_000), jti: crypto.randomUUID(), subject: sub, type: 'JWT' });
    return app.request(resource + '/git/v1' + url, {
      method, body: body ? JSON.stringify(body) : undefined,
      headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
    });
  };

  beforeEach(async () => {
    vi.stubEnv('SENTROPIC_CLUSTER_ORIGIN', origin);
    vi.stubEnv('SENTROPIC_CLUSTER_ISSUER', issuer);
    vi.stubEnv('LIVE_GIT_ENABLED', '1');
    const user = await createTestUser({ withWorkspace: true, withSession: false, role: 'editor' });
    sub = user.id;
    workspaceId = user.workspaceId!;
    declarationId = 'decl:' + crypto.randomUUID();
    await db.update(workspaces).set({ type: 'code' }).where(eq(workspaces.id, workspaceId));
    await ensureSigningKey('git-live-sloc-route-key');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(liveGitDeclarations).where(eq(liveGitDeclarations.declarationKey,
      JSON.stringify(['declaration', PLATFORM_TENANT_ID, declarationId, 'clone:sloc', 'wt:main'])));
    await cleanupAuthData();
  });

  it('rejects_missing_git_live_read_scope_with_403', async () => {
    for (const url of [
      `/sloc/summary?workspaceId=${workspaceId}`,
      `/sloc/series?workspaceId=${workspaceId}&granularity=day`,
      `/sloc/prs?workspaceId=${workspaceId}`,
      `/sloc/prs/12?workspaceId=${workspaceId}`,
    ]) {
      const res = await request(url, 'git:live:write');
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ error: { code: 'INSUFFICIENT_SCOPE' } });
    }
  });

  it('denies_non_member_and_non_code_workspace_before_gl6_probe', async () => {
    await db.update(workspaces).set({ type: 'neutral' }).where(eq(workspaces.id, workspaceId));
    const nonCode = await request(`/sloc/summary?workspaceId=${workspaceId}`);
    expect(nonCode.status).toBe(403);
    expect(await nonCode.json()).toMatchObject({ error: { code: 'WORKSPACE_NOT_CODE_TYPE' } });

    await db.update(workspaces).set({ type: 'code' }).where(eq(workspaces.id, workspaceId));
    const outsider = await createTestUser({ withWorkspace: true, withSession: false, role: 'viewer' });
    sub = outsider.id;
    const nonMember = await request(`/sloc/series?workspaceId=${workspaceId}&granularity=week`);
    expect(nonMember.status).toBe(403);
  });

  it('pins_workspaceRef_and_refuses_foreign_workspace_query', async () => {
    const execute = createProductGit({
      server: () => ({ apiVersion: 'sentropic.product/v1', clusterId: null, runtimeGenerationId: 'gen:0000000001', modules: [] }),
      backends: () => [], freshness: () => { throw new Error('unused'); }, apps: () => [],
      tenant: async (_, tid) => tid, role: async () => 'viewer', cursorSecret: 'sloc-route-cursor-secret-012345',
    });
    const foreign = await execute('slocSummary', { tid: PLATFORM_TENANT_ID, sub }, { workspaceId: 'ws-other' }, workspaceId);
    expect(foreign.status).toBe(403);
    expect(foreign.body).toMatchObject({ error: { code: 'WORKSPACE_FORBIDDEN' } });

    await request('/declarations', 'git:live:write', 'POST', {
      declarationId, cloneId: 'clone:sloc', worktreeId: 'wt:main', authorizedRoots: ['/src'],
      liveCapability: 'live', policyVersion: 'live-git-indexing/1', declarationRevision: 1,
      identityUncertainty: ['missing_history'], serverWorkspaceId: workspaceId, bindingRevision: 1,
    });
    const pinned = await execute('slocPrDetail', { tid: PLATFORM_TENANT_ID, sub }, { prNumber: 7 }, workspaceId);
    expect(pinned.status).toBe(200);
    expect(pinned.body).toMatchObject({ status: 'unsupported', workspaceId, prNumber: 7 });
  });
});
