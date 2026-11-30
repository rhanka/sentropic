import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { decodeNodeRecord } from '../../src/services/pane/node-provider';
import { buildBranchPage } from '../../src/services/pane/tree';
import { createPaneNamespaceModule } from '../../src/routes/pane';
import type { PaneNodeRecord } from '../../src/services/pane/access';
import type { AuthUser } from '../../src/middleware/auth';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';

const record: PaneNodeRecord = {
  nodeId: 'node-1',
  tenantId: 'tenant-1',
  revision: 'rev-7',
  portfolios: [],
};

const rawPortfolios = [
  { id: ULID_B, title: 'Second', order: 2, open: true, permanent: false, members: [], managers: [] },
  { id: ULID_A, title: 'First', order: 1, open: true, permanent: false, members: [], managers: [] },
  { id: 'not-a-ulid', title: 'Broken', order: 0, open: true, permanent: false, members: [], managers: [] },
];

const roles = {
  declaredConductor: (workspaceId: string) => workspaceId === 'ws-home' ? 'conductor-1' : null,
  registryRole: (ref: string) => ref === 'builder-1' ? 'builder' : null,
};

describe('pane node portfolios and roster', () => {
  it('orders headers and quarantines malformed portfolios without dropping siblings', () => {
    const decoded = decodeNodeRecord({ ...record, portfolios: rawPortfolios }, { roles, revokedRefs: new Set() });
    expect(decoded.headers.map((header) => header.id)).toEqual([ULID_A, ULID_B]);
    expect(decoded.quarantined).toEqual([{ index: 2, reason: 'invalid-id' }]);
  });

  it('rejects orphan and revoked bindings and paginates the authorized roster', async () => {
    const decoded = decodeNodeRecord({
      ...record,
      portfolios: [{
        id: ULID_A, title: 'First', order: 0, open: true, permanent: false,
        members: [
          { tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' as const },
          { tenantId: 't1', workspaceId: 'ws-orphan', home: false, status: 'active' as const },
        ],
        managers: [
          { tenantId: 't1', agentRef: 'conductor-1', roleRef: 'r1', assignmentRef: 'a1', targetWorkspaceId: 'ws-home', pinned: false },
          { tenantId: 't1', agentRef: 'builder-1', roleRef: 'r2', assignmentRef: 'a2', targetWorkspaceId: 'ws-home', pinned: false },
          { tenantId: 't1', agentRef: 'helper-1', roleRef: 'r4', assignmentRef: 'a4', targetWorkspaceId: 'ws-home', pinned: false },
          { tenantId: 't1', agentRef: 'gone-1', roleRef: 'r3', assignmentRef: 'a3', targetWorkspaceId: 'ws-home', pinned: false },
          { tenantId: 't1', agentRef: 'lost-1', roleRef: 'r5', assignmentRef: 'a5', targetWorkspaceId: 'ws-orphan', pinned: false },
        ],
      }],
    }, { roles, revokedRefs: new Set(['a3']) });
    const page = await buildBranchPage(decoded, { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, {
      isMemberAuthorized: async () => true,
      pageSize: 1,
    });
    expect(page.entries.map((entry) => entry.agentRef)).toEqual(['conductor-1']);
    expect(page.entries[0]?.roleLabel).toBe('conductor');
    const rest = await buildBranchPage(decoded, { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, {
      isMemberAuthorized: async () => true, pageSize: 10, cursor: page.nextCursor,
    });
    expect(rest.entries.map((entry) => entry.agentRef)).toEqual(['builder-1', 'helper-1']);
    expect(rest.entries.map((entry) => entry.roleLabel)).toEqual(['builder', 'agent']);
    expect(rest.nextCursor).toBeNull();
  });

  it('serves the validated tree branch over HTTP', async () => {
    const module = createPaneNamespaceModule({
      authenticate: async (context, next) => {
        context.set('user', { userId: 'u1', sessionId: 's1', role: 'editor', workspaceId: '' } as AuthUser);
        await next();
      },
      deps: {
        listNodes: async () => [],
        readNode: async () => ({ ...record, portfolios: rawPortfolios }),
        isTenantAuthorized: async () => true,
      },
      treePorts: { roles, revokedRefs: new Set(), isMemberAuthorized: async () => true },
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await app.request(`/nodes/node-1/tree?scope=portfolio/${ULID_A}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { headers: unknown[]; branch: { entries: unknown[] } };
    expect(body.headers).toHaveLength(2);
    expect(body.branch.entries).toEqual([]);
  });
});
