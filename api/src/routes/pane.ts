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
import {
  decodeNodeRecord,
  type PaneRoleDirectory,
  type RawNodeRecord,
} from '../services/pane/node-provider';
import { buildBranchPage, parseScopeParam } from '../services/pane/tree';
import { getWorkspaceRole } from '../services/workspace-access';

export const PANE_READ_PATHS = ['/nodes', '/nodes/:nodeId', '/nodes/:nodeId/tree'] as const;

export interface PaneTreePorts {
  readonly roles: PaneRoleDirectory;
  readonly revokedRefs: ReadonlySet<string>;
  readonly isMemberAuthorized: (tenantId: string, workspaceId: string) => Promise<boolean>;
  readonly pageSize?: number;
}

const defaultTreePorts = (userId: string): PaneTreePorts => ({
  roles: { declaredConductor: () => null, registryRole: () => null },
  revokedRefs: new Set(),
  isMemberAuthorized: async (_tenantId, workspaceId) =>
    (await getWorkspaceRole(userId, workspaceId)) !== null,
});

export interface PaneRouteDeps extends PaneNodeSource {
  readonly isTenantAuthorized: (owner: PaneOwner, tenantId: string) => Promise<boolean>;
}

export interface CreatePaneNamespaceModuleOptions {
  readonly enabled?: boolean;
  readonly authenticate?: MiddlewareHandler;
  readonly deps?: PaneRouteDeps;
  readonly treePorts?: PaneTreePorts;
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

    router.get('/nodes/:nodeId/tree', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      // The node source serves full portfolio records; the lot-6 header type is only its projection.
      const decoded = decodeNodeRecord(node as unknown as RawNodeRecord, {
        roles: ports.roles,
        revokedRefs: ports.revokedRefs,
      });
      const scope = parseScopeParam(context.req.query('scope'));
      const branch = scope
        ? await buildBranchPage(decoded, scope, {
          isMemberAuthorized: ports.isMemberAuthorized,
          pageSize: ports.pageSize,
          cursor: context.req.query('cursor'),
        })
        : { entries: [], nextCursor: null };
      return context.json({
        nodeId: node.nodeId,
        visibilityRevision: node.revision,
        headers: decoded.headers,
        scope,
        branch,
        quarantined: decoded.quarantined,
      });
    });

    return router;
  },
});

export const productPaneModule = createPaneNamespaceModule();
