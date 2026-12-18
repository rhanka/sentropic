import { createJwksService } from '@sentropic/auth-hono';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/app';
import { db } from '../../src/db/client';
import { liveGitDeclarations } from '../../src/db/control-schema';
import { workspaces } from '../../src/db/schema';
import { createJwksAdapter } from '../../src/services/auth/jwks-adapter';
import { createCmTenant, putCmWorkspaceMember, setCmMembershipState } from '../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../src/services/workspace-service';
import { cleanupAuthData, createTestUser } from '../utils/auth-helper';
import { ensureSigningKey } from '../utils/oauth-consent-flow';
import { cmDeleteTenants } from '../utils/cm-identity-test-store';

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
    scope = method === 'GET' ? 'git:live:read' : 'git:live:write', audience = resource, tid = PLATFORM_TENANT_ID) => {
    const service = createJwksService({
      clock: { now: () => new Date(), addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000) },
      jwksPort: createJwksAdapter(),
    });
    const jwt = await service.signJwt({ client_id: 'h2a-cli', scope, tid },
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

  it('checks credentials, audience, scopes, membership and binding before a disabled capability', async () => {
    vi.stubEnv('LIVE_GIT_ENABLED', 'true');
    const challenge = await app.request(resource + '/git/v1' + path);
    expect(challenge.status).toBe(401);
    expect(challenge.headers.get('www-authenticate')).toContain('sentropic-product');
    expect((await request(path, 'GET', undefined, 'git:live:write')).status).toBe(403);
    expect((await request(path, 'GET', undefined, 'git:live:read', resource + '/mcp')).status).toBe(403);
    expect((await request(path, 'POST', declaration(), 'git:live:read')).status).toBe(403);
    expect((await request(path + '?workspaceId=unknown')).status).toBe(403);
    for (const flag of ['true', '0', undefined]) {
      vi.stubEnv('LIVE_GIT_ENABLED', flag);
      for (const response of [await request(path), await request(path, 'POST', declaration())]) {
        expect(response.status).toBe(501);
        expect(await response.json()).toMatchObject({ status: 'unsupported',
          unsupported: { code: 'UNSUPPORTED_CAPABILITY', reason: 'live_git_storage_disabled' } });
      }
    }
    await db.update(workspaces).set({ type: 'neutral' }).where(eq(workspaces.id, workspaceId));
    expect(await (await request(path, 'POST', declaration())).json()).toMatchObject({
      error: { code: 'WORKSPACE_NOT_CODE_TYPE' },
    });
    sub = (await createTestUser({ withWorkspace: false, withSession: false })).id;
    expect((await request(path)).status).toBe(403);
  });

  it('keeps declarations closed and rejects missing or ambiguous identity', async () => {
    for (const invalid of [{ oidAlgorithm: 'sha1' }, { declarationRevision: 2 }, { principal: sub },
      { serverIssuer: issuer }, { tenant: PLATFORM_TENANT_ID }, { bindingRevision: undefined },
      { bindingRevision: 2 }, { authorizedRoots: [] }, { identityUncertainty: ['shallow_history'] },
      { identityUncertainty: ['missing_history', 'missing_history'] }]) {
      const response = await request(path, 'POST', { ...declaration(), ...invalid });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'INVALID_DECLARATION' } });
    }
    const body = { ...declaration(), identityUncertainty: [], hostFingerprint: 'local-fingerprint' };
    expect((await request(path, 'POST', body)).status).toBe(201);
    expect(await (await request(path, 'POST', body)).json()).toMatchObject({
      error: { code: 'DECLARATION_ALREADY_EXISTS' },
    });
  });

  it('checks every purge acknowledgement and distinguishes missing, stale and withdrawn', async () => {
    const withdraw = (body: unknown) => request(path + '/' + declarationId + '/withdraw', 'POST', body);
    expect((await withdraw(withdrawal)).status).toBe(404);
    await request(path, 'POST', declaration());
    for (const key of Object.keys(purge)) {
      const invalid = await withdraw({ ...withdrawal, requestPrivatePurge: { ...purge, [key]: false } });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'INVALID_WITHDRAWAL' } });
    }
    const stale = await withdraw({ ...withdrawal, declarationRevision: 2 });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'DECLARATION_REVISION_CONFLICT' } });
    expect((await withdraw(withdrawal)).status).toBe(200);
    const repeated = await withdraw(withdrawal);
    expect(repeated.status).toBe(409);
    expect(await repeated.json()).toMatchObject({ error: { code: 'DECLARATION_ALREADY_WITHDRAWN' } });
    const list = path + '?workspaceId=' + workspaceId;
    expect((await (await request(list)).json()).items).toEqual([]);
    expect((await (await request(list + '&includeWithdrawn=true')).json()).items)
      .toMatchObject([{ state: 'withdrawn' }]);
    expect((await request('/status?workspaceId=' + workspaceId)).status).toBe(404);
  });

  it('requires a fresh revision on every binding touch including the same workspace', async () => {
    const initial = { ...declaration(), serverWorkspaceId: undefined, bindingRevision: undefined };
    expect((await request(path, 'POST', initial)).status).toBe(201);
    const patch = (expectedDeclarationRevision: number, bindingRevision?: number) =>
      request(path + '/' + declarationId, 'PATCH', { ...tuple, expectedDeclarationRevision,
        patch: { serverWorkspaceId: workspaceId, bindingRevision } });
    expect((await patch(1, 2)).status).toBe(409);
    expect((await patch(1, 1)).status).toBe(200);
    for (const revision of [undefined, 1]) {
      const response = await patch(2, revision);
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: 'BINDING_REVISION_CONFLICT' } });
    }
    expect((await patch(2, 5)).status).toBe(200);
  });

  it('rejects invalid cursors, unknown filters and non-canonical query types', async () => {
    for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'includeWithdrawn=0', 'oidAlgorithm=sha1']) {
      expect((await request(path + '?' + query)).status).toBe(400);
    }
    for (const cursor of ['', 'forged', 'x'.repeat(1025)]) {
      const result = await request(path + '?cursor=' + cursor);
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
    }
  });

  it('requires an editor on both bindings for another principal and keeps the owner', async () => {
    expect((await request(path, 'POST', declaration())).status).toBe(201);
    const owner = sub;
    const other = await createTestUser({ withWorkspace: true, withSession: false, role: 'guest' });
    sub = other.id;
    const target = other.workspaceId!;
    await db.update(workspaces).set({ type: 'code' }).where(eq(workspaces.id, target));
    await putCmWorkspaceMember(target, owner, 'editor');
    const revise = () => request(path + '/' + declarationId, 'PATCH', { ...tuple,
      expectedDeclarationRevision: 1, patch: { serverWorkspaceId: target, bindingRevision: 2 } });
    const withdraw = () => request(path + '/' + declarationId + '/withdraw', 'POST', withdrawal);
    expect((await request('/status?workspaceId=' + workspaceId)).status).toBe(403);
    expect((await (await request(path)).json()).items).toEqual([]);
    await putCmWorkspaceMember(workspaceId, sub, 'viewer');
    expect((await request('/status?workspaceId=' + workspaceId)).status).toBe(200);
    expect((await (await request(path)).json()).items).toMatchObject([{ declarationId }]);
    vi.stubEnv('LIVE_GIT_ENABLED', '0');
    for (const response of [await revise(), await withdraw()]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: 'DECLARATION_FORBIDDEN' } });
    }
    await putCmWorkspaceMember(workspaceId, sub, 'editor');
    expect(await (await revise()).json()).toMatchObject({ error: { code: 'INSUFFICIENT_WORKSPACE_ROLE' } });
    vi.stubEnv('LIVE_GIT_ENABLED', '1');
    await putCmWorkspaceMember(target, sub, 'admin');
    expect((await revise()).status).toBe(200);
    const [row] = await db.select().from(liveGitDeclarations).where(eq(liveGitDeclarations.declarationKey,
      JSON.stringify(['declaration', PLATFORM_TENANT_ID, declarationId, tuple.cloneId, tuple.worktreeId])));
    expect(row.payload).toMatchObject({ principal: owner, tenant: PLATFORM_TENANT_ID, serverWorkspaceId: target });
    expect((await request(path + '/' + declarationId + '/withdraw', 'POST',
      { ...withdrawal, declarationRevision: 2 })).status).toBe(200);
  });

  it('prevents another principal from revising or withdrawing an unbound declaration', async () => {
    const unbound = { ...declaration(), serverWorkspaceId: undefined, bindingRevision: undefined };
    expect((await request(path, 'POST', unbound)).status).toBe(201);
    sub = (await createTestUser({ withWorkspace: true, withSession: false, role: 'editor' })).id;
    const item = path + '/' + declarationId;
    expect((await request(item, 'PATCH', { ...tuple, expectedDeclarationRevision: 1,
      patch: { authorizedRoots: ['/new'] } })).status).toBe(403);
    expect((await request(item + '/withdraw', 'POST', withdrawal)).status).toBe(403);
  });

  it('hides an existing tuple from the same principal using a different approved tenant', async () => {
    const tid = 'team-' + crypto.randomUUID();
    await createCmTenant({ tenantId: tid });
    try {
      await setCmMembershipState(sub, tid, { status: 'approved', decidedBy: sub });
      expect((await request(path, 'POST', declaration())).status).toBe(201);
      const url = path + '/' + declarationId;
      for (const response of [
        await request(url, 'PATCH', { ...tuple, expectedDeclarationRevision: 1, patch: { authorizedRoots: ['/x'] } },
          'git:live:write', resource, tid),
        await request(url + '/withdraw', 'POST', withdrawal, 'git:live:write', resource, tid),
      ]) {
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: 'DECLARATION_NOT_FOUND' } });
      }
    } finally {
      await cmDeleteTenants([tid]);
    }
  });

  it('enforces Git Live scopes on MCP calls and round-trips all five tools when authorized', async () => {
    vi.stubEnv('MCP_RESOURCE_SERVER_ENABLED', '1');
    const metadata = await app.request('/api/v1/mcp/.well-known/oauth-protected-resource');
    const mcp = await metadata.json();
    const jwks = createJwksService({
      clock: { now: () => new Date(), addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000) },
      jwksPort: createJwksAdapter(),
    });
    const signMcp = (scope: string, subject = sub) => jwks.signJwt(
      { client_id: 'h2a-cli', scope, tid: PLATFORM_TENANT_ID },
      { issuer: mcp.authorization_servers[0], audience: mcp.resource, expiresAt: new Date(Date.now() + 60_000),
        jti: crypto.randomUUID(), subject, type: 'JWT' },
    );
    const callWith = async (jwt: string, name: string, args: unknown, isError = false, ws = workspaceId) => {
      const response = await app.request('/api/v1/mcp', { method: 'POST',
        headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, workspaceRef: ws, arguments: args } }) });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError).toBe(isError);
      return JSON.parse(result.content[0].text);
    };
    const invokeOnly = await signMcp('mcp:tools:invoke');
    const readJwt = await signMcp('mcp:tools:invoke git:live:read');
    const writeJwt = await signMcp('mcp:tools:invoke git:live:write');

    for (const [name, args] of [
      ['git_live_declare', declaration()],
      ['git_live_revise', { declarationId, ...tuple, expectedDeclarationRevision: 1, patch: { authorizedRoots: ['/x'] } }],
      ['git_live_withdraw', { ...withdrawal, declarationId }],
      ['git_live_declarations_list', {}],
      ['git_live_status', {}],
    ] as const) {
      expect(await callWith(invokeOnly, name, args, true)).toEqual({ error: 'access_denied' });
    }
    expect(await callWith(readJwt, 'git_live_declare', declaration(), true)).toEqual({ error: 'access_denied' });
    expect((await callWith(readJwt, 'git_live_declarations_list', {})).items).toEqual([]);
    expect(await callWith(writeJwt, 'git_live_declarations_list', {}, true)).toEqual({ error: 'access_denied' });

    const call = async (name: string, args: unknown, isError = false) => {
      const jwt = name === 'git_live_declarations_list' || name === 'git_live_status' ? readJwt : writeJwt;
      const payload = await callWith(jwt, name, args, isError);
      expect(payload.apiVersion).toBe('sentropic.product/v1');
      return payload;
    };
    expect((await call('git_live_declare', declaration())).declaration.declarationRevision).toBe(1);
    expect((await call('git_live_revise', { declarationId, ...tuple, expectedDeclarationRevision: 1,
      patch: { authorizedRoots: ['/other'] } })).declaration.declarationRevision).toBe(2);
    expect((await call('git_live_declarations_list', {})).items).toMatchObject([{ declarationId }]);
    const status = await call('git_live_status', {});
    expect(status.freshness).toMatchObject(pending);
    expect(status.repository).toMatchObject({ declarationId, ...tuple, receipt: null, headRef: null,
      dirtySummary: { available: false, stagedCount: null }, indexedCommitCount: null });
    expect(JSON.stringify(status)).not.toContain('/other');
    const removed = await call('git_live_withdraw', { ...withdrawal, declarationId, declarationRevision: 2 });
    expect(removed.withdrawal.committedHistoryPreserved).toBe(true);
    expect((await call('git_live_status', {}, true)).error.code).toBe('WORKSPACE_NOT_DECLARED');
  });

  it('binds workspaceRef on MCP writes while keeping the editor-role check', async () => {
    vi.stubEnv('MCP_RESOURCE_SERVER_ENABLED', '1');
    const other = await createTestUser({ withWorkspace: true, withSession: false, role: 'editor' });
    const otherWorkspaceId = other.workspaceId!;
    const otherDeclarationId = 'decl:' + crypto.randomUUID();
    await db.update(workspaces).set({ type: 'code' }).where(eq(workspaces.id, otherWorkspaceId));
    await putCmWorkspaceMember(otherWorkspaceId, sub, 'editor');
    await putCmWorkspaceMember(workspaceId, other.id, 'viewer');

    const metadata = await app.request('/api/v1/mcp/.well-known/oauth-protected-resource');
    const mcp = await metadata.json();
    const jwks = createJwksService({
      clock: { now: () => new Date(), addSeconds: (date, seconds) => new Date(date.getTime() + seconds * 1000) },
      jwksPort: createJwksAdapter(),
    });
    const signWrite = (subject: string) => jwks.signJwt(
      { client_id: 'h2a-cli', scope: 'mcp:tools:invoke git:live:write', tid: PLATFORM_TENANT_ID },
      { issuer: mcp.authorization_servers[0], audience: mcp.resource, expiresAt: new Date(Date.now() + 60_000),
        jti: crypto.randomUUID(), subject, type: 'JWT' },
    );
    const callWrite = async (jwt: string, name: string, args: unknown, ws: string, isError = true) => {
      const response = await app.request('/api/v1/mcp', { method: 'POST',
        headers: { authorization: 'Bearer ' + jwt, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name, workspaceRef: ws, arguments: args } }) });
      expect(response.status).toBe(200);
      const { result } = await response.json();
      expect(result.isError).toBe(isError);
      return JSON.parse(result.content[0].text);
    };

    try {
      const ownerJwt = await signWrite(sub);
      const viewerJwt = await signWrite(other.id);

      // Declare in another workspace or unbound from a workspace-scoped MCP session is refused.
      expect((await callWrite(ownerJwt, 'git_live_declare',
        { ...declaration(), serverWorkspaceId: otherWorkspaceId }, workspaceId)).error.code)
        .toBe('WORKSPACE_FORBIDDEN');
      expect((await callWrite(ownerJwt, 'git_live_declare',
        { ...declaration(), serverWorkspaceId: undefined, bindingRevision: undefined }, workspaceId)).error.code)
        .toBe('WORKSPACE_FORBIDDEN');

      // Editor-role check still refuses a viewer declaring in the session's own workspace.
      expect((await callWrite(viewerJwt, 'git_live_declare',
        { ...declaration(), declarationId: otherDeclarationId }, workspaceId)).error.code)
        .toBe('INSUFFICIENT_WORKSPACE_ROLE');

      // Declare in both workspaces legitimately, then verify cross-workspace revise/withdraw are refused.
      expect((await callWrite(ownerJwt, 'git_live_declare', declaration(), workspaceId, false))
        .declaration.declarationRevision).toBe(1);
      expect((await callWrite(ownerJwt, 'git_live_declare',
        { ...declaration(), declarationId: otherDeclarationId, serverWorkspaceId: otherWorkspaceId },
        otherWorkspaceId, false)).declaration.declarationRevision).toBe(1);

      expect((await callWrite(ownerJwt, 'git_live_revise', {
        declarationId: otherDeclarationId, ...tuple, expectedDeclarationRevision: 1,
        patch: { authorizedRoots: ['/cross'] },
      }, workspaceId)).error.code).toBe('WORKSPACE_FORBIDDEN');
      expect((await callWrite(ownerJwt, 'git_live_revise', {
        declarationId, ...tuple, expectedDeclarationRevision: 1,
        patch: { serverWorkspaceId: otherWorkspaceId, bindingRevision: 2 },
      }, workspaceId)).error.code).toBe('WORKSPACE_FORBIDDEN');
      expect((await callWrite(ownerJwt, 'git_live_withdraw',
        { ...withdrawal, declarationId: otherDeclarationId }, workspaceId)).error.code)
        .toBe('WORKSPACE_FORBIDDEN');

      // Viewer on workspaceId still cannot revise or withdraw another owner's declaration.
      expect((await callWrite(viewerJwt, 'git_live_revise', {
        declarationId, ...tuple, expectedDeclarationRevision: 1, patch: { authorizedRoots: ['/viewer'] },
      }, workspaceId)).error.code).toBe('DECLARATION_FORBIDDEN');
      expect((await callWrite(viewerJwt, 'git_live_withdraw',
        { ...withdrawal, declarationId }, workspaceId)).error.code).toBe('DECLARATION_FORBIDDEN');
    } finally {
      await db.delete(liveGitDeclarations).where(eq(liveGitDeclarations.declarationKey,
        JSON.stringify(['declaration', PLATFORM_TENANT_ID, otherDeclarationId, tuple.cloneId, tuple.worktreeId])));
    }
  });

  it('paginates newest first and rejects tampering or replay against different filters', async () => {
    const second = 'decl:' + crypto.randomUUID();
    const list = path + '?workspaceId=' + workspaceId + '&limit=1';
    try {
      expect((await request(path, 'POST', declaration())).status).toBe(201);
      expect((await request(path, 'POST', { ...declaration(), declarationId: second })).status).toBe(201);
      const firstPage = await (await request(list)).json();
      expect(firstPage.items).toMatchObject([{ declarationId: second }]);
      expect(firstPage.page).toMatchObject({ limit: 1, hasMore: true, pinnedGenerationId: null });
      const cursor = firstPage.page.nextCursor;
      expect(cursor.length).toBeLessThanOrEqual(1024);
      const lastPage = await (await request(list + '&cursor=' + cursor)).json();
      expect(lastPage.items).toMatchObject([{ declarationId }]);
      expect(lastPage.page).toMatchObject({ cursor, hasMore: false, nextCursor: null });
      for (const suffix of ['&cursor=' + cursor + 'x', '&includeWithdrawn=true&cursor=' + cursor]) {
        expect((await (await request(list + suffix)).json()).error.code).toBe('INVALID_CURSOR');
      }
      const status = '/status?workspaceId=' + workspaceId;
      for (const mismatch of ['worktreeId=wt:other', 'cloneId=clone:other', 'declarationId=decl:other']) {
        expect((await request(status + '&' + mismatch)).status).toBe(404);
      }
    } finally {
      await db.delete(liveGitDeclarations).where(eq(liveGitDeclarations.declarationKey,
        JSON.stringify(['declaration', PLATFORM_TENANT_ID, second, tuple.cloneId, tuple.worktreeId])));
    }
  });
});
