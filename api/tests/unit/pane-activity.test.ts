import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import { readActivity } from '../../src/services/pane/activity';
import { PINNED_TRACK_PROVIDER } from '../../src/routes/namespaces/track';
import { createPaneNamespaceModule } from '../../src/routes/pane';
import type { AuthUser } from '../../src/middleware/auth';

const decisionSource = {
  listDecisions: async (input: { tenantId: string; workspaceId: string }) => {
    if (input.workspaceId === 'ws-other') {
      return [{ authority: 'track', ref: 'd-shared', title: 'Shared', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null }];
    }
    return [
      { authority: 'track', ref: 'd1', title: 'Valider', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: null, revision: 'r3', impact: 'blocking' as const, options: ['Yes', 'No'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
      { authority: 'track', ref: 'd-shared', title: 'Shared', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
      { authority: 'track', ref: 'd-hom', title: 'Other', tenantId: 't2', workspaceId: 'ws-x', agentRef: 'conductor-1', assignmentRef: null, revision: 'r1', impact: 'awaited' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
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

  it('returns tracking items and marks a missing journal partial', async () => {
    const track = {
      descriptor: PINNED_TRACK_PROVIDER,
      readItems: async (input: { tenantId: string; workspaceId: string }) => {
        if (input.workspaceId === 'ws-other') return { items: [], journalMissing: true };
        return {
          items: [{
            authority: 'track', ref: 't-track-1', title: 'Ship', state: 'open',
            tenantId: 't1', workspaceId: 'ws-home', actorRefs: ['conductor-1'],
          }],
          journalMissing: false,
        };
      },
    };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'tracking',
      decisions: null, track, authorizedScopes: scopes,
    });
    expect(result.coverage).toBe('partial');
    expect(result.rows.map((row) => row.ref)).toEqual(['t-track-1']);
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
        readNode: async () => ({
          nodeId: 'node-1', tenantId: 't1', revision: 'rev-1',
          portfolios: [{
            schemaVersion: 1, id: '01J00000000000000000000001', name: 'First',
            title: 'First', owner: { iss: 'sentropic', sub: 'u1' }, nodeId: 'node-1', revision: 'rev-1',
            members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
            managers: [], open: true, permanent: false, order: 0,
          }],
        }),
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

  it('refuses scopes for workspaces outside the validated node record', async () => {
    const module = createPaneNamespaceModule({
      authenticate: async (context, next) => {
        context.set('user', { userId: 'u1', sessionId: 's1', role: 'editor', workspaceId: '' } as AuthUser);
        await next();
      },
      deps: {
        listNodes: async () => [],
        readNode: async () => ({
          nodeId: 'node-1', tenantId: 't1', revision: 'rev-1',
          portfolios: [{
            schemaVersion: 1, id: '01J00000000000000000000001', name: 'First',
            title: 'First', owner: { iss: 'sentropic', sub: 'u1' }, nodeId: 'node-1', revision: 'rev-1',
            members: [{ tenantId: 't1', workspaceId: 'ws-home', home: true, status: 'active' }],
            managers: [], open: true, permanent: false, order: 0,
          }],
        }),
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
    const response = await app.request('/nodes/node-1/activity?scope=workspace/t1/ws-elsewhere&tab=decisions');
    expect(response.status).toBe(404);
    expect(JSON.stringify(await response.json())).not.toContain('ws-elsewhere');
  });
});

describe('pane activity scope authorization and coverage', () => {
  it('queries authorized slices only and never touches unauthorized workspaces', async () => {
    const calls: string[] = [];
    const source = {
      listDecisions: async (input: { tenantId: string; workspaceId: string }) => {
        calls.push(input.workspaceId);
        return decisionSource.listDecisions(input);
      },
    };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: source, track: null, authorizedScopes: [{ tenantId: 't1', workspaceId: 'ws-home' }],
    });
    expect(calls).toEqual(['ws-home']);
    expect(result.rows.map((row) => row.ref).sort()).toEqual(['d-shared', 'd1']);
  });

  it('tenant-checks portfolio-level rows and refuses null-workspace rows without a grant', async () => {
    const source = {
      listDecisions: async () => [
        { authority: 'track', ref: 'd-foreign', title: 'Foreign', tenantId: 't-evil', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'choice' as const, dossierLink: null },
        { authority: 'track', ref: 'd-local', title: 'Local', tenantId: 't1', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'choice' as const, dossierLink: null },
      ],
      listPortfolioDecisions: async () => [
        { authority: 'track', ref: 'd-foreign', title: 'Foreign', tenantId: 't-evil', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'choice' as const, dossierLink: null },
        { authority: 'track', ref: 'd-local', title: 'Local', tenantId: 't1', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'choice' as const, dossierLink: null },
      ],
    };
    const portfolio = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(portfolio.rows.map((row) => row.ref)).toEqual(['d-local']);
    const workspace = await readActivity({
      scope: { kind: 'workspace', tenantId: 't1', workspaceId: 'ws-home' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(workspace.rows).toEqual([]);
  });

  it('marks an empty read partial when an authorized slice fails', async () => {
    const source = {
      listDecisions: async (input: { workspaceId: string }) => {
        if (input.workspaceId === 'ws-other') throw new Error('provider down');
        return [];
      },
    };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(result.coverage).toBe('partial');
    expect(result.rows).toEqual([]);
  });

  it('parses agent scopes with the assignment ref and matches exact bindings', async () => {
    const tree = await import('../../src/services/pane/tree');
    expect(tree.parseScopeParam('agent/t1/ws-home/conductor-1/a9')).toEqual({
      kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a9',
    });
    expect(tree.parseScopeParam('agent/t1/ws-home/conductor-1')).toEqual({
      kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1',
    });
    const source = {
      listDecisions: async () => [
        { authority: 'track', ref: 'd-a1', title: 'A1', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a1', revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: 'dossier:track/d-a1' },
        { authority: 'track', ref: 'd-a2', title: 'A2', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a2', revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: 'dossier:track/d-a2' },
      ],
    };
    const assigned = await readActivity({
      scope: { kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a1' } as unknown as Parameters<typeof readActivity>[0]['scope'],
      scopeWorkspaces: scopes, tab: 'decisions', decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(assigned.rows.map((row) => row.ref)).toEqual(['d-a1']);
    expect(assigned.rows[0]).toMatchObject({ answerForm: 'choice', dossierLink: 'dossier:track/d-a1' });
    const unassigned = await readActivity({
      scope: { kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1' },
      scopeWorkspaces: scopes, tab: 'decisions', decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(unassigned.rows.map((row) => row.ref).sort()).toEqual(['d-a1', 'd-a2']);
  });

  it('reads portfolio-level and workspace rows together in a portfolio scope', async () => {
    const mixed = {
      listDecisions: async () => [
        { authority: 'track', ref: 'd-ws', title: 'Workspace', tenantId: 't1', workspaceId: 'ws-home', agentRef: null, assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
      ],
      listPortfolioDecisions: async (input: { portfolioId: string }) => input.portfolioId === 'p1' ? [
        { authority: 'track', ref: 'd-pf', title: 'Portfolio', tenantId: 't1', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'awaited' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'none' as const, dossierLink: null },
      ] : [],
    };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: mixed, track: null, authorizedScopes: scopes,
    });
    expect(result.coverage).toBe('complete');
    expect(result.rows.map((row) => row.ref).sort()).toEqual(['d-pf', 'd-ws']);
  });

  it('excludes unattributed rows from assignment-qualified agent scopes', async () => {
    const source = {
      listDecisions: async () => [
        { authority: 'track', ref: 'd-a1', title: 'Assigned', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a1', revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
        { authority: 'track', ref: 'd-plain', title: 'Plain', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: null, revision: 'r1', impact: 'blocking' as const, options: ['Yes'], portfolioId: null, answerForm: 'choice' as const, dossierLink: null },
      ],
    };
    const result = await readActivity({
      scope: { kind: 'agent', tenantId: 't1', workspaceId: 'ws-home', agentRef: 'conductor-1', assignmentRef: 'a1' },
      scopeWorkspaces: scopes, tab: 'decisions', decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(result.rows.map((row) => row.ref)).toEqual(['d-a1']);
  });

  it('restarts activity paging at zero for foreign or legacy cursors', async () => {
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
    const foreign = encode({ o: 1, scope: 'portfolio/other', rev: 'rev-1', tab: 'decisions' });
    const legacy = encode({ o: 1 });
    for (const cursor of [foreign, legacy]) {
      const args = {
        scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
        decisions: decisionSource, track: null, authorizedScopes: scopes, pageSize: 10,
        cursor, scopeKey: 'portfolio/p1', revision: 'rev-1',
      } as unknown as Parameters<typeof readActivity>[0];
      const result = await readActivity(args);
      expect(result.rows.map((row) => row.ref).sort()).toEqual(['d-shared', 'd1']);
    }
  });

  it('fetches portfolio-level rows with no workspace through the portfolio query', async () => {
    const source = {
      listDecisions: async () => [],
      listPortfolioDecisions: async (input: { portfolioId: string }) => input.portfolioId === 'p1' ? [
        { authority: 'track', ref: 'd-portfolio', title: 'Portfolio', tenantId: 't1', workspaceId: null, agentRef: null, assignmentRef: null, revision: 'r1', impact: 'awaited' as const, options: ['Yes'], portfolioId: 'p1', answerForm: 'none' as const, dossierLink: 'dossier:track/d-portfolio' },
      ] : [],
    };
    const result = await readActivity({
      scope: { kind: 'portfolio', portfolioId: 'p1' }, scopeWorkspaces: scopes, tab: 'decisions',
      decisions: source, track: null, authorizedScopes: scopes,
    });
    expect(result.coverage).toBe('complete');
    expect(result.rows.map((row) => row.ref)).toEqual(['d-portfolio']);
  });
});
