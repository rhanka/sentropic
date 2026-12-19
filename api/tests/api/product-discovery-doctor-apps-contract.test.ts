import { describe, expect, it } from 'vitest';
import { createProductDiscoveryRouter } from '../../src/routes/namespaces/product-discovery';
import { createProductRouter } from '../../src/routes/namespaces/product';
import { currentFreshness } from '../../src/services/product/freshness';
import { productBackendStates } from '../../src/services/product/doctor';
import { createProductMcpManifest } from '../../src/services/mcp/product-provider';

const origin = 'https://api.example.com';
const config = { clusterId: '538dc9f2-c423-4ae6-ab92-0d42e16c1140', clusterOrigin: origin, issuer: origin };
const discovery = createProductDiscoveryRouter({ resolve: () => config });
const member = { sub: 'alice', tid: 'team', clientId: 'h2a-cli', jti: 'id', jkt: null, scopes: ['product:read'] };
const product = createProductRouter({
  authenticate: async () => ({ ok: true, principal: member }),
  tenant: async (_, tid) => tid,
  role: async (_, id) => id === 'member' ? 'viewer' : null,
  server: () => ({ clusterId: config.clusterId, apiVersion: 'sentropic.product/v1',
    runtimeGenerationId: 'runtime', modules: [] }),
  backends: () => productBackendStates({}),
  freshness: () => currentFreshness(),
  apps: () => ['member', 'other'].map(workspaceId => ({
    appInstanceId: workspaceId, appSlug: 'pages', displayName: 'Pages',
    workspaceId, tenantId: 'team', environment: 'prod' as const, controlEnvironment: 'prod' as const,
    availability: 'unsupported' as const, unsupportedReason: 'unwired', mcpResource: null,
    webUrl: null, capabilities: [], freshness: null,
  })),
  cursorSecret: 'product-contract-test-key',
});

describe('product-discovery-doctor-apps-contract', () => {
  it('separates the six pairing scopes from all seven accepted product scopes', async () => {
    const response = await discovery.request(origin + '/sentropic-cluster');
    expect((await response.json()).services.product.scopes).toEqual([
      'product:read', 'git:live:read', 'git:live:write', 'memory:read', 'remote:read', 'pages:read',
    ]);
  });

  it('refuses insecure metadata origins, including loopback', async () => {
    const local = createProductDiscoveryRouter({ resolve: () => ({
      ...config, clusterOrigin: 'http://localhost', issuer: 'http://localhost',
    }) });
    const response = await local.request(origin + '/oauth-protected-resource/api/v1');
    expect(response.status).toBe(503);
  });

  it('checks workspaceId and rejects unknown doctor parameters', async () => {
    expect((await product.request('/doctor?workspaceId=other')).status).toBe(403);
    expect((await product.request('/doctor?unexpected=true')).status).toBe(400);
    const response = await product.request('/doctor?workspaceId=member');
    expect((await response.json()).identity).toMatchObject({ workspaceId: 'member', workspaceRole: 'viewer' });
  });

  it('filters by membership before pagination and omits internal routing fields', async () => {
    const response = await product.request('/apps?limit=1');
    expect(await response.json()).toMatchObject({ items: [{ appInstanceId: 'member' }], page: { hasMore: false } });
    const items = (await (await product.request('/apps')).json()).items;
    expect(items[0]).not.toHaveProperty('tenantId');
    expect(items[0]).not.toHaveProperty('workspaceId');
    expect((await product.request('/apps?status=available&cursor=invalid')).status).toBe(400);
  });

  it('declares the product envelope for both tools under the separate app id', () => {
    const manifest = createProductMcpManifest();
    expect(manifest.appId).toBe('sentropic-product');
    for (const tool of manifest.tools) {
      expect(tool.outputSchema).toMatchObject({ properties: {
        apiVersion: { const: 'sentropic.product/v1' }, schemaVersion: { const: 1 },
        requestId: { type: 'string' }, generatedAt: { type: 'string' },
      } });
    }
  });
});
