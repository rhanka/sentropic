import { describe, expect, it } from 'vitest';
import { Hono, type MiddlewareHandler } from 'hono';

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

const stubNode: PaneNodeRecord = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [{ id: '01J0000000000000000000001', title: 'Transverse', open: true }],
};

const buildApp = (bindings: PaneNodeBinding[], nodes: PaneNodeRecord[], allowedTenants: string[]) => {
  const module = createPaneNamespaceModule({
    authenticate: stubAuthenticate,
    deps: {
      listNodes: async () => bindings,
      readNode: async (_owner, nodeId) => nodes.find((node) => node.nodeId === nodeId) ?? null,
      isTenantAuthorized: async (_owner, tenantId) => allowedTenants.includes(tenantId),
    },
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
      node: { nodeId: 'node-1', visibilityRevision: 'rev-1', portfolios: stubNode.portfolios },
    });
  });
});
