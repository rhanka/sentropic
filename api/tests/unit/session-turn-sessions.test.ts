import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createSessionTurnPilotRoutes, SESSION_TURN_PILOT_PATHS } from '../../src/routes/namespaces/session-turn-lease';

const summary = (sessionId: string, updatedAt: string, activeTurnId: string | null = null) => ({
  activeTurnId, leaseExpiresAt: new Date(Date.parse(updatedAt) + 1800_000).toISOString(), sessionId,
  updatedAt, workspaceId: 'workspace-1',
});

const harness = (options: {
  scopes?: string[]; rows?: ReturnType<typeof summary>[]; workspaceAccess?: boolean;
} = {}) => {
  const list = vi.fn(async () => options.rows ?? []);
  const records: Record<string, unknown>[] = [];
  const routes = createSessionTurnPilotRoutes({
    attach: vi.fn(),
    audit: record => records.push(record as Record<string, unknown>),
    binding: vi.fn(async () => null),
    adoptionState: vi.fn(),
    settle: vi.fn(),
    generation: () => ({ createdAt: new Date(0).toISOString(), generationId: 'gen-active', status: 'active' }),
    list,
    membership: vi.fn(async () => ({ tenantId: 'tenant-1' })),
    now: () => Date.parse('2026-12-12T12:00:00.000Z'),
    release: vi.fn(),
    renew: vi.fn(async () => true),
    verify: vi.fn(async () => (
      options.scopes === undefined ? null : { principalId: 'principal-1', scopes: options.scopes }
    )),
    workspaceAccess: vi.fn(async () => options.workspaceAccess ?? true),
  });
  const app = new Hono();
  app.get(SESSION_TURN_PILOT_PATHS.sessions, routes.sessions);
  return { app, list, records };
};

const get = (app: Hono, query = '?workspaceId=workspace-1') =>
  app.request(`${SESSION_TURN_PILOT_PATHS.sessions}${query}`);

describe('session turn workspace session list', () => {
  it('lists the caller sessions on the workspace for a read token', async () => {
    const { app, list } = harness({
      rows: [summary('session-b', '2026-12-12T11:00:00.000Z', 'turn-9'), summary('session-a', '2026-12-12T09:00:00.000Z')],
      scopes: ['session:turn:read'],
    });
    const response = await get(app);

    expect(response.status).toBe(200);
    expect(list).toHaveBeenCalledWith({
      limit: 20, principalId: 'principal-1', tenantId: 'tenant-1', workspaceId: 'workspace-1',
    });
    await expect(response.json()).resolves.toEqual({
      sessions: [
        summary('session-b', '2026-12-12T11:00:00.000Z', 'turn-9'),
        summary('session-a', '2026-12-12T09:00:00.000Z'),
      ],
      workspaceId: 'workspace-1',
    });
  });

  it('refuses an absent token and a submit-only token', async () => {
    expect((await get(harness().app)).status).toBe(403);
    const submitOnly = harness({ scopes: ['session:turn:submit'] });
    expect((await get(submitOnly.app)).status).toBe(403);
    expect(submitOnly.list).not.toHaveBeenCalled();
  });

  it('refuses a workspace the caller does not belong to', async () => {
    const { app } = harness({ scopes: ['session:turn:read'] });
    const { createSessionTurnPilotRoutes: create } = await import('../../src/routes/namespaces/session-turn-lease');
    const routes = create({
      attach: vi.fn(), audit: vi.fn(), binding: vi.fn(async () => null),
      adoptionState: vi.fn(), settle: vi.fn(), list: vi.fn(),
      generation: () => ({ createdAt: new Date(0).toISOString(), generationId: 'gen-active', status: 'active' }),
      membership: vi.fn(async () => null), release: vi.fn(), renew: vi.fn(), verify: vi.fn(async () => (
        { principalId: 'principal-1', scopes: ['session:turn:read'] }
      )),
      workspaceAccess: vi.fn(async () => true),
    });
    const isolated = new Hono();
    isolated.get(SESSION_TURN_PILOT_PATHS.sessions, routes.sessions);

    expect((await get(isolated)).status).toBe(403);
    expect((await get(app)).status).toBe(200);
  });

  it('refuses to list a workspace the caller holds no role on', async () => {
    const { app, list } = harness({ scopes: ['session:turn:read'], workspaceAccess: false });

    expect((await get(app)).status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });

  it('audits the list decision, accepted and refused, without a credential', async () => {
    const granted = harness({ scopes: ['session:turn:read'] });
    await get(granted.app);
    expect(granted.records).toEqual([{
      event: 'session.turn.authorize', outcome: 'accepted', operation: 'sessions', principalId: 'principal-1',
      tenantId: 'tenant-1', workspaceId: 'workspace-1', latencyMs: 0,
    }]);

    const anonymous = harness();
    await get(anonymous.app);
    expect(anonymous.records).toEqual([expect.objectContaining({
      event: 'session.turn.authorize', outcome: 'refused', reasonCode: 'token_refused', operation: 'sessions',
    })]);
    expect(JSON.stringify([...granted.records, ...anonymous.records])).not.toContain('Bearer');
  });

  it('validates the workspace and clamps the limit', async () => {
    const { app, list } = harness({ scopes: ['session:turn:read'] });

    expect((await get(app, '')).status).toBe(400);
    expect((await get(app, '?workspaceId=workspace-1&limit=0')).status).toBe(400);
    expect((await get(app, '?workspaceId=workspace-1&limit=999')).status).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 50 }));
    expect((await get(app, '?workspaceId=workspace-1&limit=5')).status).toBe(200);
    expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 5 }));
  });
});
