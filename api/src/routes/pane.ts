import type { ClusterMeshHonoNamespaceModule } from '@sentropic/cluster-mesh';
import { Hono, type MiddlewareHandler } from 'hono';

import { requirePanePrincipal } from '../middleware/auth';
import {
  authorizeNodeRecord,
  filterAuthorizedBindings,
  resolvePaneOwner,
  type PaneNodeSource,
  type PaneOwner,
} from '../services/pane/access';
import { createProductPaneDeps } from '../services/pane/product';

export const PANE_READ_PATHS = ['/nodes', '/nodes/:nodeId'] as const;

export interface PaneRouteDeps extends PaneNodeSource {
  readonly isTenantAuthorized: (owner: PaneOwner, tenantId: string) => Promise<boolean>;
}

export interface CreatePaneNamespaceModuleOptions {
  readonly enabled?: boolean;
  readonly authenticate?: MiddlewareHandler;
  readonly deps?: PaneRouteDeps;
}

export const createPaneNamespaceModule = (
  options: CreatePaneNamespaceModuleOptions = {},
): ClusterMeshHonoNamespaceModule => ({
  namespace: '/pane',
  enabled: options.enabled ?? true,
  createRouter() {
    const router = new Hono();
    router.use('*', options.authenticate ?? requirePanePrincipal);

    router.get('/nodes', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      const bindings = await deps.listNodes(owner);
      const authorized = await filterAuthorizedBindings(
        bindings,
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      return context.json({ nodes: authorized.map((binding) => ({ nodeId: binding.nodeId })) });
    });

    router.get('/nodes/:nodeId', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      return context.json({
        node: { nodeId: node.nodeId, visibilityRevision: node.revision, portfolios: node.portfolios },
      });
    });

    return router;
  },
});

export const productPaneModule = createPaneNamespaceModule();
