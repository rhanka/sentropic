import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { decodeNodeRecord } from '../../src/services/pane/node-provider';
import { buildBranchPage } from '../../src/services/pane/tree';
import { createPaneNamespaceModule } from '../../src/routes/pane';
import type { PaneNodeRecord } from '../../src/services/pane/access';
import type { AuthUser } from '../../src/middleware/auth';

const ULID_A = '01J00000000000000000000001';
const ULID_B = '01J00000000000000000000002';
const ULID_C = '01J00000000000000000000004';

const record: PaneNodeRecord = {
  nodeId: 'node-1',
  tenantId: 'tenant-1',
  revision: 'rev-7',
  portfolios: [],
};

const nodeOwner = { iss: 'sentropic', sub: 'u1' };

const pinnedPortfolio = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  name: 'First',
  owner: nodeOwner,
  nodeId: 'node-1',
  revision: 'rev-7',
  members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
  managers: [],
  open: true,
  permanent: false,
  order: 0,
  ...overrides,
});

const rawPortfolios = [
  pinnedPortfolio({
    id: ULID_B, name: 'Second', order: 2,
    members: [{ tenantId: 't1', workspaceId: 'ws-second', home: true, status: 'active' as const }],
  }),
  pinnedPortfolio({ id: ULID_A, order: 1 }),
  pinnedPortfolio({ id: 'not-a-ulid', name: 'Broken' }),
];

const roles = {
  declaredConductor: (workspaceId: string) => workspaceId === 'ws-home' ? 'conductor-1' : null,
  registryRole: (ref: string) => ref === 'builder-1' ? 'builder' : null,
};

