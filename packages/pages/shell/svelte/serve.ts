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
  const module = createPagesFeatureModule({
    enabled: true,
    createHandler: () => {
      bundle = createPagesHandler();
      return bundle.handle;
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
  });
  process.once('SIGTERM', () => {
    server.close();
    void bundle?.close();
  });
} catch {
  // Startup errors can carry env values from client constructors.
  console.error('Pages could not start with the supplied configuration');
  process.exitCode = 1;
}
