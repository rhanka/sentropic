import { serve } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { createPagesHandler, type PagesHandlerBundle } from '../../server/app.ts';
import { createPagesFeatureModule } from '../../server/feature.ts';

const refused = (what: string) => async (): Promise<never> => {
  throw new Error(`${what} refused in the dedicated Pages process`);
};

try {
  const runtime = createClusterMeshRuntime({
    generationId: 'pages-host',
    config: { capacity: { poolSize: 1 } },
    // No remote control plane: OIDC sessions stay the identity authority and
    // mesh invocation context is reserved for post-cutover attestation (M6).
    context: { verify: refused('cluster invocation context') },
    registration: { authorize: refused('cluster registration') },
    receipts: { append: refused('cluster invocation receipt') },
  });
  let bundle: PagesHandlerBundle | undefined;
  const inFlight = new Set<Promise<void>>();
  const module = createPagesFeatureModule({
    enabled: true,
    createHandler: () => {
      const pages = createPagesHandler();
      bundle = pages;
      // The Hono adapter owns the sockets; tracking the handler promises is
      // what lets SIGTERM wait for work a disconnected caller left running.
      return (req, res) => {
        const request = pages.handle(req, res).catch(() => { res.destroy(); }).finally(() => { inFlight.delete(request); });
        inFlight.add(request);
        return request;
      };
    },
  });
  // The published contracts type predates the /pages key added in M2.
  const app = createClusterMeshPlugin({ runtime, namespaces: [module], mounts: { '/pages': '/' } as never });
  const server = serve({
    fetch: app.fetch,
    overrideGlobalObjects: false,
    autoCleanupIncoming: true,
    port: 8080,
    hostname: '0.0.0.0',
    // Same timeouts as the standalone server (server/app.ts): a stalled body
    // or header must not pin a socket forever.
    serverOptions: { requestTimeout: 30_000, headersTimeout: 10_000 },
  });
  process.once('SIGTERM', () => {
    server.close(() => {
      // A disconnected caller can leave a handler running after its socket
      // closes; drain it before closing pools and storage adapters.
      const drained = inFlight.size ? Promise.allSettled([...inFlight]) : Promise.resolve();
      void drained.then(() => bundle?.close());
    });
  });
} catch {
  // Startup errors can carry env values from client constructors.
  console.error('Pages could not start with the supplied configuration');
  process.exitCode = 1;
}
