import { describe, expect, it, vi } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';

vi.mock('../../src/services/identity/cm-http-principal', () => ({
  authenticateCmHttpRequest: async () => ({
    accepted: true,
    principal: {
      role: 'editor',
      session: { userId: 'owner-sub-1', sessionId: 'session-1' },
      sessionRecord: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
      user: { email: 'owner@example.com', displayName: 'Owner' },
    },
  }),
  publishCmAuthenticationRefusal: () => new Response(JSON.stringify({ error: 'Authentication required' }), { status: 401 }),
}));

import type { AuthUser } from '../../src/middleware/auth';
import { createPaneNamespaceModule } from '../../src/routes/pane';
import type { PaneNodeBinding, PaneNodeRecord } from '../../src/services/pane/access';

const stubUser: AuthUser = {
  userId: 'owner-sub-1',
  sessionId: 'session-1',
  role: 'editor',
  workspaceId: '',
  email: 'owner@example.com',
  displayName: 'Owner',
};

const stubAuthenticate: MiddlewareHandler = async (context, next) => {
  context.set('user', stubUser);
  await next();
};

const refusingAuthenticate: MiddlewareHandler = async (context) => context.json({ error: 'Authentication required' }, 401);

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_EMPTY = '01J00000000000000000000003';

const fullPortfolioA = {
  schemaVersion: 1,
  id: ULID_A,
  name: 'Transverse',
  title: 'Transverse',
  owner: { iss: 'sentropic', sub: 'owner-sub-1' },
  nodeId: 'node-1',
  revision: 'rev-1',
  members: [{ tenantId: 'tenant-allowed', workspaceId: 'ws-a', home: true, status: 'active' }],
  managers: [],
  open: true,
  permanent: false,
  order: 0,
};

const fullPortfolioB = {
  schemaVersion: 1,
  id: ULID_B,
  name: 'Second',
  title: 'Second',
  owner: { iss: 'sentropic', sub: 'owner-sub-1' },
  nodeId: 'node-1',
  revision: 'rev-1',
  members: [{ tenantId: 'tenant-allowed', workspaceId: 'ws-b', home: true, status: 'active' }],
  managers: [],
  open: true,
  permanent: false,
  order: 1,
};

const stubNode = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [fullPortfolioA],
} as unknown as PaneNodeRecord;

const stubNodeTwoPortfolios = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [fullPortfolioA, fullPortfolioB],
} as unknown as PaneNodeRecord;

const fullPortfolioEmpty = {
  schemaVersion: 1,
  id: ULID_EMPTY,
  name: 'Empty',
  title: 'Empty',
  owner: { iss: 'sentropic', sub: 'owner-sub-1' },
  nodeId: 'node-1',
  revision: 'rev-1',
  members: [],
  managers: [],
  open: true,
  permanent: false,
  order: 2,
};

const stubNodeWithEmpty = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [fullPortfolioA, fullPortfolioEmpty],
} as unknown as PaneNodeRecord;

const allowAllTreePorts = { roles: { declaredConductor: () => null, registryRole: () => null }, revokedRefs: new Set<string>(), isMemberAuthorized: async () => true };

const buildApp = (bindings: PaneNodeBinding[], nodes: PaneNodeRecord[], allowedTenants: string[], treePorts = allowAllTreePorts) => {
  const module = createPaneNamespaceModule({
    authenticate: stubAuthenticate,
    deps: {
      listNodes: async () => bindings,
      readNode: async (_owner, nodeId) => nodes.find((node) => node.nodeId === nodeId) ?? null,
      isTenantAuthorized: async (_owner, tenantId) => allowedTenants.includes(tenantId),
    },
    treePorts,
  });
  const app = new Hono();
  app.route('/', module.createRouter());
  return app;
};

