import { Hono, type MiddlewareHandler } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  createRemoteWorkspaceVerifyRouter,
  parseRemoteWorkspaceVerifyAllowlist,
} from '../../src/routes/remote-workspace-verify';

function serviceGuard(clientId?: string): MiddlewareHandler {
  return async (c, next) => {
    if (clientId) c.set('serviceClient', { clientId, scopes: ['remote:workspace-verify'], jkt: null });
    await next();
  };
}

function mount(options: Parameters<typeof createRemoteWorkspaceVerifyRouter>[0]) {
  const app = new Hono();
  app.route('/api/v1', createRemoteWorkspaceVerifyRouter(options));
  return app;
}

describe('parseRemoteWorkspaceVerifyAllowlist', () => {
  it('fails closed on missing, empty, malformed or non-object JSON', () => {
    expect(parseRemoteWorkspaceVerifyAllowlist(undefined)).toBeNull();
    expect(parseRemoteWorkspaceVerifyAllowlist('   ')).toBeNull();
    expect(parseRemoteWorkspaceVerifyAllowlist('{bad')).toBeNull();
    expect(parseRemoteWorkspaceVerifyAllowlist('["a"]')).toBeNull();
  });

  it('parses valid client-to-tenant bindings and drops malformed entries', () => {
    expect(parseRemoteWorkspaceVerifyAllowlist(JSON.stringify({
      'remote-broker': ['sentropic', 'acme'],
      'bad client': ['sentropic'],
      empty: [],
    }))).toEqual({
      'remote-broker': ['sentropic', 'acme'],
    });
  });
});

describe('GET /api/v1/workspaces/:id/remote-verify', () => {
  it('returns 400 on missing or invalid query parameters', async () => {
    const app = mount({ guard: serviceGuard('remote-broker'), allowlist: { 'remote-broker': ['t-1'] } });
    const res = await app.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1');
    expect(res.status).toBe(400);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('returns 403 when serviceClient is missing', async () => {
    const app = mount({ guard: serviceGuard(undefined), allowlist: { 'remote-broker': ['t-1'] } });
    const res = await app.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1');
    expect(res.status).toBe(403);
  });

  it('fails closed with 403 when allowlist is missing or tenant is not bound to the client', async () => {
    const verify = vi.fn(async () => null);
    const unconfigured = mount({ guard: serviceGuard('remote-broker'), allowlist: null, verify });
    expect((await unconfigured.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1')).status).toBe(403);

    const bound = mount({ guard: serviceGuard('remote-broker'), allowlist: { 'remote-broker': ['t-1'] }, verify });
    expect((await bound.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-other')).status).toBe(403);
    expect(verify).not.toHaveBeenCalled();
  });

  it('returns 200 with verified workspaceId and name when tenant, client and authority pass', async () => {
    const verify = vi.fn(async () => ({ workspaceId: 'ws-1', name: 'Alpha Workspace' }));
    const app = mount({ guard: serviceGuard('remote-broker'), allowlist: { 'remote-broker': ['t-1'] }, verify });
    const res = await app.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ workspaceId: 'ws-1', name: 'Alpha Workspace' });
    expect(verify).toHaveBeenCalledWith({ principalId: 'u-1', tenantId: 't-1', workspaceId: 'ws-1' });
  });

  it('returns 404 on denied or mismatched authority result and 503 on error', async () => {
    const denied = mount({ guard: serviceGuard('remote-broker'), allowlist: { 'remote-broker': ['t-1'] }, verify: async () => null });
    expect((await denied.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1')).status).toBe(404);

    const mismatch = mount({
      guard: serviceGuard('remote-broker'),
      allowlist: { 'remote-broker': ['t-1'] },
      verify: async () => ({ workspaceId: 'ws-other', name: 'Wrong' }),
    });
    expect((await mismatch.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1')).status).toBe(404);

    const failing = mount({
      guard: serviceGuard('remote-broker'),
      allowlist: { 'remote-broker': ['t-1'] },
      verify: async () => { throw new Error('db down'); },
    });
    expect((await failing.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-1')).status).toBe(503);
  });

  it('binds the allowlist read from REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON to the client tenant', async () => {
    const verify = vi.fn(async () => ({ workspaceId: 'ws-1', name: 'Alpha Workspace' }));
    const previous = process.env.REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON;
    process.env.REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON = JSON.stringify({ 'remote-verifier': ['t-x'] });
    try {
      // allowlist option left undefined: the route reads the env at request time.
      const app = mount({ guard: serviceGuard('remote-verifier'), verify });
      const accepted = await app.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-x');
      expect(accepted.status).toBe(200);
      expect(verify).toHaveBeenCalledWith({ principalId: 'u-1', tenantId: 't-x', workspaceId: 'ws-1' });

      const refused = await app.request('/api/v1/workspaces/ws-1/remote-verify?principalId=u-1&tenantId=t-other');
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: 'forbidden_tenant' });
      expect(verify).toHaveBeenCalledTimes(1);
    } finally {
      if (previous === undefined) delete process.env.REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON;
      else process.env.REMOTE_WORKSPACE_VERIFY_CLIENTS_JSON = previous;
    }
  });
});
