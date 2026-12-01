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
import type { PaneNodeRecord, PaneOwner } from '../../src/services/pane/access';
import {
  UncertainPlacementError,
  type PlacementOp,
  type PlacementPortfolioState,
  type PlacementReceipt,
  type PlacementWriterPorts,
} from '../../src/services/pane/placement';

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

const PORTFOLIO_OPEN = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const PORTFOLIO_PINNED = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const PORTFOLIO_PERMANENT = '01ARZ3NDEKTSV4RRFFQ69G5FAW';

const portfolio = (overrides: Partial<PlacementPortfolioState> & { id: string }): PlacementPortfolioState => ({
  tenantId: 'tenant-allowed',
  permanent: false,
  revision: 'rev-3',
  open: false,
  assignmentRef: 'assign-1',
  agentRef: null,
  assignmentRefs: ['assign-1'],
  memberWorkspaces: [{ tenantId: 'tenant-allowed', workspaceId: 'ws-a' }],
  ...overrides,
});

const stubNode = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [],
} as unknown as PaneNodeRecord;

interface WriterHarness {
  readonly ports: PlacementWriterPorts;
  readonly applied: Map<string, PlacementReceipt>;
  readonly receipts: Map<string, PlacementReceipt>;
  readonly queuedStarts: string[];
  readonly liveSessions: string[];
  commits(): number;
}

const bumpRevision = (revision: string): string => {
  const sequence = Number(revision.split('-')[1] ?? '0');
  return `rev-${sequence + 1}`;
};

const placementReceiptKey = (ownerSub: string, nodeId: string, portfolioId: string, opId: string): string =>
  `${ownerSub}\n${nodeId}\n${portfolioId}\n${opId}`;

const makeWriter = (
  states: PlacementPortfolioState[],
  options: {
    permitted?: (owner: PaneOwner, record: PlacementPortfolioState, op: PlacementOp) => Promise<boolean>;
    revoked?: string[];
    advertisedOps?: readonly PlacementOp[] | null;
    bound?: boolean;
    failFirstCommit?: boolean;
    uncertainWithoutStore?: boolean;
  } = {},
): WriterHarness => {
  const live = new Map(states.map((state) => [state.id, { ...state }]));
  const applied = new Map<string, PlacementReceipt>();
  const receipts = new Map<string, PlacementReceipt>();
  const queuedStarts = ['start-1'];
  const liveSessions = ['sess-1'];
  let commitCalls = 0;
  const ports: PlacementWriterPorts = {
    bound: options.bound,
    advertisedOps: options.advertisedOps,
    revokedRefs: new Set(options.revoked ?? []),
    findPortfolio: async (input) => {
      if (input.nodeId !== 'node-1') return null;
      return live.get(input.id) ?? null;
    },
    isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
    isMemberAuthorized: async () => true,
    isPlacementPermitted: options.permitted ?? (async () => true),
    loadReceipt: async (input) =>
      receipts.get(placementReceiptKey(input.owner.sub, input.nodeId, input.portfolioId, input.opId)) ?? null,
    cancelQueuedStarts: async () => {
      queuedStarts.length = 0;
    },
    commitPlacement: async (input) => {
      commitCalls += 1;
      const current = live.get(input.portfolioId);
      if (!current) throw new Error('pane_placement_unknown_portfolio');
      const receipt: PlacementReceipt = {
        portfolioId: input.portfolioId,
        op: input.op,
        revision: bumpRevision(current.revision),
        opId: input.opId,
        fingerprint: input.fingerprint,
        target: input.target,
      };
      if (options.uncertainWithoutStore && commitCalls === 1) throw new UncertainPlacementError(receipt.opId);
      live.set(input.portfolioId, {
        ...current,
        revision: receipt.revision,
        open: input.op === 'close' ? false : input.op === 'open' ? true : current.open,
      });
      applied.set(receipt.portfolioId, receipt);
      receipts.set(placementReceiptKey(input.owner.sub, input.nodeId, receipt.portfolioId, receipt.opId), receipt);
      if (options.failFirstCommit && commitCalls === 1) throw new UncertainPlacementError(receipt.opId);
      return receipt;
    },
  };
  return { ports, applied, receipts, queuedStarts, liveSessions, commits: () => commitCalls };
};

const buildApp = (writer: WriterHarness, authenticate: MiddlewareHandler = stubAuthenticate) => {
  const module = createPaneNamespaceModule({
    authenticate,
    deps: {
      listNodes: async () => [{ nodeId: 'node-1', tenantId: 'tenant-allowed' }],
      readNode: async (_owner, nodeId) => (nodeId === 'node-1' ? stubNode : null),
      isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
    },
    treePorts: {
      roles: { declaredConductor: () => null, registryRole: () => null },
      revokedRefs: writer.ports.revokedRefs ?? null,
      isMemberAuthorized: async () => true,
    },
    placementPorts: writer.ports,
  });
  const app = new Hono();
  app.route('/', module.createRouter());
  return app;
};

