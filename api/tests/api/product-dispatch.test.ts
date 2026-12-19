import { createProductGit } from '../../src/routes/namespaces/product-git';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { compileArtifactsProfile, RADAR_ARTIFACTS_PROFILE } from '@sentropic/artifacts/mcp-core';
import { createArtifactTransport, createMcpHostTransportDispatcher } from '../../src/services/artifacts/transport';
import { APP_P1_MANIFEST_DIGEST } from '../../src/services/mcp/cluster-registry';
import { createRegistryDispatchRouter, type RegistryDispatchPorts } from '../../src/services/mcp/registry-dispatch';
import { createProductMcpRunner, productMcpRegistration, PRODUCT_MCP_MANIFEST_DIGEST,
  PRODUCT_PROVIDER_ID, PRODUCT_TOOL_NAMES } from '../../src/services/mcp/product-provider';
import { PRODUCT_API_VERSION } from '../../src/services/product/envelope';
import { productBackendStates } from '../../src/services/product/doctor';
import { currentFreshness } from '../../src/services/product/freshness';

const identity = { subject: 'alice', tenantId: 'team', clientId: 'h2a-cli', credentialId: 'credential' };
const scopes = ['mcp:tools:invoke'];
const bind = vi.fn(async () => { throw new Error('disabled host reached'); });
const artifacts = createArtifactTransport({ profile: compileArtifactsProfile(RADAR_ARTIFACTS_PROFILE), bind }, {
  enabled: () => false,
  registrations: [productMcpRegistration],
  selection: ['sentropic.artifacts', PRODUCT_PROVIDER_ID],
  configurations: { 'sentropic.artifacts': {}, [PRODUCT_PROVIDER_ID]: {} },
  compatibility: {
    'sentropic.artifacts': { manifestDigest: APP_P1_MANIFEST_DIGEST },
    [PRODUCT_PROVIDER_ID]: { manifestDigest: PRODUCT_MCP_MANIFEST_DIGEST },
  },
});
const provider = createProductMcpRunner({
  server: () => ({ apiVersion: PRODUCT_API_VERSION, clusterId: null, runtimeGenerationId: 'runtime', modules: [] }),
  tenant: async (_, tid) => tid === 'team' ? 'tenant-id' : null,
  role: async (_, workspace) => workspace === 'forbidden' ? null : 'viewer',
  backends: () => productBackendStates({}),
  freshness: () => currentFreshness(),
  apps: () => [],
  cursorSecret: 'cursor-secret-for-tests',
}, createProductGit);
const dispatcher = createMcpHostTransportDispatcher({
  registry: artifacts.ready, artifacts, providers: { [PRODUCT_PROVIDER_ID]: provider },
});
const authenticate = vi.fn<RegistryDispatchPorts['authenticate']>(async (_, required, workspace, options) =>
  ({ identity, workspaceId: workspace ?? (options?.allowNoWorkspace ? '' : 'default'), scopes: required }));
const app = new Hono().route('/api/v1/mcp', createRegistryDispatchRouter({
  transport: async () => dispatcher, enabled: () => true, authorize: async () => ({ allowed: true }),
  workspaces: async () => ({ workspaces: [] }), authenticate,
}));
const call = (name: string, args: unknown, workspaceRef?: unknown, query = '') =>
  app.request('/api/v1/mcp' + query, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, workspaceRef },
  }) });