describe('pane node access', () => {
  it('rejects unauthenticated pane reads', async () => {
    const module = createPaneNamespaceModule({ authenticate: refusingAuthenticate });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await app.request('/nodes');
    expect(response.status).toBe(401);
  });

  it('reads an empty node list for an owner with no bindings', async () => {
    const app = buildApp([], [], []);
    const response = await app.request('/nodes');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ nodes: [] });
  });

  it('lists only authorized nodes on discovery', async () => {
    const app = buildApp(
      [{ nodeId: 'node-1', tenantId: 'tenant-allowed' }, { nodeId: 'node-2', tenantId: 'tenant-denied' }],
      [stubNode],
      ['tenant-allowed'],
    );
    const response = await app.request('/nodes');
    expect(response.status).toBe(200);
    const body = await response.json() as { nodes: Array<{ nodeId: string }> };
    expect(body.nodes.map((node) => node.nodeId)).toEqual(['node-1']);
    expect(JSON.stringify(body)).not.toContain('tenant-denied');
  });

  it('refuses a node bound to an unauthorized tenant without leaking it', async () => {
    const app = buildApp([{ nodeId: 'node-9', tenantId: 'tenant-denied' }], [{
      nodeId: 'node-9', tenantId: 'tenant-denied', revision: 'rev-9', portfolios: [],
    }], []);
    const response = await app.request('/nodes/node-9');
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('tenant-denied');
  });

  it('reads the authorized node header outside the conversation workspace binding', async () => {
    const app = buildApp([{ nodeId: 'node-1', tenantId: 'tenant-allowed' }], [stubNode], ['tenant-allowed']);
    const response = await app.request('/nodes/node-1?workspace_id=forged-workspace');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      node: { nodeId: 'node-1', visibilityRevision: 'rev-1', portfolios: [{ id: ULID_A, title: 'Transverse', open: true }] },
    });
  });

  it('projects node headers without the unfiltered member and manager slices', async () => {
    const app = buildApp([{ nodeId: 'node-1', tenantId: 'tenant-allowed' }], [stubNodeTwoPortfolios], ['tenant-allowed']);
    const response = await app.request('/nodes/node-1');
    expect(response.status).toBe(200);
    const body = await response.json() as { node: { portfolios: unknown[] } };
    expect(body.node.portfolios).toEqual([
      { id: ULID_A, title: 'Transverse', open: true },
      { id: ULID_B, title: 'Second', open: true },
    ]);
    expect(JSON.stringify(body)).not.toContain('members');
    expect(JSON.stringify(body)).not.toContain('managers');
  });

  it('filters node headers and tree branches by authorized workspace membership', async () => {
    const denied: typeof allowAllTreePorts = {
      ...allowAllTreePorts,
      isMemberAuthorized: async (_tenantId, workspaceId) => workspaceId === 'ws-a',
    };
    const app = buildApp([{ nodeId: 'node-1', tenantId: 'tenant-allowed' }], [stubNodeTwoPortfolios], ['tenant-allowed'], denied);
    const header = await app.request('/nodes/node-1');
    expect(header.status).toBe(200);
    expect((await header.json() as { node: { portfolios: Array<{ id: string }> } }).node.portfolios.map((item) => item.id)).toEqual([ULID_A]);
    const branch = await app.request(`/nodes/node-1/tree?scope=portfolio/${ULID_A}`);
    expect(branch.status).toBe(200);
    const forbidden = await app.request(`/nodes/node-1/tree?scope=portfolio/${ULID_B}`);
    expect(forbidden.status).toBe(404);
  });

  it('keeps zero-member portfolios in the header slice', async () => {
    const app = buildApp([{ nodeId: 'node-1', tenantId: 'tenant-allowed' }], [stubNodeWithEmpty], ['tenant-allowed']);
    const response = await app.request('/nodes/node-1');
    expect(response.status).toBe(200);
    const body = await response.json() as { node: { portfolios: Array<{ id: string; title: string; open: boolean }> } };
    expect(body.node.portfolios.map((item) => item.id)).toEqual([ULID_A, ULID_EMPTY]);
  });

  it('serves an empty branch for a zero-member portfolio scope', async () => {
    const app = buildApp([{ nodeId: 'node-1', tenantId: 'tenant-allowed' }], [stubNodeWithEmpty], ['tenant-allowed']);
    const response = await app.request(`/nodes/node-1/tree?scope=portfolio/${ULID_EMPTY}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { branch: { entries: unknown[] } };
    expect(body.branch.entries).toEqual([]);
  });

  it('serves activity for a zero-member portfolio scope instead of refusing it', async () => {
    const module = createPaneNamespaceModule({
      authenticate: stubAuthenticate,
      deps: {
        listNodes: async () => [],
        readNode: async () => stubNodeWithEmpty,
        isTenantAuthorized: async () => true,
      },
      treePorts: allowAllTreePorts,
      activityPorts: { decisions: { listDecisions: async () => [] }, track: null },
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await app.request(`/nodes/node-1/activity?scope=portfolio/${ULID_EMPTY}&tab=decisions`);
    expect(response.status).toBe(200);
    const body = await response.json() as { coverage: string; rows: unknown[] };
    expect(body.coverage).toBe('complete');
    expect(body.rows).toEqual([]);
  });
});

describe('pane session principal', () => {
  it('authenticates the principal without workspace binding or recovery', async () => {
    const { requirePanePrincipal } = await import('../../src/middleware/auth');
    const seen: Array<{ workspaceId: string; userId: string }> = [];
    const app = new Hono();
    app.use('*', requirePanePrincipal);
    app.get('/probe', (context) => {
      const user = context.get('user');
      seen.push({ workspaceId: user.workspaceId, userId: user.userId });
      return context.json({ ok: true });
    });
    const response = await app.request('/probe?workspace_id=forged-workspace');
    expect(response.status).toBe(200);
    expect(seen).toEqual([{ workspaceId: '', userId: 'owner-sub-1' }]);
  });

  it('mounts the product pane router under the product /api/v1/pane prefix', async () => {
    const { createPaneNamespaceModule, PANE_READ_PATHS } = await import('../../src/routes/pane');
    expect(PANE_READ_PATHS).toHaveLength(4);
    const app = new Hono();
    app.route('/api/v1/pane', createPaneNamespaceModule({ authenticate: stubAuthenticate }).createRouter());
    const response = await app.request('/api/v1/pane/nodes');
    expect(response.status).toBe(503);
  });
});

describe('pane unbound source', () => {
  it('refuses discovery and node reads explicitly while the product source is unbound', async () => {
    const module = createPaneNamespaceModule({ authenticate: stubAuthenticate });
    const app = new Hono();
    app.route('/', module.createRouter());
    const discovery = await app.request('/nodes');
    expect(discovery.status).toBe(503);
    expect(await discovery.json()).toEqual({ error: 'pane_source_unavailable' });
    const node = await app.request('/nodes/node-1');
    expect(node.status).toBe(503);
  });
});

describe('pane tenant authorization binding', () => {
  const tenantPorts = {
    isApprovedMember: async (_userId: string, tenantId: string) => tenantId === 't-ok' || tenantId === 't-noworkspace' || tenantId === 't-off',
    findTenant: async (tenantId: string) => tenantId === 't-off' ? { status: 'suspended' } : tenantId === 't-unknown' ? null : { status: 'active' },
    listUserWorkspaceTenants: async (_userId: string) => ['t-ok', 't-off'],
  };

  it('binds tenant access to approved membership, active status and workspace membership', async () => {
    const product = await import('../../src/services/pane/product') as unknown as {
      isTenantBindingAuthorized: (userId: string, tenantId: string, ports: unknown) => Promise<boolean>;
    };
    expect(typeof product.isTenantBindingAuthorized).toBe('function');
    expect(await product.isTenantBindingAuthorized('u1', 't-ok', tenantPorts)).toBe(true);
    expect(await product.isTenantBindingAuthorized('u1', 't-pending', tenantPorts)).toBe(false);
    expect(await product.isTenantBindingAuthorized('u1', 't-off', tenantPorts)).toBe(false);
    expect(await product.isTenantBindingAuthorized('u1', 't-unknown', tenantPorts)).toBe(false);
    expect(await product.isTenantBindingAuthorized('u1', 't-noworkspace', tenantPorts)).toBe(false);
  });

  it('authorizes tenants without requiring a workspace membership', async () => {
    const product = await import('../../src/services/pane/product') as unknown as {
      isTenantBindingAuthorized: (userId: string, tenantId: string, ports: unknown) => Promise<boolean>;
    };
    const ports = {
      isApprovedMember: async (_userId: string, tenantId: string) => tenantId === 't-ok',
      findTenant: async (tenantId: string) => tenantId === 't-ok' ? { status: 'active' } : null,
      listUserWorkspaceTenants: async (_userId: string) => [] as string[],
    };
    expect(await product.isTenantBindingAuthorized('u1', 't-ok', ports)).toBe(true);
  });

  it('binds member access to tenant approval, workspace binding and the hidden-workspace rule', async () => {
    const routes = await import('../../src/routes/pane') as unknown as {
      isMemberBindingAuthorized: (userId: string, tenantId: string, workspaceId: string, ports: unknown) => Promise<boolean>;
    };
    expect(typeof routes.isMemberBindingAuthorized).toBe('function');
    const memberPorts = {
      isApprovedMember: async (_userId: string, tenantId: string) => tenantId !== 't-pending',
      findTenant: async (tenantId: string) => tenantId === 't-off' ? { status: 'suspended' } : { status: 'active' },
      findWorkspace: async (workspaceId: string) => workspaceId === 'ws-elsewhere' ? { tenantId: 't-other' } : workspaceId === 'ws-missing' ? null : { tenantId: 't-ok' },
      getRole: async (_userId: string, workspaceId: string) => workspaceId === 'ws-norole' ? null : workspaceId === 'ws-hidden' ? 'editor' : workspaceId === 'ws-hidden-admin' ? 'admin' : 'editor',
      isHidden: async (workspaceId: string) => workspaceId === 'ws-hidden' || workspaceId === 'ws-hidden-admin',
    };
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-a', memberPorts)).toBe(true);
    expect(await routes.isMemberBindingAuthorized('u1', 't-pending', 'ws-a', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-off', 'ws-a', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-elsewhere', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-missing', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-norole', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-hidden', memberPorts)).toBe(false);
    expect(await routes.isMemberBindingAuthorized('u1', 't-ok', 'ws-hidden-admin', memberPorts)).toBe(true);
  });
});
