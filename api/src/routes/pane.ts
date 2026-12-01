import { Hono, type MiddlewareHandler } from 'hono';

import { requirePanePrincipal } from '../middleware/auth';
import {
  authorizeNodeRecord,
  filterAuthorizedBindings,
  isPaneSourceBound,
  resolvePaneOwner,
  type PaneNodeSource,
  type PaneOwner,
} from '../services/pane/access';
import { createProductPaneDeps } from '../services/pane/product';
import {
  decodeNodeRecord,
  type DecodedPortfolio,
  type PaneRoleDirectory,
  type RawNodeRecord,
} from '../services/pane/node-provider';
import { buildBranchPage, parseScopeParam } from '../services/pane/tree';
import { readActivity, type ActivityTab, type DecisionSource } from '../services/pane/activity';
import { submitAnswer, type AnswerWriterPorts } from '../services/pane/answer';
import { isPlacementOp, submitPlacement, type PlacementWriterPorts } from '../services/pane/placement';
import type { PaneTrackJournalPort } from '../services/pane/track-provider';
import { findCmTenant, findCmWorkspace, isCmApprovedMember } from '../services/identity/cm-tenancy';
import { getWorkspaceRole, isWorkspaceDeleted } from '../services/workspace-access';

export const PANE_READ_PATHS = ['/nodes', '/nodes/:nodeId', '/nodes/:nodeId/tree', '/nodes/:nodeId/activity'] as const;

export interface PaneTreePorts {
  readonly roles: PaneRoleDirectory;
  readonly revokedRefs: ReadonlySet<string> | null;
  readonly isMemberAuthorized: (tenantId: string, workspaceId: string) => Promise<boolean>;
  readonly pageSize?: number;
}

export interface PaneMemberPorts {
  readonly isApprovedMember: (userId: string, tenantId: string) => Promise<boolean>;
  readonly findTenant: (tenantId: string) => Promise<{ readonly status: string } | null>;
  readonly findWorkspace: (workspaceId: string) => Promise<{ readonly tenantId: string } | null>;
  readonly getRole: (userId: string, workspaceId: string) => Promise<string | null>;
  readonly isHidden: (workspaceId: string) => Promise<boolean>;
}

export const createDefaultMemberPorts = (): PaneMemberPorts => ({
  isApprovedMember: (userId, tenantId) => isCmApprovedMember(userId, tenantId),
  findTenant: (tenantId) => findCmTenant(tenantId),
  findWorkspace: (workspaceId) => findCmWorkspace(workspaceId),
  getRole: (userId, workspaceId) => getWorkspaceRole(userId, workspaceId),
  isHidden: (workspaceId) => isWorkspaceDeleted(workspaceId),
});

/**
 * Member binding for one workspace: approved tenant membership, an active
 * tenant, a workspace filed in that tenant, a workspace role, and the
 * hidden-workspace rule (hidden workspaces admit admins only).
 */
export const isMemberBindingAuthorized = async (
  userId: string,
  tenantId: string,
  workspaceId: string,
  ports: PaneMemberPorts = createDefaultMemberPorts(),
): Promise<boolean> => {
  if (!(await ports.isApprovedMember(userId, tenantId))) return false;
  const tenant = await ports.findTenant(tenantId);
  if (!tenant || tenant.status !== 'active') return false;
  const workspace = await ports.findWorkspace(workspaceId);
  if (!workspace || workspace.tenantId !== tenantId) return false;
  const role = await ports.getRole(userId, workspaceId);
  if (!role) return false;
  if (await ports.isHidden(workspaceId)) return role === 'admin';
  return true;
};

const defaultTreePorts = (userId: string): PaneTreePorts => ({
  roles: { declaredConductor: () => null, registryRole: () => null },
  revokedRefs: null,
  isMemberAuthorized: (tenantId, workspaceId) => isMemberBindingAuthorized(userId, tenantId, workspaceId),
});

/** Portfolios visible through at least one authorized member workspace. */
const filterVisiblePortfolios = async (
  portfolios: readonly DecodedPortfolio[],
  isMemberAuthorized: PaneTreePorts['isMemberAuthorized'],
): Promise<DecodedPortfolio[]> => {
  const visible: DecodedPortfolio[] = [];
  for (const portfolio of portfolios) {
    // Zero-member portfolios stay visible once the node tenant is authorized:
    // empty and closed headers remain readable.
    if (portfolio.members.length === 0) {
      visible.push(portfolio);
      continue;
    }
    for (const member of portfolio.members) {
      if (await isMemberAuthorized(member.tenantId, member.workspaceId)) {
        visible.push(portfolio);
        break;
      }
    }
  }
  return visible;
};

