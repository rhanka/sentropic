import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { PRODUCT_BASE_PATH, PRODUCT_PATHS, createProductRouter } from '../../src/routes/namespaces/product';
import type { ProductAuthOutcome } from '../../src/routes/namespaces/product-auth';
import { PRODUCT_API_VERSION } from '../../src/services/product/envelope';
import { currentFreshness } from '../../src/services/product/freshness';
import { PRODUCT_DOCTOR_APPS, productBackendStates } from '../../src/services/product/doctor';
import { buildProductApps, displayNameForSlug, parseProductAppsStatus,
  type ProductCatalogApp } from '../../src/services/product/apps-catalog';
import { createCursorCodec } from '../../src/services/product/cursor';
// CLI5 Interfaces 2 & 3: the doctor is a status probe (200 + per-app `unsupported`, never 501) and
// the app catalog is a member-accessible, keyset-paginated read. Auth refuses before both.
const now = new Date('2026-12-18T12:00:00.000Z');
const codec = createCursorCodec('cursor-secret-for-tests');
const freshness = currentFreshness();
const app = (overrides: Partial<ProductCatalogApp> = {}): ProductCatalogApp => ({
  appInstanceId: '00000000-0000-4000-8000-000000000001',
  appSlug: 'pages',
  displayName: 'Pages',
  environment: 'prod',
  controlEnvironment: 'prod',
  availability: 'available',
  unsupportedReason: null,
  mcpResource: 'https://pages.example.com/api/v1/mcp/apps/pages',
  webUrl: 'https://pages.example.com',
  capabilities: ['artifacts_publish'],
  freshness,
  tenantId: 'tenant-1',
  workspaceId: 'workspace-1',
  ...overrides,
});
const principal = (outcome?: ProductAuthOutcome) => async (): Promise<ProductAuthOutcome> => outcome ?? {
  ok: true,
  principal: { sub: 'user-1', tid: 'tenant-1', clientId: 'h2a-cli',
    scopes: ['product:read'], jti: 'jti-1', jkt: null },
};
const router = (options: {
  auth?: ProductAuthOutcome;
  role?: 'editor' | null;
  apps?: readonly ProductCatalogApp[];
} = {}) => new Hono().route(PRODUCT_BASE_PATH, createProductRouter({
  authenticate: principal(options.auth),
  tenant: async (_, tid) => tid,
  role: async () => (options.role === undefined ? 'editor' : options.role),
  server: () => ({ apiVersion: PRODUCT_API_VERSION, clusterId: '538dc9f2-c423-4ae6-ab92-0d42e16c1140',
    runtimeGenerationId: 'gen:1234567890', modules: [{ namespace: '/health', enabled: true }] }),
  backends: () => productBackendStates({}),
  freshness: () => freshness,
  apps: () => options.apps ?? [app()],
  cursorSecret: 'cursor-secret-for-tests',
  now: () => now,
}));
describe('product doctor projection', () => {
  it('keeps unbound capabilities unsupported even if flags are set', () => {
    const off = productBackendStates({});
    expect(Object.keys(off)).toEqual([...PRODUCT_DOCTOR_APPS]);
    expect(off.git.status).toBe('unsupported');
    expect(off.git.code).toBe('live_git_storage_disabled');
    expect(off.memory.code).toBe('memory_backend_unbacked');
    expect(off.auth.status).toBe('ok');
    const on = productBackendStates({ LIVE_GIT_ENABLED: '1', MEMORY_HOST_KERNEL_ENABLED: '1',
      REMOTE_ACTION_ENABLED: '1', CM_PER_APP_MCP_ENABLED: '1', MCP_RESOURCE_SERVER_ENABLED: '1' });
    expect(on.git.reason).toBe('gl6_storage_pending');
    expect(on.memory.status).toBe('unsupported');
    expect(on.pages.status).toBe('unsupported');
  });

});
describe('GET /api/v1/product/doctor', () => {
  it('answers with the product envelope and the six checks', async () => {
    const response = await router().request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[0]}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-sentropic-api-version')).toBe(PRODUCT_API_VERSION);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.json();
    expect(body).toMatchObject({ status: 'degraded',
      identity: { sub: 'user-1', tid: 'tenant-1', clientId: 'h2a-cli', workspaceId: null,
        workspaceRole: null },
      server: { runtimeGenerationId: 'gen:1234567890' } });
    expect(body.checks.map((check: { app: string }) => check.app)).toEqual([...PRODUCT_DOCTOR_APPS]);
    expect(body.requestId).toMatch(/^req_[0-9a-f-]{36}$/u);
  });
  it('refuses an under-scoped token with the closed 403 envelope', async () => {
    const response = await router({ auth: { ok: false, kind: 'scope', missing: ['product:read'] } })
      .request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[0]}`);
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body).toMatchObject({ status: 'error',
      error: { code: 'INSUFFICIENT_SCOPE', retriable: false, details: { missingScopes: ['product:read'] } } });
  });
  it('fails closed on a workspace the member does not belong to', async () => {
    const response = await router({ role: null })
      .request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[0]}?workspaceId=workspace-9`);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: 'WORKSPACE_FORBIDDEN' } });
    const duplicate = await router()
      .request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[0]}?workspaceId=a&workspaceId=b`);
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });
});
describe('GET /api/v1/product/apps', () => {
  const many = Array.from({ length: 25 }, (_, index) => app({
    appInstanceId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    appSlug: `app-${index}`,
  }));
  it('lists the member catalog with an opaque cursor page pinned to no generation', async () => {
    const response = await router({ apps: many }).request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[1]}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ status: 'ok', page: { limit: 20, cursor: null, hasMore: true,
      pinnedGenerationId: null } });
    expect(body.items).toHaveLength(20);
    expect(body.items[0]).toMatchObject({ appSlug: 'app-0', availability: 'available' });
    const second = await router({ apps: many })
      .request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[1]}?cursor=${encodeURIComponent(body.page.nextCursor)}`);
    const next = await second.json();
    expect(next.items).toHaveLength(5);
    expect(next.page).toMatchObject({ hasMore: false, nextCursor: null, cursor: body.page.nextCursor });
  });
  it('refuses a foreign or tampered cursor instead of restarting at page one', async () => {
    const token = codec.encode({ v: 1, domain: 'git.log', pinnedGenerationId: null, sortKey: 'a' });
    const response = await router().request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[1]}?cursor=${token}`);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'INVALID_CURSOR' } });
    const tooLong = await router().request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[1]}?cursor=${'x'.repeat(1025)}`);
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error.code).toBe('INVALID_CURSOR');
  });
  it('validates the list arguments', async () => {
    expect(parseProductAppsStatus(undefined)).toBe('all');
    expect(parseProductAppsStatus('unsupported')).toBe('unsupported');
    expect(() => parseProductAppsStatus('broken')).toThrowError('status must be one of');
    expect(displayNameForSlug('app-pages-canada')).toBe('App Pages Canada');
    const limit = await router().request(`${PRODUCT_BASE_PATH}${PRODUCT_PATHS[1]}?limit=101`);
    expect(limit.status).toBe(400);
    expect((await limit.json()).error.code).toBe('INVALID_INPUT');
  });
  it('hides another tenant and another workspace', () => {
    const response = buildProductApps({ apps: [app(), app({ appInstanceId: 'b', tenantId: 'tenant-2' }),
      app({ appInstanceId: 'c', workspaceId: 'workspace-2' })],
    tenantId: 'tenant-1', workspaceId: 'workspace-1', codec, freshness, now });
    expect(response.body.items).toHaveLength(1);
  });
});