const command = (app: Hono, portfolioId: string, body: unknown) =>
  app.request(`/nodes/node-1/portfolios/${portfolioId}/commands`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('pane placement writer', () => {
  it('rejects unauthenticated placement commands', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]), refusingAuthenticate);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(401);
  });

  it('applies a single durable open write with revision and operation ID', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(200);
    const body = await response.json() as { receipt: PlacementReceipt };
    expect(body.receipt).toMatchObject({ portfolioId: PORTFOLIO_OPEN, op: 'open', revision: 'rev-4', opId: 'op-1' });
    expect(body.receipt.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(body).not.toHaveProperty('message');
    expect(Object.keys(body)).toEqual(['receipt']);
    expect(writer.applied.size).toBe(1);
    expect(writer.commits()).toBe(1);
  });

  it('pins with an exact assignment target', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_PINNED })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_PINNED, {
      op: 'pin',
      expectedRevision: 'rev-3',
      opId: 'op-pin-1',
      target: 'assign-1',
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { receipt: PlacementReceipt };
    expect(body.receipt).toMatchObject({ portfolioId: PORTFOLIO_PINNED, op: 'pin', target: 'assign-1' });
  });

  it('refuses a forged node without leaking the tenant', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const response = await app.request(`/nodes/node-9/portfolios/${PORTFOLIO_OPEN}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ op: 'open', expectedRevision: 'rev-3', opId: 'op-1' }),
    });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('tenant-allowed');
  });

  it('refuses an unknown portfolio opaquely', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const response = await command(app, PORTFOLIO_PERMANENT, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'pane_node_not_found' });
  });

  it('forbids placement after revocation of the writer binding', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })], { revoked: ['assign-1'] });
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.applied.size).toBe(0);
    expect(writer.commits()).toBe(0);
  });

  it('rejects Close on the permanent portfolio', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_PERMANENT, permanent: true, open: true })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_PERMANENT, { op: 'close', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_placement_conflict',
      reason: 'permanent-close',
      currentRevision: 'rev-3',
    });
    expect(writer.applied.size).toBe(0);
  });

  it('cancels queued starts on close but leaves a live session running', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN, open: true })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'close', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(200);
    expect(writer.queuedStarts).toEqual([]);
    expect(writer.liveSessions).toEqual(['sess-1']);
  });

  it('returns a conflict requiring refresh on a stale expected revision', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-2', opId: 'op-1' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_placement_conflict',
      reason: 'stale-revision',
      currentRevision: 'rev-3',
    });
  });

  it('returns the recorded receipt on an identical retry', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })]);
    const app = buildApp(writer);
    const body = { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' };
    const first = await (await command(app, PORTFOLIO_OPEN, body)).json();
    const second = await (await command(app, PORTFOLIO_OPEN, body)).json();
    expect(first).toEqual(second);
    expect(writer.applied.size).toBe(1);
    expect(writer.commits()).toBe(1);
  });

  it('returns a conflict on changed-payload reuse of an operation ID', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const first = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(first.status).toBe(200);
    const second = await command(app, PORTFOLIO_OPEN, { op: 'close', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: 'pane_placement_conflict',
      reason: 'changed-payload',
      currentRevision: 'rev-4',
    });
  });

  it('reconciles a timeout-after-commit by operation ID', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })], { failFirstCommit: true });
    const app = buildApp(writer);
    const body = { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' };
    const lost = await command(app, PORTFOLIO_OPEN, body);
    expect(lost.status).toBe(200);
    const receipt = (await lost.json() as { receipt: PlacementReceipt }).receipt;
    expect(receipt).toMatchObject({ portfolioId: PORTFOLIO_OPEN, op: 'open', opId: 'op-1' });
    const retry = await command(app, PORTFOLIO_OPEN, body);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ receipt });
    expect(writer.applied.size).toBe(1);
  });

  it('fails closed when revocation evidence is unknown (null set)', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })]);
    (writer.ports as unknown as { revokedRefs: ReadonlySet<string> | null }).revokedRefs = null;
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.applied.size).toBe(0);
  });

  it('rejects a mismatched pin target against the portfolio assignments', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_PINNED })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_PINNED, {
      op: 'pin',
      expectedRevision: 'rev-3',
      opId: 'op-pin-1',
      target: 'assign-9',
    });
    expect(response.status).toBe(409);
    expect(writer.applied.size).toBe(0);
  });

  it('rejects a non-null target on unpin', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_PINNED })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_PINNED, {
      op: 'unpin',
      expectedRevision: 'rev-3',
      opId: 'op-unpin-1',
      target: 'assign-1',
    });
    expect(response.status).toBe(409);
    expect(writer.applied.size).toBe(0);
  });

  it('rejects a null JSON body with 400 (not 500)', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const response = await app.request(`/nodes/node-1/portfolios/${PORTFOLIO_OPEN}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    expect(response.status).toBe(400);
  });

  it('close survives a cancellation throw without a 500 after the durable write', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN, open: true })]);
    (writer as { queuedStarts: string[] }).queuedStarts.push('start-2');
    const inner = writer.ports.cancelQueuedStarts;
    let calls = 0;
    (writer.ports as unknown as { cancelQueuedStarts: () => Promise<void> }).cancelQueuedStarts = async () => {
      calls += 1;
      if (calls === 1) throw new Error('pane_cancel_transient');
      await inner();
    };
    const app = buildApp(writer);
    const body = { op: 'close', expectedRevision: 'rev-3', opId: 'op-1' } as const;
    const first = await command(app, PORTFOLIO_OPEN, body);
    expect(first.status).toBe(503);
    expect(await first.json()).toEqual({ error: 'pane_source_unavailable' });
    expect(writer.applied.size).toBe(1);
    expect(writer.queuedStarts).toEqual(['start-1', 'start-2']);
    const second = await command(app, PORTFOLIO_OPEN, body);
    expect(second.status).toBe(200);
    const receipt = (await second.json() as { receipt: PlacementReceipt }).receipt;
    expect(receipt).toMatchObject({ portfolioId: PORTFOLIO_OPEN, op: 'close', opId: 'op-1' });
    expect(writer.queuedStarts).toEqual([]);
    expect(writer.applied.size).toBe(1);
    expect(writer.commits()).toBe(1);
  });

  it('rejects a pin with a missing target', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_PINNED })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_PINNED, {
      op: 'pin',
      expectedRevision: 'rev-3',
      opId: 'op-pin-missing',
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_placement_conflict',
      reason: 'invalid-target',
      currentRevision: 'rev-3',
    });
    expect(writer.applied.size).toBe(0);
  });

  it('refuses a foreign-tenant portfolio opaquely through a valid node', async () => {
    const writer = makeWriter([
      portfolio({ id: PORTFOLIO_OPEN, tenantId: 'tenant-foreign', memberWorkspaces: [] }),
    ]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('tenant-foreign');
    expect(writer.applied.size).toBe(0);
  });

  it('asks for a same-operation retry while the outcome stays uncertain', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })], { uncertainWithoutStore: true });
    const app = buildApp(writer);
    const body = { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' };
    const lost = await command(app, PORTFOLIO_OPEN, body);
    expect(lost.status).toBe(503);
    expect(await lost.json()).toEqual({ error: 'pane_source_unavailable' });
    const retry = await command(app, PORTFOLIO_OPEN, body);
    expect(retry.status).toBe(200);
    expect(writer.applied.size).toBe(1);
  });

  it('refuses a workspace-denied caller opaquely', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })]);
    const module = createPaneNamespaceModule({
      authenticate: stubAuthenticate,
      deps: {
        listNodes: async () => [{ nodeId: 'node-1', tenantId: 'tenant-allowed' }],
        readNode: async (_owner, nodeId) => (nodeId === 'node-1' ? stubNode : null),
        isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
      },
      treePorts: {
        roles: { declaredConductor: () => null, registryRole: () => null },
        revokedRefs: writer.ports.revokedRefs ?? null,
        isMemberAuthorized: async () => false,
      },
      placementPorts: writer.ports,
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect([403, 404]).toContain(response.status);
    expect(writer.applied.size).toBe(0);
  });

  it('applies a command on the tenant grant when the portfolio has no members', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN, memberWorkspaces: [] })]);
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(200);
  });

  it('forbids a permission-port refusal without applying', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })], {
      permitted: async () => false,
    });
    const app = buildApp(writer);
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.applied.size).toBe(0);
  });

  it('rechecks revocation on identical retry (duplicate after revoke)', async () => {
    const writer = makeWriter([portfolio({ id: PORTFOLIO_OPEN })]);
    const app = buildApp(writer);
    const body = { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' };
    const first = await command(app, PORTFOLIO_OPEN, body);
    expect(first.status).toBe(200);
    (writer.ports.revokedRefs as unknown as Set<string>).add('assign-1');
    const second = await command(app, PORTFOLIO_OPEN, body);
    expect(second.status).toBe(403);
  });

  it('returns unavailable when no placement writer is bound', async () => {
    const module = createPaneNamespaceModule({
      authenticate: stubAuthenticate,
      deps: {
        listNodes: async () => [{ nodeId: 'node-1', tenantId: 'tenant-allowed' }],
        readNode: async (_owner, nodeId) => (nodeId === 'node-1' ? stubNode : null),
        isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
      },
      placementPorts: null,
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(503);
  });

  it('rejects an array body and a missing operation ID with 400', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_OPEN })]));
    const arrayResponse = await app.request(`/nodes/node-1/portfolios/${PORTFOLIO_OPEN}/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    expect(arrayResponse.status).toBe(400);
    const missingResponse = await command(app, PORTFOLIO_OPEN, { op: 'open', expectedRevision: 'rev-3' });
    expect(missingResponse.status).toBe(400);
  });

  it('returns unavailable for an operation the writer does not advertise', async () => {
    const app = buildApp(makeWriter([portfolio({ id: PORTFOLIO_PINNED })], { advertisedOps: ['open', 'close'] }));
    const response = await command(app, PORTFOLIO_PINNED, {
      op: 'pin',
      expectedRevision: 'rev-3',
      opId: 'op-pin-1',
      target: 'assign-9',
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'pane_source_unavailable' });
  });
});