const projectHeaders = (portfolios: readonly DecodedPortfolio[]) =>
  portfolios.map(({ id, title, open }) => ({ id, title, open }));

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
  readonly answerPorts?: AnswerWriterPorts | null;
  readonly placementPorts?: PlacementWriterPorts | null;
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
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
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
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const decoded = decodeNodeRecord(
        node as unknown as RawNodeRecord,
        { roles: ports.roles, revokedRefs: ports.revokedRefs },
        { owner, nodeId: context.req.param('nodeId') },
      );
      // Headers are a purpose-built display projection: only the ordered
      // authorized headers cross the authority boundary, never the full
      // member and manager slices.
      const visible = await filterVisiblePortfolios(decoded.portfolios, ports.isMemberAuthorized);
      return context.json({
        node: { nodeId: node.nodeId, visibilityRevision: node.revision, portfolios: projectHeaders(visible) },
      });
    });

    router.get('/nodes/:nodeId/tree', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      const decoded = decodeNodeRecord(
        node as unknown as RawNodeRecord,
        { roles: ports.roles, revokedRefs: ports.revokedRefs },
        { owner, nodeId: context.req.param('nodeId') },
      );
      const scopeParam = context.req.query('scope');
      const portfolioId = context.req.query('portfolioId');
      const scope = parseScopeParam(scopeParam ?? (portfolioId ? `portfolio/${portfolioId}` : null));
      if (!scope) return context.json({ error: 'pane_invalid_scope' }, 400);
      const scopeKey = scopeParam ?? (portfolioId ? `portfolio/${portfolioId}` : '');
      if (scope.kind === 'portfolio') {
        const portfolio = decoded.portfolios.find((item) => item.id === scope.portfolioId);
        if (!portfolio) return context.json({ error: 'pane_scope_not_found' }, 404);
        const visible = await filterVisiblePortfolios([portfolio], ports.isMemberAuthorized);
        if (visible.length === 0) return context.json({ error: 'pane_scope_not_found' }, 404);
      } else {
        const filed = decoded.portfolios.some((item) => item.members.some((member) =>
          member.tenantId === scope.tenantId && member.workspaceId === scope.workspaceId));
        if (!filed || !(await ports.isMemberAuthorized(scope.tenantId, scope.workspaceId))) {
          return context.json({ error: 'pane_scope_not_found' }, 404);
        }
      }
      const visible = await filterVisiblePortfolios(decoded.portfolios, ports.isMemberAuthorized);
      const branch = await buildBranchPage(decoded, scope, {
        isMemberAuthorized: ports.isMemberAuthorized,
        pageSize: ports.pageSize,
        cursor: context.req.query('cursor'),
        scopeKey,
        revision: node.revision,
      });
      // Quarantine entries stay behind the authority boundary: the route
      // serves visible headers and roster entries only, never per-portfolio
      // diagnostics for portfolios the caller cannot see.
      return context.json({
        nodeId: node.nodeId,
        visibilityRevision: node.revision,
        headers: projectHeaders(visible),
        scope,
        branch,
      });
    });

    router.post('/nodes/:nodeId/decisions/:decisionRef/answers', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      const answerPorts = options.answerPorts ?? null;
      if (!answerPorts) return context.json({ error: 'pane_source_unavailable' }, 503);
      let payload: unknown;
      try {
        payload = await context.req.json();
      } catch {
        return context.json({ error: 'pane_invalid_answer' }, 400);
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return context.json({ error: 'pane_invalid_answer' }, 400);
      }
      const body = payload as Record<string, unknown>;
      const authority = body['authority'];
      const option = body['option'];
      const expectedRevision = body['expectedRevision'];
      const opId = body['opId'];
      if (typeof authority !== 'string' || authority.length === 0
        || typeof option !== 'string' || option.length === 0
        || typeof expectedRevision !== 'string' || expectedRevision.length === 0
        || typeof opId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(opId)) {
        return context.json({ error: 'pane_invalid_answer' }, 400);
      }
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const result = await submitAnswer(owner, {
        nodeId: context.req.param('nodeId'),
        authority,
        decisionRef: context.req.param('decisionRef'),
        option,
        expectedRevision,
        opId,
      }, {
        ...answerPorts,
        isTenantAuthorized: (candidate, tenantId) => deps.isTenantAuthorized(candidate, tenantId),
        isMemberAuthorized: (candidate, tenantId, workspaceId) =>
          ports.isMemberAuthorized(tenantId, workspaceId),
        revokedRefs: ports.revokedRefs,
      });
      switch (result.status) {
        case 'recorded':
        case 'duplicate':
          return context.json({ receipt: result.receipt });
        case 'forbidden':
          return context.json({ error: 'pane_answer_forbidden' }, 403);
        case 'conflict':
          return context.json(
            { error: 'pane_answer_conflict', reason: result.reason, currentRevision: result.currentRevision },
            409,
          );
        case 'unavailable':
          return context.json({ error: 'pane_source_unavailable' }, 503);
        case 'not-found':
        default:
          return context.json({ error: 'pane_node_not_found' }, 404);
      }
    });

    router.post('/nodes/:nodeId/portfolios/:portfolioId/commands', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
      const node = await authorizeNodeRecord(
        await deps.readNode(owner, context.req.param('nodeId')),
        (tenantId) => deps.isTenantAuthorized(owner, tenantId),
      );
      if (!node) return context.json({ error: 'pane_node_not_found' }, 404);
      const placementPorts = options.placementPorts ?? null;
      if (!placementPorts) return context.json({ error: 'pane_source_unavailable' }, 503);
      let payload: unknown;
      try {
        payload = await context.req.json();
      } catch {
        return context.json({ error: 'pane_invalid_placement' }, 400);
      }
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return context.json({ error: 'pane_invalid_placement' }, 400);
      }
      const body = payload as Record<string, unknown>;
      const op = body['op'];
      const expectedRevision = body['expectedRevision'];
      const opId = body['opId'];
      const targetRaw = body['target'] ?? null;
      if (!isPlacementOp(op)
        || typeof expectedRevision !== 'string' || expectedRevision.length === 0
        || typeof opId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(opId)
        || (targetRaw !== null && typeof targetRaw !== 'string')) {
        return context.json({ error: 'pane_invalid_placement' }, 400);
      }
      const ports = options.treePorts ?? defaultTreePorts(owner.sub);
      const result = await submitPlacement(owner, {
        nodeId: context.req.param('nodeId'),
        portfolioId: context.req.param('portfolioId'),
        op,
        expectedRevision,
        opId,
        target: typeof targetRaw === 'string' ? targetRaw : null,
      }, {
        ...placementPorts,
        isTenantAuthorized: (candidate, tenantId) => deps.isTenantAuthorized(candidate, tenantId),
        isMemberAuthorized: (candidate, tenantId, workspaceId) =>
          ports.isMemberAuthorized(tenantId, workspaceId),
        revokedRefs: ports.revokedRefs,
      });
      switch (result.status) {
        case 'recorded':
        case 'duplicate':
          return context.json({ receipt: result.receipt });
        case 'forbidden':
          return context.json({ error: 'pane_placement_forbidden' }, 403);
        case 'conflict':
          return context.json(
            { error: 'pane_placement_conflict', reason: result.reason, currentRevision: result.currentRevision },
            409,
          );
        case 'unavailable':
          return context.json({ error: 'pane_source_unavailable' }, 503);
        case 'not-found':
        default:
          return context.json({ error: 'pane_node_not_found' }, 404);
      }
    });

    router.get('/nodes/:nodeId/activity', async (context) => {
      const owner = resolvePaneOwner(context.get('user'));
      const deps = options.deps ?? createProductPaneDeps(owner.sub);
      if (!isPaneSourceBound(deps)) return context.json({ error: 'pane_source_unavailable' }, 503);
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
      const decoded = decodeNodeRecord(
        node as unknown as RawNodeRecord,
        { roles: ports.roles, revokedRefs: ports.revokedRefs },
        { owner, nodeId: context.req.param('nodeId') },
      );
      // Scopes resolve against the validated node record: workspace and agent
      // scopes must name a member workspace of the node, portfolio scopes a
      // portfolio of the node. Anything else is an opaque 404.
      const scopeWorkspaces = scope.kind === 'portfolio'
        ? (decoded.portfolios.find((item) => item.id === scope.portfolioId)?.members.map((member) => ({ tenantId: member.tenantId, workspaceId: member.workspaceId })) ?? null)
        : (decoded.portfolios.some((item) => item.members.some((member) =>
          member.tenantId === scope.tenantId && member.workspaceId === scope.workspaceId))
          ? [{ tenantId: scope.tenantId, workspaceId: scope.workspaceId }]
          : null);
      if (!scopeWorkspaces) return context.json({ error: 'pane_scope_not_found' }, 404);
      const authorizedScopes = [];
      for (const workspace of scopeWorkspaces) {
        if (await ports.isMemberAuthorized(workspace.tenantId, workspace.workspaceId)) {
          authorizedScopes.push({ tenantId: workspace.tenantId, workspaceId: workspace.workspaceId });
        }
      }
      // An unauthorized scope reads nothing: refuse opaquely instead of
      // serving a `complete` view with zero rows. A portfolio with zero
      // members is a valid empty scope, not an unauthorized one.
      if (authorizedScopes.length === 0 && scopeWorkspaces.length > 0) {
        return context.json({ error: 'pane_scope_not_found' }, 404);
      }
      // Decision/Track provider bindings are upstream deliverables; unbound yields Unavailable.
      const activityPorts = options.activityPorts ?? { decisions: null, track: null };
      const result = await readActivity({
        scope,
        scopeWorkspaces: authorizedScopes,
        tab,
        decisions: activityPorts.decisions,
        track: activityPorts.track,
        authorizedScopes,
        pageSize: ports.pageSize,
        cursor: context.req.query('cursor'),
        scopeKey: context.req.query('scope'),
        revision: node.revision,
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
