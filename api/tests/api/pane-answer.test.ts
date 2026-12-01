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
import type { DecisionRecord } from '../../src/services/pane/activity';
import { AnswerAlreadySettledError, UncertainAnswerError, type AnswerReceipt, type AnswerWriterPorts } from '../../src/services/pane/answer';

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

const decision = (overrides: Partial<DecisionRecord> & { ref: string }): DecisionRecord => ({
  authority: 'track',
  title: 'Valider',
  tenantId: 'tenant-allowed',
  workspaceId: 'ws-a',
  agentRef: 'conductor-1',
  assignmentRef: 'assign-1',
  revision: 'rev-3',
  impact: 'blocking',
  options: ['Yes', 'No'],
  portfolioId: null,
  answerForm: 'choice',
  dossierLink: null,
  ...overrides,
});

const stubNode = {
  nodeId: 'node-1',
  tenantId: 'tenant-allowed',
  revision: 'rev-1',
  portfolios: [],
} as unknown as PaneNodeRecord;

interface WriterHarness {
  readonly ports: AnswerWriterPorts;
  readonly settlements: Map<string, AnswerReceipt>;
  readonly receipts: Map<string, AnswerReceipt>;
}

const receiptKey = (ownerSub: string, nodeId: string, authority: string, ref: string, opId: string): string =>
  `${ownerSub}\n${nodeId}\n${authority}\n${ref}\n${opId}`;

const settlementKey = (nodeId: string, authority: string, ref: string): string =>
  `${nodeId}\n${authority}\n${ref}`;

const bumpAnswerRevision = (revision: string): string => {
  const sequence = Number(revision.split('-')[1] ?? '0');
  return `rev-${sequence + 1}`;
};

const makeWriter = (
  records: DecisionRecord[],
  options: { permitted?: (owner: PaneOwner, record: DecisionRecord) => Promise<boolean>; failFirstCommit?: boolean; revoked?: string[]; uncertainWithoutStore?: boolean } = {},
): WriterHarness => {
  const settlements = new Map<string, AnswerReceipt>();
  const receipts = new Map<string, AnswerReceipt>();
  let commitCalls = 0;
  const ports: AnswerWriterPorts = {
    findDecision: async (input) => {
      if (input.nodeId !== 'node-1') return null;
      return records.find((record) => record.authority === input.authority && record.ref === input.ref) ?? null;
    },
    isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
    isMemberAuthorized: async () => true,
    isAnswerPermitted: options.permitted ?? (async () => true),
    revokedRefs: new Set(options.revoked ?? []),
    loadReceipt: async (input) =>
      receipts.get(receiptKey(input.owner.sub, input.nodeId, input.authority, input.decisionRef, input.opId)) ?? null,
    loadSettlement: async (input) => settlements.get(settlementKey(input.nodeId, input.authority, input.decisionRef)) ?? null,
    commitAnswer: async ({ owner, nodeId, receipt }) => {
      commitCalls += 1;
      const key = settlementKey(nodeId, receipt.authority, receipt.decisionRef);
      const existing = settlements.get(key);
      if (existing && existing.opId !== receipt.opId) {
        throw new AnswerAlreadySettledError(existing.revision);
      }
      if (options.uncertainWithoutStore && commitCalls === 1) throw new UncertainAnswerError(receipt.opId);
      const settled: AnswerReceipt = { ...receipt, revision: bumpAnswerRevision(receipt.revision) };
      settlements.set(key, settled);
      receipts.set(receiptKey(owner.sub, nodeId, receipt.authority, receipt.decisionRef, receipt.opId), settled);
      if (options.failFirstCommit && commitCalls === 1) throw new UncertainAnswerError(receipt.opId);
      return settled;
    },
  };
  return { ports, settlements, receipts };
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
    answerPorts: writer.ports,
  });
  const app = new Hono();
  app.route('/', module.createRouter());
  return app;
};

const answer = (app: Hono, ref: string, body: Record<string, unknown>) =>
  app.request(`/nodes/node-1/decisions/${ref}/answers`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ authority: 'track', ...body }),
  });

