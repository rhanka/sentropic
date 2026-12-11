import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { test } from 'node:test';
import { serve } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createShell } from '../shell/svelte/host.ts';
import { createPagesFeatureModule } from '../server/feature.ts';
import { createPagesRequestHandler, type PagesRequestHandlerDeps } from '../server/mesh.ts';
import { client, rawBase, site } from './fixtures/v0/server-http.ts';

const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };
const runtime = () => createClusterMeshRuntime({
  generationId: 'pages-host-test',
  config: { capacity: { poolSize: 1 } },
  // Dedicated Pages process: OIDC sessions are the identity authority (design 3.3).
  context: { verify: refused('cluster invocation context') },
  registration: { authorize: refused('cluster registration') },
  receipts: { append: refused('cluster invocation receipt') },
});

function fakeDeps(calls: { site: number; raw: number }): PagesRequestHandlerDeps {
  return {
    shell: createShell(site, rawBase, 'v0'), site,
    siteRoute: async (route) => {
      calls.site += 1;
      return route.path === '/healthz'
        ? Response.json({ route: 'site' })
        : Response.json({ code: 'not_found' }, { status: 404 });
    },
    rawRoute: async () => { calls.raw += 1; return new Response('raw-body'); },
  };
}

async function start(t: { after: (fn: () => void) => void }, app: ReturnType<typeof createClusterMeshPlugin>) {
  const server = serve({ fetch: app.fetch, overrideGlobalObjects: false, autoCleanupIncoming: true,
    port: 0, hostname: '127.0.0.1' }) as Server;
  await new Promise<void>((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  return client((server.address() as { port: number }).port);
}

test('registered pages feature starts through the cluster-mesh plugin at the root mount', async (t) => {
  const calls = { site: 0, raw: 0 };
  let created = 0;
  const module = createPagesFeatureModule({ enabled: true, createHandler: () => { created += 1; return createPagesRequestHandler(fakeDeps(calls)); } });
  assert.equal(module.namespace, '/pages');
  assert.equal(module.enabled, true);
  assert.equal(created, 0, 'preparation must not build the pages handler');
  const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/pages': '/' } as never });
  assert.equal(created, 1);
  const call = await start(t, plugin);
  const health = await call('/healthz');
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).route, 'site');
  const prefixed = await call('/pages/healthz');
  assert.equal(prefixed.status, 404);
  const raw = await call('/index.html', { host: `e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc.${rawBase}` });
  assert.equal(raw.status, 200);
  assert.equal(raw.body, 'raw-body');
  assert.deepEqual(calls, { site: 2, raw: 1 });
});

test('disabled pages feature does not load its handler dependencies', async (t) => {
  let created = 0;
  const module = createPagesFeatureModule({ enabled: false, createHandler: () => { created += 1; return createPagesRequestHandler(fakeDeps({ site: 0, raw: 0 })); } });
  assert.equal(module.enabled, false);
  assert.throws(() => module.createRouter({ context: { verify: refused('x') }, receipts: { append: refused('y') } }), /disabled/);
  const plugin = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/pages': '/' } as never });
  const call = await start(t, plugin);
  assert.equal((await call('/healthz')).status, 404);
  assert.equal(created, 0);
});
