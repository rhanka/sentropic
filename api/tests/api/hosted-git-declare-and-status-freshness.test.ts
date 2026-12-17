import { createJwksService } from '@sentropic/auth-hono';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { liveGitDeclarations } from '../../src/db/control-schema';
import { workspaces } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../utils/auth-helper';
import { ensureSigningKey } from '../utils/oauth-consent-flow';

const origin = 'https://product.example.org';
const issuer = 'https://identity.example.org';
const resource = origin + '/api/v1';
const path = '/declarations';
const tuple = { cloneId: 'clone:origin', worktreeId: 'wt:main' };
const purge = { purgePrivateSnapshots: true, purgeDerivedIndexes: true,
  revokeDecryptability: true, preserveCommittedHistory: true };
const withdrawal = { ...tuple, declarationRevision: 1, reason: 'owner-request', requestPrivatePurge: purge };
const pending = { state: 'unsupported', degradedReason: 'gl6_storage_pending',
  generationId: null, dirtyIncluded: false, headCommitSha: null, coverage: [] };

describe('hosted-git-declare-and-status-freshness', () => {
  let sub: string;
  let workspaceId: string;
  let declarationId: string;
  const declaration = () => ({ declarationId, ...tuple, authorizedRoots: ['/source'], liveCapability: 'live',
    policyVersion: 'live-git-indexing/1', declarationRevision: 1, identityUncertainty: ['missing_history'],
    serverWorkspaceId: workspaceId, bindingRevision: 1 });
  const request = async (url: string, method = 'GET', body?: unknown,
    scope = method === 'GET' ? 'git:live:read' : 'git:live:write', audience = resource) => {
    const service = createJwksService({
      clock: { now: () => new Date(), addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000) },
      jwksPort: createJwksAdapter(),
    });
    const jwt = await service.signJwt({ client_id: 'h2a-cli', scope, tid: PLATFORM_TENANT_ID },
      { issuer, audience, expiresAt: new Date(Date.now() + 60_000), jti: crypto.randomUUID(),
        subject: sub, type: 'JWT' });
    return app.request(resource + '/git/v1' + url, { method, body: JSON.stringify(body),
      headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' } });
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
    await ensureSigningKey('git-live-test-key');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await db.delete(liveGitDeclarations).where(eq(liveGitDeclarations.declarationKey,
      JSON.stringify(['declaration', PLATFORM_TENANT_ID, declarationId, tuple.cloneId, tuple.worktreeId])));
    await cleanupAuthData();
  });

  it('creates a scoped declaration without exposing identity or fingerprint', async () => {
    const response = await request(path, 'POST', declaration());
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-sentropic-api-version')).toBe('sentropic.product/v1');
    const body = await response.json();
    expect(body).toMatchObject({ status: 'ok', freshness: pending });
    expect(body.declaration).toEqual({ declarationId, ...tuple, authorizedRoots: ['/source'],
      declarationRevision: 1, state: 'declared', updatedAt: expect.any(String),
      serverIssuer: expect.any(String), serverWorkspaceId: workspaceId, bindingRevision: 1 });
  });

  it('revises the requested tuple exactly once', async () => {
    await request(path, 'POST', declaration());
    const patch = { ...tuple, expectedDeclarationRevision: 1, patch: { authorizedRoots: ['/new'] } };
    const response = await request(path + '/' + declarationId, 'PATCH', patch);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ declaration: { declarationRevision: 2, authorizedRoots: ['/new'] } });
    expect((await request(path + '/' + declarationId, 'PATCH', patch)).status).toBe(409);
  });

  it('lists the active workspace with a null generation pin', async () => {
    await request(path, 'POST', declaration());
    const response = await request(path + '?workspaceId=' + workspaceId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ declarationId }], freshness: pending,
      page: { limit: 20, cursor: null, nextCursor: null, hasMore: false, pinnedGenerationId: null } });
  });

  it('withdraws while preserving committed history', async () => {
    await request(path, 'POST', declaration());
    const response = await request(path + '/' + declarationId + '/withdraw', 'POST', withdrawal);
    expect(response.status).toBe(200);
    expect((await response.json()).withdrawal).toEqual({ declarationId, ...tuple, declarationRevision: 1,
      reason: 'owner-request', state: 'withdrawn', withdrawnAt: expect.any(String), committedHistoryPreserved: true });
  });

  it('distinguishes an undeclared workspace from pending storage without claiming any repository facts', async () => {
    const status = '/status?workspaceId=' + workspaceId;
    const missing = await request(status);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: 'WORKSPACE_NOT_DECLARED',
      remediation: 'Run `stp git init` to declare this repository.' } });
    await request(path, 'POST', declaration());
    const response = await request(status);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ workspaceId, status: 'unsupported', freshness: pending });
  });
});
