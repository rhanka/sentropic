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
import { readActivity, type ActivityTab, type DecisionSource } from '../services/pane/activity';
import type { PaneTrackJournalPort } from '../services/pane/track-provider';
import { getWorkspaceRole } from '../services/workspace-access';

export const PANE_READ_PATHS = ['/nodes', '/nodes/:nodeId', '/nodes/:nodeId/tree', '/nodes/:nodeId/activity'] as const;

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

export interface PaneActivityPorts {
  readonly decisions: DecisionSource | null;
  readonly track: PaneTrackJournalPort | null;
}

export interface CreatePaneNamespaceModuleOptions {
  readonly enabled?: boolean;
  readonly authenticate?: MiddlewareHandler;
  readonly deps?: PaneRouteDeps;
  readonly treePorts?: PaneTreePorts;
  readonly activityPorts?: PaneActivityPorts;
}

export interface PaneNamespaceModule {
  readonly namespace: '/pane';
  readonly enabled: boolean;
  createRouter(): Hono;
}

export const createPaneNamespaceModule = (
  options: CreatePaneNamespaceModuleOptions = {},
): PaneNamespaceModule => ({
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

    router.get('/nodes/:nodeId/activity', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      const tab = context.req.query('tab') as ActivityTab | undefined;
      if (tab !== 'decisions' && tab !== 'tracking') return context.json({ error: 'pane_invalid_tab' }, 400);
      const scope = parseScopeParam(context.req.query('scope'));
      if (!scope) return context.json({ error: 'pane_invalid_scope' }, 400);
      const decoded = decodeNodeRecord(node as unknown as RawNodeRecord, {
        roles: ports.roles,
        revokedRefs: ports.revokedRefs,
      });
      const scopeWorkspaces = scope.kind === 'portfolio'
        ? (decoded.portfolios.find((item) => item.id === scope.portfolioId)?.members ?? [])
        : [{ tenantId: scope.tenantId, workspaceId: scope.workspaceId }];
      if (scope.kind === 'portfolio' && !decoded.portfolios.some((item) => item.id === scope.portfolioId)) {
        return context.json({ error: 'pane_scope_not_found' }, 404);
      }
      const authorizedScopes = [];
      for (const workspace of scopeWorkspaces) {
        if (await ports.isMemberAuthorized(workspace.tenantId, workspace.workspaceId)) {
          authorizedScopes.push({ tenantId: workspace.tenantId, workspaceId: workspace.workspaceId });
        }
      }
      // Decision/Track provider bindings are upstream deliverables; unbound yields Unavailable.
      const activityPorts = options.activityPorts ?? { decisions: null, track: null };
      const result = await readActivity({
        scope,
        scopeWorkspaces,
        tab,
        decisions: activityPorts.decisions,
        track: activityPorts.track,
        authorizedScopes,
        pageSize: ports.pageSize,
        cursor: context.req.query('cursor'),
      });
      return context.json({
        nodeId: node.nodeId,
        scope,
        tab,
        visibilityRevision: node.revision,
        coverage: result.coverage,
        rows: result.rows,
        nextCursor: result.nextCursor,
      });
    });

    return router;
  },
});

export const productPaneModule = createPaneNamespaceModule();