describe('pane node portfolios and roster', () => {
  it('orders headers and quarantines malformed portfolios without dropping siblings', () => {
    const decoded = decodeNodeRecord({ ...record, portfolios: rawPortfolios }, { roles, revokedRefs: new Set() }, { owner: nodeOwner, nodeId: 'node-1' });
    expect(decoded.headers.map((header) => header.id)).toEqual([ULID_A, ULID_B]);
    expect(decoded.quarantined).toEqual([{ index: 2, reason: 'invalid-id' }]);
  });

  it('rejects orphan and revoked bindings and paginates the authorized roster', async () => {
    const decoded = decodeNodeRecord({
      ...record,
      portfolios: [pinnedPortfolio({
        id: ULID_A,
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
      })],
    }, { roles, revokedRefs: new Set(['a3']) }, { owner: nodeOwner, nodeId: 'node-1' });
    const page = await buildBranchPage(decoded, { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, {
      isMemberAuthorized: async () => true,
      pageSize: 1,
    });
    expect(page.entries.map((entry) => entry.agentRef)).toEqual(['builder-1']);
    expect(page.entries[0]?.roleLabel).toBe('builder');
    const rest = await buildBranchPage(decoded, { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, {
      isMemberAuthorized: async () => true, pageSize: 10, cursor: page.nextCursor,
    });
    expect(rest.entries.map((entry) => entry.agentRef)).toEqual(['conductor-1', 'helper-1']);
    expect(rest.entries.map((entry) => entry.roleLabel)).toEqual(['conductor', 'agent']);
    expect(rest.nextCursor).toBeNull();
  });

  it('denies roster entries without workspace authorization', async () => {
    const decoded = decodeNodeRecord(
      {
        ...record,
        portfolios: [{
          schemaVersion: 1, id: ULID_A, name: 'First', title: 'First',
          owner: { iss: 'sentropic', sub: 'u1' }, nodeId: 'node-1', revision: 'rev-7',
          members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
          managers: [{
            tenantId: 't1', agentRef: 'conductor-1', roleRef: 'r1', assignmentRef: 'a1',
            targetWorkspaceId: 'ws-home', pinned: false,
          }],
          open: true, permanent: false, order: 0,
        }],
      } as unknown as Parameters<typeof decodeNodeRecord>[0],
      { roles, revokedRefs: new Set() },
      { owner: nodeOwner, nodeId: 'node-1' },
    );
    const denied = await buildBranchPage(decoded, { kind: 'portfolio', portfolioId: ULID_A }, {
      isMemberAuthorized: async () => false,
    });
    expect(denied.entries).toEqual([]);
    const allowed = await buildBranchPage(decoded, { kind: 'portfolio', portfolioId: ULID_A }, {
      isMemberAuthorized: async () => true,
    });
    expect(allowed.entries.map((entry) => entry.agentRef)).toEqual(['conductor-1']);
  });

  it('drops managers while revocation evidence is unknown', () => {
    const decoded = decodeNodeRecord(
      {
        ...record,
        portfolios: [{
          schemaVersion: 1, id: ULID_A, name: 'First', title: 'First',
          owner: { iss: 'sentropic', sub: 'u1' }, nodeId: 'node-1', revision: 'rev-7',
          members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
          managers: [{
            tenantId: 't1', agentRef: 'conductor-1', roleRef: 'r1', assignmentRef: 'a1',
            targetWorkspaceId: 'ws-home', pinned: false,
          }],
          open: true, permanent: false, order: 0,
        }],
      } as unknown as Parameters<typeof decodeNodeRecord>[0],
      { roles, revokedRefs: null as unknown as ReadonlySet<string> },
      { owner: nodeOwner, nodeId: 'node-1' },
    );
    expect(decoded.portfolios[0]?.managers).toEqual([]);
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

describe('pane portfolio contract validation', () => {
  const owner = { iss: 'sentropic', sub: 'u1' };
  const contractPortfolio = (overrides: Record<string, unknown> = {}) => ({
    schemaVersion: 1, id: ULID_A, name: 'First', owner, nodeId: 'node-1', revision: 'rev-7',
    members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
    managers: [], open: true, permanent: false, order: 0, ...overrides,
  });
  const decode = (portfolios: unknown[]) => decodeNodeRecord(
    { ...record, portfolios } as unknown as Parameters<typeof decodeNodeRecord>[0],
    { roles, revokedRefs: new Set() },
    { owner, nodeId: 'node-1' },
  );
  const permanentPortfolio = (overrides: Record<string, unknown> = {}, supervisorRef = 'a-sup') => contractPortfolio({
    supervisorAssignmentRef: supervisorRef,
    managers: [{
      tenantId: 't1', agentRef: 'sup-1', roleRef: 'r0', assignmentRef: supervisorRef,
      targetWorkspaceId: null, pinned: true,
      restoreTarget: { workspaceId: 'ws-home', scopeRef: 'scope-home' },
    }],
    permanent: true,
    ...overrides,
  });

  it('requires the pinned record fields and quarantines incomplete entries', () => {
    const decoded = decode([
      contractPortfolio(),
      { ...contractPortfolio(), id: ULID_B, name: undefined },
      { ...contractPortfolio(), id: '01J0000000000000000000003', owner: undefined },
    ]);
    expect(decoded.portfolios.map((item) => item.id)).toEqual([ULID_A]);
    expect(decoded.quarantined.map((entry) => entry.reason)).toContain('invalid-record');
  });

  it('handles future schema versions opaquely while keeping trusted siblings', () => {
    const decoded = decode([
      contractPortfolio(),
      { ...contractPortfolio(), id: ULID_B, schemaVersion: 2 },
    ]);
    expect(decoded.portfolios.map((item) => item.id)).toEqual([ULID_A]);
    expect(decoded.quarantined).toContainEqual({ index: 1, reason: 'unsupported-schema' });
  });

  it('keeps exactly one home per filed workspace and recognizes at most one permanent', () => {
    const decoded = decode([
      permanentPortfolio({ order: 0 }),
      permanentPortfolio({ id: ULID_B, order: 1 }, 'a-sup-2'),
    ]);
    expect(decoded.portfolios.map((item) => item.permanent)).toEqual([true, false]);
    expect(decoded.quarantined.map((entry) => entry.reason)).toContain('duplicate-permanent');
    const homed = decode([
      contractPortfolio(),
      contractPortfolio({ id: ULID_B, order: 1 }),
    ]);
    const secondHome = homed.portfolios.find((item) => item.id === ULID_B)?.members[0];
    expect(secondHome).toMatchObject({ workspaceId: 'ws-home', home: false });
    expect(homed.quarantined.map((entry) => entry.reason)).toContain('duplicate-home');
  });

  it('enforces unique placement pairs, status consistency and quarantined-home isolation', () => {
    const manager = { tenantId: 't1', agentRef: 'conductor-1', roleRef: 'r1', assignmentRef: 'a1', targetWorkspaceId: 'ws-home', pinned: false };
    const pairs = decode([contractPortfolio({ managers: [manager, { ...manager, agentRef: 'other-1' }] })]);
    expect(pairs.portfolios[0]?.managers.map((item) => item.agentRef)).toEqual(['conductor-1']);
    expect(pairs.quarantined.map((entry) => entry.reason)).toContain('duplicate-placement');
    const conflict = decode([
      contractPortfolio(),
      contractPortfolio({
        id: ULID_B, order: 1,
        members: [{ tenantId: 't1', workspaceId: 'ws-home', home: false, status: 'inactive' }],
      }),
    ]);
    expect(conflict.portfolios.find((item) => item.id === ULID_B)?.members).toEqual([]);
    expect(conflict.quarantined.map((entry) => entry.reason)).toContain('status-conflict');
    const isolated = decode([
      { ...contractPortfolio(), id: 'not-a-ulid' },
      contractPortfolio({
        id: ULID_B, order: 1,
        members: [{ tenantId: 't1', workspaceId: 'ws-home', home: false, status: 'active' }],
      }),
    ]);
    expect(isolated.portfolios.find((item) => item.id === ULID_B)?.members).toEqual([]);
  });

  it('quarantines duplicate members instead of dropping them silently', () => {
    const decoded = decode([contractPortfolio({
      members: [
        { tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' },
        { tenantId: 't1', workspaceId: 'ws-home', home: false, status: 'active' },
      ],
    })]);
    expect(decoded.portfolios[0]?.members).toHaveLength(1);
    expect(decoded.quarantined).toContainEqual({ index: 0, reason: 'duplicate-member' });
  });

  it('quarantines portfolios bound to another owner or node', () => {
    const expected = { owner, nodeId: 'node-1' } as unknown as Parameters<typeof decodeNodeRecord>[2];
    const foreignOwner = decodeNodeRecord(
      { ...record, portfolios: [{ ...contractPortfolio(), owner: { iss: 'sentropic', sub: 'intruder' } }] } as unknown as Parameters<typeof decodeNodeRecord>[0],
      { roles, revokedRefs: new Set() },
      expected,
    );
    expect(foreignOwner.portfolios).toEqual([]);
    expect(foreignOwner.quarantined.map((entry) => entry.reason)).toContain('owner-mismatch');
    const foreignNode = decodeNodeRecord(
      { ...record, portfolios: [{ ...contractPortfolio(), nodeId: 'node-other' }] } as unknown as Parameters<typeof decodeNodeRecord>[0],
      { roles, revokedRefs: new Set() },
      expected,
    );
    expect(foreignNode.portfolios).toEqual([]);
    expect(foreignNode.quarantined.map((entry) => entry.reason)).toContain('node-mismatch');
  });

  it('quarantines portfolios with malformed member or manager interiors', () => {
    const badMember = decode([
      { ...contractPortfolio(), id: ULID_B, members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true }] },
    ]);
    expect(badMember.portfolios.map((item) => item.id)).not.toContain(ULID_B);
    expect(badMember.quarantined.map((entry) => entry.reason)).toContain('invalid-record');
    const pinnedNoTarget = decode([
      contractPortfolio({
        id: ULID_C,
        managers: [{ tenantId: 't1', agentRef: 'a1', roleRef: 'r1', assignmentRef: 'a9', targetWorkspaceId: 'ws-home', pinned: true }],
      }),
    ]);
    expect(pinnedNoTarget.portfolios.map((item) => item.id)).not.toContain(ULID_C);
    expect(pinnedNoTarget.quarantined.map((entry) => entry.reason)).toContain('invalid-record');
  });

  it('requires the permanent supervisor assignment and a pinned restore manager', () => {
    const bare = decode([contractPortfolio({ permanent: true })]);
    expect(bare.portfolios).toEqual([]);
    expect(bare.quarantined.map((entry) => entry.reason)).toContain('invalid-record');
  });

  it('resolves roleRef labels and strips the legacy display prefix', () => {
    const labeled = { ...roles, roleLabel: (ref: string) => ref === 'r-custom' ? 'custom-role' : null };
    const decoded = decodeNodeRecord(
      {
        ...record,
        portfolios: [contractPortfolio({
          name: 'P1 · Transverse',
          managers: [{ tenantId: 't1', agentRef: 'custom-1', roleRef: 'r-custom', assignmentRef: 'a9', targetWorkspaceId: 'ws-home', pinned: false }],
        })],
      } as unknown as Parameters<typeof decodeNodeRecord>[0],
      { roles: labeled, revokedRefs: new Set() },
      { owner, nodeId: 'node-1' },
    );
    expect(decoded.portfolios[0]?.managers[0]?.roleLabel).toBe('custom-role');
    expect(decoded.portfolios[0]?.title).toBe('Transverse');
    expect(decoded.headers[0]).toMatchObject({ id: ULID_A, title: 'Transverse' });
  });
});

describe('pane tree branch contract', () => {
  const owner = { iss: 'sentropic', sub: 'u1' };
  const branchRecord = {
    nodeId: 'node-1', tenantId: 't1', revision: 'rev-7',
    portfolios: [{
      schemaVersion: 1, id: ULID_A, name: 'First', owner, nodeId: 'node-1', revision: 'rev-7',
      members: [
        { tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' },
        { tenantId: 't1', workspaceId: 'ws-audit', home: false, status: 'active' },
      ],
      managers: [
        { tenantId: 't1', agentRef: 'helper-1', roleRef: 'r4', assignmentRef: 'a4', targetWorkspaceId: 'ws-home', pinned: true, restoreTarget: { workspaceId: 'ws-home', scopeRef: 'scope-home' } },
        { tenantId: 't1', agentRef: 'conductor-1', roleRef: 'r1', assignmentRef: 'a1', targetWorkspaceId: 'ws-home', pinned: false },
        { tenantId: 't1', agentRef: 'builder-1', roleRef: 'r2', assignmentRef: 'a2', targetWorkspaceId: 'ws-home', pinned: false },
        { tenantId: 't1', agentRef: 'placement-1', roleRef: 'r5', assignmentRef: 'a5', targetWorkspaceId: null, pinned: false },
      ],
      open: true, permanent: false, order: 0,
    }],
  } as unknown as PaneNodeRecord;

  const serveBranch = (query: string, isMemberAuthorized: (tenantId: string, workspaceId: string) => Promise<boolean> = async () => true) => {
    const module = createPaneNamespaceModule({
      authenticate: async (context, next) => {
        context.set('user', { userId: 'u1', sessionId: 's1', role: 'editor', workspaceId: '' } as AuthUser);
        await next();
      },
      deps: {
        listNodes: async () => [],
        readNode: async () => branchRecord,
        isTenantAuthorized: async () => true,
      },
      treePorts: { roles, revokedRefs: new Set(), isMemberAuthorized },
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    return app.request(`/nodes/node-1/tree${query}`);
  };

  it('rejects missing, invalid and unknown scopes instead of serving an empty branch', async () => {
    expect((await serveBranch('')).status).toBe(400);
    expect((await serveBranch('?scope=bogus')).status).toBe(400);
    expect((await serveBranch(`?scope=portfolio/01J0000000000000000000009`)).status).toBe(404);
  });

  it('serves the portfolioId alias for the tree branch', async () => {
    const response = await serveBranch(`?portfolioId=${ULID_A}`);
    expect(response.status).toBe(200);
    const body = await response.json() as { branch: { entries: unknown[] } };
    expect(body.branch.entries).not.toEqual([]);
  });

  it('sorts roster entries stably, keeps pins and binds cursors to scope and revision', async () => {
    const response = await serveBranch(`?scope=portfolio/${ULID_A}`);
    const body = await response.json() as { branch: { entries: Array<{ agentRef: string; pinned: boolean }> } };
    expect(body.branch.entries.map((entry) => entry.agentRef)).toEqual(['builder-1', 'conductor-1', 'helper-1', 'placement-1']);
    expect(body.branch.entries.find((entry) => entry.agentRef === 'helper-1')?.pinned).toBe(true);
    const tampered = await serveBranch(`?scope=portfolio/${ULID_A}&cursor=${Buffer.from(JSON.stringify({ o: 99 }), 'utf8').toString('base64url')}`);
    const tamperedBody = await tampered.json() as { branch: { entries: unknown[] } };
    expect(tamperedBody.branch.entries).not.toEqual([]);
  });

  it('omits quarantine metadata from the tree response', async () => {
    const hiddenRecord = {
      nodeId: 'node-1', tenantId: 't1', revision: 'rev-7',
      portfolios: [
        {
          schemaVersion: 1, id: ULID_A, name: 'First', owner, nodeId: 'node-1', revision: 'rev-7',
          members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
          managers: [], open: true, permanent: false, order: 0,
        },
        {
          schemaVersion: 1, id: ULID_B, name: 'Second', owner, nodeId: 'node-1', revision: 'rev-7',
          members: [
            { tenantId: 't1', workspaceId: 'ws-hidden', home: true, status: 'active' },
            { tenantId: 't1', workspaceId: 'ws-hidden', home: false, status: 'active' },
          ],
          managers: [], open: true, permanent: false, order: 1,
        },
      ],
    } as unknown as PaneNodeRecord;
    const module = createPaneNamespaceModule({
      authenticate: async (context, next) => {
        context.set('user', { userId: 'u1', sessionId: 's1', role: 'editor', workspaceId: '' } as AuthUser);
        await next();
      },
      deps: {
        listNodes: async () => [],
        readNode: async () => hiddenRecord,
        isTenantAuthorized: async () => true,
      },
      treePorts: {
        roles, revokedRefs: new Set(),
        isMemberAuthorized: async (_tenantId, workspaceId) => workspaceId === 'ws-home',
      },
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await app.request(`/nodes/node-1/tree?scope=portfolio/${ULID_A}`);
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).not.toHaveProperty('quarantined');
  });

  it('authorizes null-target placement managers against member workspaces', async () => {
    const denied = await serveBranch(`?scope=portfolio/${ULID_A}`, async () => false);
    expect(denied.status).toBe(404);
    const decoded = decodeNodeRecord(branchRecord, { roles, revokedRefs: new Set() }, { owner, nodeId: 'node-1' });
    const dropped = await buildBranchPage(decoded, { kind: 'portfolio', portfolioId: ULID_A }, {
      isMemberAuthorized: async () => false,
    });
    expect(dropped.entries).toEqual([]);
    const allowed = await serveBranch(`?scope=portfolio/${ULID_A}`, async (_tenantId, workspaceId) => workspaceId === 'ws-home');
    const allowedBody = await allowed.json() as { branch: { entries: Array<{ agentRef: string }> } };
    expect(allowedBody.branch.entries.map((entry) => entry.agentRef)).toEqual(['builder-1', 'conductor-1', 'helper-1', 'placement-1']);
  });
});
