import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { readActivity } from '../../src/services/pane/activity';
import { PINNED_TRACK_PROVIDER } from '../../src/routes/namespaces/track';
import { createPaneNamespaceModule } from '../../src/routes/pane';
import type { AuthUser } from '../../src/middleware/auth';

const decisionSource = {
  listDecisions: async (input: { tenantId: string; workspaceId: string }) => {
    if (input.workspaceId === 'ws-other') {
      return [{ authority: 'track', ref: 'd-shared', title: 'Shared', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null }];
    }
    return [
      { authority: 'track', ref: 'd1', title: 'Valider', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', revision: 'r3', impact: 'blocking' as const, options: ['Yes', 'No'], portfolioId: null },
      { authority: 'track', ref: 'd-shared', title: 'Shared', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null },
      { authority: 'track', ref: 'd-hom', title: 'Other', tenantId: 't2', workspaceId: 'ws-x', agentRef: 'conductor-1', revision: 'r1', impact: 'awaited' as const, options: ['Yes'], portfolioId: null },
    ];
  },
};

const scopes = [{ tenantId: 't1', workspaceId: 'ws-home' }, { tenantId: 't1', workspaceId: 'ws-other' }];

describe('pane decisions and tracking', () => {
  it('attributes decisions exactly and deduplicates shared items', async () => {
    const portfolio = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: decisionSource, track: null, authorizedScopes: scopes,
    });
    expect(portfolio.coverage).toBe('complete');
    expect(portfolio.rows.map((row) => row.ref).sort()).toEqual(['d-shared', 'd1']);
    const agent = await readActivity({
      scope: { kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'builder-1' },
      scopeWorkspaces: scopes, tab: 'decisions', decisions: decisionSource, track: null, authorizedScopes: scopes,
    });
    expect(agent.rows).toEqual([]);
  });

  it('marks the view partial when an authorized source fails', async () => {
    const failing = { listDecisions: async (input: { workspaceId: string }) => {
      if (input.workspaceId === 'ws-other') throw new Error('provider down');
      return decisionSource.listDecisions({ tenantId: 't1', workspaceId: input.workspaceId });
    } };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: failing, track: null, authorizedScopes: scopes,
    });
    expect(result.coverage).toBe('partial');
    expect(result.rows.map((row) => row.ref).sort()).toEqual(['d-shared', 'd1']);
  });

  it('returns unavailable without a bound source and complete on a successful empty read', async () => {
    const unavailable = await readActivity({
      scope: { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, scopeWorkspaces: scopes,
      tab: 'tracking', decisions: null, track: null, authorizedScopes: scopes,
    });
    expect(unavailable).toEqual({ coverage: 'unavailable', rows: [], nextCursor: null });
    const empty = await readActivity({
      scope: { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, scopeWorkspaces: scopes,
      tab: 'tracking', decisions: null,
      track: { descriptor: PINNED_TRACK_PROVIDER, readItems: async () => ({ items: [], journalMissing: false }) },
      authorizedScopes: scopes,
    });
    expect(empty).toEqual({ coverage: 'complete', rows: [], nextCursor: null });
  });

  it('serves attributed activity over HTTP', async () => {
    const module = createPaneNamespaceModule({
      authenticate: async (context, next) => {
        context.set('user', { userId: 'u1', sessionId: 's1', role: 'editor', workspaceId: '' } as AuthUser);
        await next();
      },
      deps: {
        listNodes: async () => [],
        readNode: async () => ({ nodeId: 'node-1', tenantId: 't1', revision: 'rev-1', portfolios: [] }),
        isTenantAuthorized: async () => true,
      },
      treePorts: {
        roles: { declaredConductor: () => null, registryRole: () => null },
        revokedRefs: new Set(), isMemberAuthorized: async () => true,
      },
      activityPorts: { decisions: decisionSource, track: null },
    });
    const app = new Hono();
    app.route('/', module.createRouter());
    const response = await app.request('/nodes/node-1/activity?scope=workspace/t1/ws-home&tab=decisions');
    expect(response.status).toBe(200);
    const body = await response.json() as { coverage: string; rows: Array<{ ref: string }> };
    expect(body.coverage).toBe('complete');
    expect(body.rows.map((row) => row.ref).sort()).toEqual(['d-shared', 'd1']);
  });
});
