import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createPagesNamespaceModule } from '../../src/compose/pages.js';
import { createRemoteNamespaceModule, createRemoteNamespaceRouter } from '../../src/compose/remote.js';
import { createClusterMeshPlugin } from '../../src/hono/plugin.js';
import { composeRemoteRoot, REMOTE_MOUNT_MAP_V1, validateRemoteTenantAdmission } from '../../src/remote/assembly-contract.js';
import type { RemoteAuthorityBinding, RemoteUpgradeAdapter } from '../../src/remote/assembly-contract.js';
import { createClusterMeshRuntime } from '../../src/runtime/generation.js';

const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: vi.fn(async () => undefined) };
const runtime = (generateId = 'generation-1') => createClusterMeshRuntime({
  generationId: generateId,
  config: { capacity: { poolSize: 1 } },
  context,
  registration: { async authorize() { return { ok: false, reason: 'missing_registration' } as const; } },
  receipts,
});

const binding: RemoteAuthorityBinding = {
  serviceId: 'remote',
  tier: 'preprod',
  meshId: 'remote-preprod',
  publicOrigin: 'https://preprod.remote.sent-tech.ca',
  trunkEndpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
  storage: {
    engine: 'postgres', storeMeshId: 'remote-preprod',
    allowedTenants: ['owner', 'isolation-fixture'], dedicatedAuditWriter: true,
  },
  admissionReady: true,
  receiptPortReady: true,
};

const upgradeAdapter = (): RemoteUpgradeAdapter => ({
  handleTrunkUpgrade: (request) => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return { ok: false, status: 426, code: 'upgrade_required' };
    }
    if (request.headers.get('cookie') || request.headers.get('origin')) {
      return { ok: false, status: 400, code: 'forbidden_browser_headers' };
    }
    const admitted = validateRemoteTenantAdmission(binding, request.headers.get('x-remote-tenant') ?? 'owner');
    return admitted.ok
      ? { ok: true, path: '/trunk/v1', meshId: admitted.meshId, tenantId: admitted.tenantId }
      : { ok: false, status: 403, code: admitted.code };
  },
  handleBrowserUpgrade: (request) => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return { ok: false, status: 426, code: 'upgrade_required' };
    }
    if (request.headers.get('origin') !== binding.publicOrigin) {
      return { ok: false, status: 403, code: 'invalid_origin' };
    }
    if (!request.headers.get('cookie')?.includes('__Host-remote_session=')) {
      return { ok: false, status: 401, code: 'missing_host_session_cookie' };
    }
    const admitted = validateRemoteTenantAdmission(binding, request.headers.get('x-remote-tenant') ?? 'owner');
    return admitted.ok
      ? { ok: true, path: '/ws/v1', meshId: admitted.meshId, tenantId: admitted.tenantId }
      : { ok: false, status: 403, code: admitted.code };
  },
});

const enrolmentRouter = () => new Hono()
  .post('/enrolment/v1/ceremony/open', (c) => c.json({ status: 'pending' }, 201))
  .post('/enrolment/v1/revoke', (c) => c.json({ status: 'revoked' }));
const authRouter = () => new Hono().get('/callback', (c) => c.json({ route: 'auth-callback' }));
const uiRouter = () => new Hono().get('/status', (c) => c.json({ route: 'remote-ui' }));

const routerParts = () => ({
  enrolmentRouter: enrolmentRouter(),
  authRouter: authRouter(),
  uiRouter: uiRouter(),
  upgradeAdapter: upgradeAdapter(),
});