describe('pane answer writer', () => {
  it('rejects unauthenticated answer submissions', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]), refusingAuthenticate);
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(401);
  });

  it('records an answer at the original writer without a conversation message', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(200);
    const body = await response.json() as { receipt: AnswerReceipt };
    expect(body.receipt).toMatchObject({ decisionRef: 'd1', option: 'Yes', revision: 'rev-4', opId: 'op-1' });
    expect(body.receipt.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(body).not.toHaveProperty('message');
    expect(Object.keys(body)).toEqual(['receipt']);
  });

  it('refuses a forged node without leaking the tenant', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await app.request('/nodes/node-9/decisions/d1/answers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' }),
    });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('tenant-allowed');
  });

  it('refuses an unknown decision opaquely', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await answer(app, 'd-missing', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'pane_node_not_found' });
  });

  it('forbids answering after revocation of the writer binding', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })], { revoked: ['assign-1'] });
    const app = buildApp(writer);
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.settlements.size).toBe(0);
  });

  it('routes same-named decisions to their exact reference', async () => {
    const writer = makeWriter([decision({ ref: 'd1' }), decision({ ref: 'd2' })]);
    const app = buildApp(writer);
    const first = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(first.status).toBe(200);
    const second = await answer(app, 'd2', { option: 'No', expectedRevision: 'rev-3', opId: 'op-2' });
    expect(second.status).toBe(200);
    expect(writer.settlements.get(settlementKey('node-1', 'track', 'd1'))?.option).toBe('Yes');
    expect(writer.settlements.get(settlementKey('node-1', 'track', 'd2'))?.option).toBe('No');
  });

  it('returns a conflict requiring refresh on a stale expected revision', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-2', opId: 'op-1' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_answer_conflict',
      reason: 'stale-revision',
      currentRevision: 'rev-3',
    });
  });

  it('returns the recorded receipt on an identical retry', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })]);
    const app = buildApp(writer);
    const body = { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' };
    const first = await response_json(await answer(app, 'd1', body));
    const second = await response_json(await answer(app, 'd1', body));
    expect(first).toEqual(second);
    expect(writer.settlements.size).toBe(1);
  });

  it('returns a conflict on changed-payload reuse of an operation ID', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const first = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(first.status).toBe(200);
    const second = await answer(app, 'd1', { option: 'No', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: 'pane_answer_conflict',
      reason: 'changed-payload',
      currentRevision: 'rev-4',
    });
  });

  it('reconciles a timeout-after-commit by operation ID', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })], { failFirstCommit: true });
    const app = buildApp(writer);
    const body = { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' };
    const lost = await answer(app, 'd1', body);
    expect(lost.status).toBe(200);
    const receipt = (await lost.json() as { receipt: AnswerReceipt }).receipt;
    expect(receipt).toMatchObject({ decisionRef: 'd1', option: 'Yes', opId: 'op-1' });
    const retry = await answer(app, 'd1', body);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ receipt });
    expect(writer.settlements.size).toBe(1);
  });

  it('asks for a same-operation retry while the outcome stays uncertain', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })], { uncertainWithoutStore: true });
    const app = buildApp(writer);
    const body = { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' };
    const lost = await answer(app, 'd1', body);
    expect(lost.status).toBe(503);
    expect(await lost.json()).toEqual({ error: 'pane_source_unavailable' });
    const retry = await answer(app, 'd1', body);
    expect(retry.status).toBe(200);
    expect(writer.settlements.size).toBe(1);
  });

  it('fails closed when revocation evidence is unknown (null set)', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })]);
    (writer.ports as unknown as { revokedRefs: ReadonlySet<string> | null }).revokedRefs = null;
    const app = buildApp(writer);
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.settlements.size).toBe(0);
  });

  it('refuses a workspace-denied caller at the #1100 member bar', async () => {
    const writer = makeWriter([decision({ ref: 'd1', tenantId: 'tenant-allowed', workspaceId: 'ws-a' })]);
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
      answerPorts: writer.ports,
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect([403, 404]).toContain(response.status);
    expect(writer.settlements.size).toBe(0);
  });

  it('rechecks revocation on identical retry (duplicate after revoke)', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })]);
    const app = buildApp(writer);
    const body = { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' };
    const first = await answer(app, 'd1', body);
    expect(first.status).toBe(200);
    (writer.ports.revokedRefs as unknown as Set<string>).add('assign-1');
    const second = await answer(app, 'd1', body);
    expect(second.status).toBe(403);
  });

  it('rejects a null JSON body with 400 (not 500)', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await app.request('/nodes/node-1/decisions/d1/answers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    });
    expect(response.status).toBe(400);
  });

  it('rejects a non-choice answer form with unsupported-form', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1', answerForm: 'none', options: [] })]));
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_answer_conflict',
      reason: 'unsupported-form',
      currentRevision: 'rev-3',
    });
  });

  it('settles exactly one of two concurrent distinct operation IDs', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })]);
    const app = buildApp(writer);
    const [first, second] = await Promise.all([
      answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' }),
      answer(app, 'd1', { option: 'No', expectedRevision: 'rev-3', opId: 'op-2' }),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect(writer.settlements.size).toBe(1);
  });

  it('fails the second concurrent commit atomically at the port', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })]);
    const owner = { iss: 'sentropic', sub: 'owner-sub-1' } as const;
    await writer.ports.commitAnswer({
      owner,
      nodeId: 'node-1',
      receipt: { authority: 'track', decisionRef: 'd1', option: 'Yes', revision: 'rev-3', opId: 'op-a', fingerprint: 'fpa' },
    });
    await expect(writer.ports.commitAnswer({
      owner,
      nodeId: 'node-1',
      receipt: { authority: 'track', decisionRef: 'd1', option: 'No', revision: 'rev-3', opId: 'op-b', fingerprint: 'fpb' },
    })).rejects.toBeInstanceOf(AnswerAlreadySettledError);
  });

  it('refuses a foreign-tenant decision opaquely through a valid node', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1', tenantId: 'tenant-foreign', workspaceId: 'ws-x' })]));
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('tenant-foreign');
  });

  it('refuses a mismatched authority opaquely', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await answer(app, 'd1', { authority: 'other', option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(404);
  });

  it('forbids a permission-port refusal without settling', async () => {
    const writer = makeWriter([decision({ ref: 'd1' })], { permitted: async () => false });
    const app = buildApp(writer);
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(403);
    expect(writer.settlements.size).toBe(0);
  });

  it('rejects an unknown option with unknown-option', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const response = await answer(app, 'd1', { option: 'Maybe', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: 'pane_answer_conflict',
      reason: 'unknown-option',
      currentRevision: 'rev-3',
    });
  });

  it('answers a portfolio-level row on the tenant grant (null workspace)', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1', workspaceId: null })]));
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(200);
  });

  it('returns unavailable when no answer writer is bound', async () => {
    const module = createPaneNamespaceModule({
      authenticate: stubAuthenticate,
      deps: {
        listNodes: async () => [{ nodeId: 'node-1', tenantId: 'tenant-allowed' }],
        readNode: async (_owner, nodeId) => (nodeId === 'node-1' ? stubNode : null),
        isTenantAuthorized: async (_owner, tenantId) => tenantId === 'tenant-allowed',
      },
      answerPorts: null,
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(response.status).toBe(503);
  });

  it('rejects an array body and a missing operation ID with 400', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const arrayResponse = await app.request('/nodes/node-1/decisions/d1/answers', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    });
    expect(arrayResponse.status).toBe(400);
    const missingResponse = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3' });
    expect(missingResponse.status).toBe(400);
  });

  it('settles a decision exactly once across distinct operation IDs', async () => {
    const app = buildApp(makeWriter([decision({ ref: 'd1' })]));
    const first = await answer(app, 'd1', { option: 'Yes', expectedRevision: 'rev-3', opId: 'op-1' });
    expect(first.status).toBe(200);
    const second = await answer(app, 'd1', { option: 'No', expectedRevision: 'rev-3', opId: 'op-2' });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({
      error: 'pane_answer_conflict',
      reason: 'already-answered',
      currentRevision: 'rev-4',
    });
  });
});

const response_json = async (response: Response) => response.json();
