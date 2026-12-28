import type { HttpBindings } from '@hono/node-server';
import { createPagesNamespaceModule } from '@sentropic/cluster-mesh/compose/pages';
import { Hono } from 'hono';
import { createPagesService, type PagesDependencies, type PagesOptions, type PagesService } from './app.ts';

function pagesRouter(service: PagesService) {
  const router = new Hono();
  router.all('*', async (context) => {
    const { incoming, outgoing } = (context.env ?? {}) as HttpBindings;
    if (!incoming || !outgoing) return Response.json({ code: 'internal_error' }, { status: 500 });
    await service.handler(incoming, outgoing);
    // Materialize the Node adapter's marker so Hono's HEAD wrapper preserves it.
    const sent = new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
    void sent.body;
    return sent;
  });
  return router;
}

/** Install on the Pages virtual host only. The wildcard owns every path on that host. */
export function createPagesModule(options: PagesOptions, dependencies?: PagesDependencies) {
  const service = createPagesService(options, dependencies);
  const namespace = createPagesNamespaceModule({ enabled: true, createRouter: () => pagesRouter(service) });
  return { ...service, namespace, mounts: { '/pages': '/' } as const };
}