describe('remote namespace module', () => {
  it('should register the remote namespace and start through the plugin at the root mount', async () => {
    const createRouter = vi.fn((input: { context: unknown; receipts: unknown }) => {
      expect(input.context).toBe(context);
      expect(input.receipts).toBe(receipts);
      return new Hono().get('/healthz', (c) => c.json({ route: 'remote' }));
    });
    const module = createRemoteNamespaceModule({ enabled: true, createRouter });
    expect(module.namespace).toBe(REMOTE_MOUNT_MAP_V1.pluginNamespace);
    expect(module.enabled).toBe(true);
    expect(createRouter).not.toHaveBeenCalled();
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces: [module],
      mounts: { [REMOTE_MOUNT_MAP_V1.pluginNamespace]: REMOTE_MOUNT_MAP_V1.pluginMount },
    });
    expect(createRouter).toHaveBeenCalledTimes(1);
    expect((await plugin.request('/healthz')).status).toBe(200);
    expect((await plugin.request('/apps/healthz')).status).toBe(404);
  });

  it('should keep the namespace prefix when mounted without remapping', async () => {
    const module = createRemoteNamespaceModule({
      enabled: true,
      createRouter: () => new Hono().get('/healthz', (c) => c.text('ok')),
    });
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module] });
    expect((await plugin.request('/apps/healthz')).status).toBe(200);
    expect((await plugin.request('/healthz')).status).toBe(404);
  });

  it('should not invoke the host router factory, nor expose upgrades, when disabled', async () => {
    const createRouter = vi.fn(() => new Hono().get('/healthz', (c) => c.text('ok')));
    const createUpgrade = vi.fn(() => ({ paths: ['/ws/v1'], handle: () => undefined }));
    const module = createRemoteNamespaceModule({ enabled: false, createRouter, createUpgrade });
    expect(module.namespace).toBe(REMOTE_MOUNT_MAP_V1.pluginNamespace);
    expect(module.enabled).toBe(false);
    expect(module.createUpgrade).toBeUndefined();
    expect(() => module.createRouter({ context, receipts })).toThrow(/disabled/);
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces: [module],
      mounts: { [REMOTE_MOUNT_MAP_V1.pluginNamespace]: REMOTE_MOUNT_MAP_V1.pluginMount },
    });
    expect((await plugin.request('/healthz')).status).toBe(404);
    expect((await plugin.request('/apps/healthz')).status).toBe(404);
    expect(createRouter).not.toHaveBeenCalled();
    expect(createUpgrade).not.toHaveBeenCalled();
  });

  it('should answer exactly what composeRemoteRoot answers for the mount map', async () => {
    const direct = composeRemoteRoot({
      runtime: runtime(),
      binding,
      enrolmentModule: { namespace: '/apps', enabled: true, createRouter: enrolmentRouter },
      authRouter: authRouter(),
      uiRouter: uiRouter(),
      upgradeAdapter: upgradeAdapter(),
    });
    const module = createRemoteNamespaceModule({
      enabled: true,
      createRouter: () => createRemoteNamespaceRouter(routerParts()),
    });
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces: [module],
      mounts: { [REMOTE_MOUNT_MAP_V1.pluginNamespace]: REMOTE_MOUNT_MAP_V1.pluginMount },
    });
    const probes: { method: string; path: string; headers?: Record<string, string> }[] = [
      { method: 'POST', path: '/enrolment/v1/ceremony/open' },
      { method: 'POST', path: '/enrolment/v1/revoke' },
      { method: 'GET', path: '/auth/callback' },
      { method: 'GET', path: '/status' },
      { method: 'GET', path: '/trunk/v1', headers: { upgrade: 'websocket' } },
      { method: 'GET', path: '/ws/v1', headers: { upgrade: 'websocket', origin: binding.publicOrigin, cookie: '__Host-remote_session=ok' } },
      { method: 'GET', path: '/ws/v1', headers: { upgrade: 'websocket', origin: binding.publicOrigin } },
      { method: 'GET', path: '/trunk/v1', headers: { upgrade: 'websocket', origin: binding.publicOrigin } },
      { method: 'GET', path: '/apps/enrolment/v1/ceremony/open' },
      { method: 'GET', path: '/session/control/drive' },
    ];
    for (const probe of probes) {
      const expected = await direct.app.request(probe.path, { method: probe.method, headers: probe.headers });
      const actual = await plugin.request(probe.path, { method: probe.method, headers: probe.headers });
      const body = await expected.text();
      expect(actual.status, `${probe.method} ${probe.path}`).toBe(expected.status);
      expect(await actual.text(), `${probe.method} ${probe.path}`).toBe(body);
    }
  });
});

describe('mutualized pages and remote control', () => {
  it('should carry both features on one plugin, one runtime and the same account ports', async () => {
    const pagesCreateRouter = vi.fn(() => new Hono().get('/healthz', (c) => c.json({ route: 'pages' })));
    const remoteCreateRouter = vi.fn(() => createRemoteNamespaceRouter(routerParts()));
    const shared = runtime('mutualized-generation');
    const plugin = createClusterMeshPlugin({
      runtime: shared,
      namespaces: [
        createPagesNamespaceModule({ enabled: true, createRouter: pagesCreateRouter }),
        createRemoteNamespaceModule({ enabled: true, createRouter: remoteCreateRouter }),
      ],
      mounts: { '/pages': '/', '/apps': REMOTE_MOUNT_MAP_V1.pluginMount },
    });
    expect(pagesCreateRouter).toHaveBeenCalledTimes(1);
    expect(remoteCreateRouter).toHaveBeenCalledTimes(1);
    const [pagesInput] = pagesCreateRouter.mock.calls[0] as unknown as [{ context: unknown; receipts: unknown }];
    const [remoteInput] = remoteCreateRouter.mock.calls[0] as unknown as [{ context: unknown; receipts: unknown }];
    expect(pagesInput.context).toBe(remoteInput.context);
    expect(pagesInput.receipts).toBe(remoteInput.receipts);
    expect(pagesInput.context).toBe(context);
    expect(shared.generation.generationId).toBe('mutualized-generation');
    expect((await plugin.request('/healthz')).status).toBe(200);
    expect((await plugin.request('/auth/callback')).status).toBe(200);
    expect((await plugin.request('/status')).status).toBe(200);
    expect((await plugin.request('/pages/healthz')).status).toBe(404);
    expect((await plugin.request('/apps/auth/callback')).status).toBe(404);
  });
});
