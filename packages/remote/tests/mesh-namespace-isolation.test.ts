import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';

const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-isolation',
  config: { capacity: { poolSize: 1 } },
  context: { verify: refused('cluster invocation context') },
  registration: { authorize: refused('cluster registration') },
  receipts: { append: refused('cluster invocation receipt') },
});

async function listen(
  t: { after: (fn: () => void) => void },
  app: { fetch(request: Request): Response | Promise<Response> },
): Promise<{ server: Server; port: number }> {
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as { port: number }).port };
}

// Both features are mounted at the root of their own public origin, the way
// `composeRemoteRoot` and the Pages deployment mount them on one instance.
const remoteModule = (): ClusterMeshHonoNamespaceModule => createRemoteFeatureModule({
  enabled: true,
  claims: ['/remote-ui'],
  createHandler: () => createRemoteNodeHandler(new Hono()
    .get('/auth/callback', (c) => c.json({ route: 'remote-auth' }))
    .get('/remote-ui/status', (c) => c.json({ route: 'remote-ui' }))),
});

// The mutualized neighbour: its own routes, none of them a remote prefix.
const neighbourModule = (): ClusterMeshHonoNamespaceModule => ({
  namespace: '/pages',
  enabled: true,
  createRouter: () => new Hono()
    .get('/enrol/enrolment/v1/open', (c) => c.json({ route: 'pages-enrolment' }))
    .get('/session/control/drive', (c) => c.json({ route: 'pages-session' })),
});

const orders = () => [
  ['remote first', [remoteModule(), neighbourModule()]],
  ['neighbour first', [neighbourModule(), remoteModule()]],
] as const;

test('the remote namespace never claims the routes of another namespace', async (t) => {
  for (const [name, namespaces] of orders()) {
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces,
      mounts: { '/apps': '/', '/pages': '/' },
    });
    const { port } = await listen(t, plugin);
    // Paths the remote namespace does not declare belong to its neighbour, in
    // either registration order: the native handler must not turn them into a
    // remote 404.
    const enrolment = await fetch(`http://127.0.0.1:${port}/enrol/enrolment/v1/open`);
    assert.equal(enrolment.status, 200, `${name}: the neighbour route is served`);
    assert.deepEqual(await enrolment.json(), { route: 'pages-enrolment' }, `${name}: the neighbour answers it`);
    const session = await fetch(`http://127.0.0.1:${port}/session/control/drive`);
    assert.deepEqual(await session.json(), { route: 'pages-session' }, `${name}: every neighbour route survives`);
    // The remote namespace still answers the prefixes it does own.
    const remoteAuth = await fetch(`http://127.0.0.1:${port}/auth/callback`);
    assert.deepEqual(await remoteAuth.json(), { route: 'remote-auth' }, `${name}: the remote keeps its own claim`);
    // Nothing claims this path: it stays unclaimed instead of hitting a
    // remote catch-all.
    assert.equal((await fetch(`http://127.0.0.1:${port}/unclaimed`)).status, 404, `${name}: no namespace claims it`);
  }
});

test('the namespace prefix never becomes public on a root mount', async (t) => {
  for (const [name, namespaces] of orders()) {
    const plugin = createClusterMeshPlugin({
      runtime: runtime(),
      namespaces,
      mounts: { '/apps': '/', '/pages': '/' },
    });
    const { port } = await listen(t, plugin);
    assert.equal((await fetch(`http://127.0.0.1:${port}/apps/auth/callback`)).status, 404, `${name}: /apps stays private`);
  }
});
