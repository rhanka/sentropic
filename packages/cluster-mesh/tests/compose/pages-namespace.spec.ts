import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createPagesNamespaceModule } from '../../src/compose/pages.js';
import { createClusterMeshPlugin } from '../../src/hono/plugin.js';
import { createClusterMeshRuntime } from '../../src/runtime/generation.js';

const context = { async verify() { throw new Error('not invoked'); } };
const receipts = { append: vi.fn(async () => undefined) };
const runtime = () => createClusterMeshRuntime({
  generationId: 'generation-1',
  config: { capacity: { poolSize: 1 } },
  context,
  registration: { async authorize() { return { ok: false, reason: 'missing_registration' } as const; } },
  receipts,
});

describe('pages namespace module', () => {
  it('should register /pages and start through the plugin at the dedicated root mount', async () => {
    const createRouter = vi.fn((input: { context: unknown; receipts: unknown }) => {
      expect(input.context).toBe(context);
      expect(input.receipts).toBe(receipts);
      return new Hono().get('/healthz', (c) => c.json({ route: 'pages' }));
    });
    const module = createPagesNamespaceModule({ enabled: true, createRouter });
    expect(module.namespace).toBe('/pages');
    expect(module.enabled).toBe(true);
    expect(createRouter).not.toHaveBeenCalled();
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/pages': '/' } });
    expect(createRouter).toHaveBeenCalledTimes(1);
    expect((await plugin.request('/healthz')).status).toBe(200);
    expect((await plugin.request('/pages/healthz')).status).toBe(404);
  });

  it('should keep the /pages prefix when mounted without remapping', async () => {
    const module = createPagesNamespaceModule({
      enabled: true,
      createRouter: () => new Hono().get('/healthz', (c) => c.text('ok')),
    });
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module] });
    expect((await plugin.request('/pages/healthz')).status).toBe(200);
    expect((await plugin.request('/healthz')).status).toBe(404);
  });

  it('should not invoke the host router factory when disabled', async () => {
    const createRouter = vi.fn(() => new Hono().get('/healthz', (c) => c.text('ok')));
    const module = createPagesNamespaceModule({ enabled: false, createRouter });
    expect(module.namespace).toBe('/pages');
    expect(module.enabled).toBe(false);
    expect(() => module.createRouter({ context, receipts })).toThrow(/disabled/);
    const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/pages': '/' } });
    expect((await plugin.request('/healthz')).status).toBe(404);
    expect((await plugin.request('/pages/healthz')).status).toBe(404);
    expect(createRouter).not.toHaveBeenCalled();
  });
});