describe('product registry dispatch', () => {
  it('publishes product tools with discovery alone and keeps disabled providers hidden', async () => {
    const tools = await dispatcher.discover(identity, '', ['mcp:discover']);
    expect(tools.map(tool => tool.name).sort()).toEqual([...PRODUCT_TOOL_NAMES].sort());
    expect(await dispatcher.discover(identity, '', scopes)).toEqual([]);
    expect((await dispatcher.invoke(identity, '', ['mcp:discover'], PRODUCT_TOOL_NAMES[0], {})).status).toBe(403);
    expect((await dispatcher.invoke(identity, '', scopes, 'engram_memory_search', {})).status).toBe(404);
    expect((await dispatcher.invoke(identity, 'w', [], 'artifacts_list', {})).status).toBe(403);
    expect((await dispatcher.invoke(identity, 'w', scopes, 'artifacts_list', {})).status).toBe(501);
    expect((await artifacts.http(identity, 'w', { method: 'POST', path: '/unknown' })).status).toBe(404);
    expect((await artifacts.http(identity, 'w', { method: 'POST', path: '/ensure' })).status).toBe(501);
    expect(bind).not.toHaveBeenCalled();
  });

  it('enforces read-only policy and MCP scope for Git Live tools', async () => {
    const reader = { ...identity, clientId: 'sentropic-mcp' };
    const names = (await dispatcher.discover(reader, 'w', ['mcp:discover'])).map(tool => tool.name);
    expect(names).toContain('git_live_status');
    expect(names).toContain('git_live_declarations_list');
    for (const name of ['git_live_declare', 'git_live_revise', 'git_live_withdraw']) {
      expect(names).not.toContain(name);
      expect((await dispatcher.invoke(reader, 'w', [...scopes, 'git:live:write'], name, {})).status).toBe(403);
      expect((await dispatcher.invoke(identity, 'w', ['git:live:write'], name, {})).status).toBe(403);
      expect((await dispatcher.invoke(identity, 'w', scopes, name, {})).status).toBe(403);
      expect((await dispatcher.invoke(identity, 'w', [...scopes, 'git:live:read'], name, {})).status).toBe(403);
    }
    for (const name of ['git_live_declarations_list', 'git_live_status']) {
      expect((await dispatcher.invoke(identity, 'w', scopes, name, {})).status).toBe(403);
      expect((await dispatcher.invoke(identity, 'w', [...scopes, 'git:live:write'], name, {})).status).toBe(403);
    }
    for (const name of ['git_live_declare', 'git_live_revise', 'git_live_withdraw',
      'git_live_declarations_list', 'git_live_status']) {
      const gitScope = name === 'git_live_declarations_list' || name === 'git_live_status'
        ? 'git:live:read' : 'git:live:write';
      authenticate.mockResolvedValueOnce({ identity, workspaceId: 'w', scopes: [...scopes, gitScope] });
      const response = await call(name, { oidAlgorithm: 'sha1' }, 'w');
      expect(response.headers.get('x-sentropic-api-version')).toBe(PRODUCT_API_VERSION);
      const { result } = await response.json();
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'error',
        error: { code: name === 'git_live_withdraw' ? 'INVALID_WITHDRAWAL' : 'INVALID_DECLARATION' } });
    }
  });

  it('runs without a default workspace and returns the product headers and envelope', async () => {
    const response = await call('product_doctor_status', {});
    expect(response.headers.get('x-sentropic-api-version')).toBe(PRODUCT_API_VERSION);
    const { result } = await response.json();
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      apiVersion: PRODUCT_API_VERSION, identity: { workspaceId: null, workspaceRole: null },
    });
    const list = await call('product_apps_list', {}, 'forbidden');
    expect(JSON.parse((await list.json()).result.content[0].text).error.code).toBe('WORKSPACE_FORBIDDEN');
  });

  it('rejects all invalid workspace sources before authentication, including repeated query parameters', async () => {
    authenticate.mockClear();
    for (const name of ['product_doctor_status', 'artifacts_list']) {
      for (const response of [await call(name, { workspaceId: 'w' }, 'other'),
        await call(name, {}, undefined, '?workspace_id=w&workspace_id=other'),
        await call(name, {}, null), await call(name, { workspaceId: ' ' }), await call(name, {}, 'x'.repeat(129))]) {
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: { code: -32602 } });
      }
    }
    expect(authenticate).not.toHaveBeenCalled();
  });

  it('reports closed MCP input errors and stale tenant grants in the product envelope', async () => {
    for (const args of [{ limit: 0 }, { limit: '1' }, { status: 'broken' }, { cursor: '' }, []]) {
      const { result } = await (await call('product_apps_list', args)).json();
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'error', apiVersion: PRODUCT_API_VERSION });
    }
    const stale = await dispatcher.invoke({ ...identity, tenantId: 'revoked' }, '', scopes, 'product_doctor_status', {});
    expect(stale.status).toBe(403);
  });
});
