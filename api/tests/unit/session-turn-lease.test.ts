import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { createSessionTurnPilotRoutes, SESSION_TURN_PILOT_PATHS } from '../../src/routes/namespaces/session-turn-lease';

const NOW = Date.parse('2026-12-12T12:00:00.000Z');
const GENERATION_ID = 'gen-active';

const binding = (overrides: Partial<SessionWorkspaceBinding> = {}): SessionWorkspaceBinding => ({
  bindingId: 'binding-1',
  sessionId: 'session-1',
  workspaceId: 'workspace-1',
  tenantId: 'tenant-1',
  principalId: 'principal-1',
  status: 'attached',
  version: 4,
  createdAt: '2026-12-12T10:00:00.000Z',
  updatedAt: '2026-12-12T10:30:00.000Z',
  ...overrides,
});

interface AuditRecord {
  event: string; outcome: 'accepted' | 'refused'; reasonCode?: string; requestId?: string;
  operation: string; principalId?: string; tenantId?: string; workspaceId?: string; sessionId?: string;
  generationId?: string; latencyMs: number;
}

const harness = (options: {
  scopes?: string[];
  existing?: SessionWorkspaceBinding | null;
  generationStatus?: string;
  casWins?: boolean;
  attaches?: boolean;
  /** `false` models an approved tenant member with no role on this workspace. */
  workspaceAccess?: boolean;
} = {}) => {
  const attach = vi.fn(async () => binding({ version: 1, updatedAt: new Date(NOW).toISOString() }));
  const renew = vi.fn(async () => options.casWins ?? true);
  const records: AuditRecord[] = [];
  const routes = createSessionTurnPilotRoutes({
    attach,
    audit: record => records.push(record as AuditRecord),
    binding: vi.fn(async () => (options.existing === undefined ? null : options.existing)),
    generation: () => ({ generationId: GENERATION_ID, status: options.generationStatus ?? 'active' }),
    leaseSeconds: 1800,
    membership: vi.fn(async () => ({ tenantId: 'tenant-1' })),
    now: () => NOW,
    renew,
    verify: vi.fn(async () => (
      options.scopes === undefined ? null : { principalId: 'principal-1', scopes: options.scopes }
    )),
    workspaceAccess: vi.fn(async () => options.workspaceAccess ?? true),
  });
  const app = new Hono();
  app.post(SESSION_TURN_PILOT_PATHS.lease, routes.lease);
  const lease = (body: unknown = { sessionId: 'session-1', workspaceId: 'workspace-1' }) => app.request(
    SESSION_TURN_PILOT_PATHS.lease,
    { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, method: 'POST' },
  );
  return { app, attach, lease, records, renew };
};

describe('session turn lease endpoint', () => {
  it('refuses an absent or unverifiable token without touching the binding', async () => {
    const { attach, lease, renew } = harness();
    const response = await lease();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    expect(attach).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses a read-scoped token: lease provisioning needs submit', async () => {
    const { attach, lease, renew } = harness({ scopes: ['session:turn:read'] });
    const response = await lease();

    expect(response.status).toBe(403);
    expect(attach).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses a lease for a workspace the caller holds no role on', async () => {
    const { attach, lease, renew } = harness({
      existing: null, scopes: ['session:turn:submit'], workspaceAccess: false,
    });
    const response = await lease();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    expect(attach).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });

  it('audits every lease decision without recording a credential', async () => {
    const granted = harness({ existing: null, scopes: ['session:turn:submit'] });
    await granted.lease();
    expect(granted.records).toEqual([{
      event: 'session.turn.authorize', outcome: 'accepted', operation: 'lease', principalId: 'principal-1',
      tenantId: 'tenant-1', workspaceId: 'workspace-1', sessionId: 'session-1', generationId: GENERATION_ID,
      latencyMs: 0,
    }]);

    const refused = harness({ scopes: ['session:turn:read'] });
    await refused.lease();
    expect(refused.records).toEqual([expect.objectContaining({
      event: 'session.turn.authorize', outcome: 'refused', reasonCode: 'scope_refused', operation: 'lease',
      sessionId: 'session-1', latencyMs: 0,
    })]);

    const anonymous = harness();
    await anonymous.lease();
    expect(anonymous.records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'token_refused', operation: 'lease',
    })]);

    // The record set is the whole audit trail: no bearer value, no header, no payload.
    const serialized = JSON.stringify([...granted.records, ...refused.records, ...anonymous.records]);
    expect(serialized).not.toContain('Bearer');
    expect(serialized).not.toContain('authorization');
  });

  it('creates the lease on a session with no binding', async () => {
    const { attach, lease, renew } = harness({ scopes: ['session:turn:submit'], existing: null });
    const response = await lease();

    expect(response.status).toBe(200);
    expect(attach).toHaveBeenCalledWith({
      principalId: 'principal-1', sessionId: 'session-1', tenantId: 'tenant-1', workspaceId: 'workspace-1',
    });
    expect(renew).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toEqual({
      bindingVersion: 1,
      generationId: GENERATION_ID,
      lease: { expiresAt: '2026-12-12T12:30:00.000Z', ttlSeconds: 1800 },
      sessionId: 'session-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
    });
  });

  it('renews an attached lease on the active generation by a version bump', async () => {
    const { lease, renew } = harness({ existing: binding(), scopes: ['session:turn:submit'] });
    const response = await lease();

    expect(response.status).toBe(200);
    expect(renew).toHaveBeenCalledWith(binding(), binding({
      updatedAt: new Date(NOW).toISOString(), version: 5,
    }));
    await expect(response.json()).resolves.toMatchObject({
      bindingVersion: 5,
      lease: { expiresAt: '2026-12-12T12:30:00.000Z', ttlSeconds: 1800 },
    });
  });

  it('refuses a lease held by another principal without writing', async () => {
    const { lease, renew } = harness({
      existing: binding({ principalId: 'principal-2' }),
      scopes: ['session:turn:submit'],
    });
    const response = await lease();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    expect(renew).not.toHaveBeenCalled();
  });

  it('refuses a lease held in another tenant as the same uniform refusal', async () => {
    const { lease, renew } = harness({
      existing: binding({ tenantId: 'tenant-2' }),
      scopes: ['session:turn:submit'],
    });

    expect((await lease()).status).toBe(403);
    expect(renew).not.toHaveBeenCalled();
  });

  it('conflicts on an ended binding or a concurrent renewal instead of overwriting', async () => {
    const ended = harness({ existing: binding({ status: 'ended' }), scopes: ['session:turn:submit'] });
    expect((await ended.lease()).status).toBe(409);
    expect(ended.renew).not.toHaveBeenCalled();

    const lost = harness({ casWins: false, existing: binding(), scopes: ['session:turn:submit'] });
    const response = await lost.lease();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
  });

  it('refuses to lease while the generation is not active', async () => {
    const { attach, lease } = harness({ existing: null, generationStatus: 'draining', scopes: ['session:turn:submit'] });
    const response = await lease();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(attach).not.toHaveBeenCalled();
  });

  it('rejects a malformed body before any lookup', async () => {
    const { attach, lease, renew } = harness({ scopes: ['session:turn:submit'] });
    const response = await lease({ sessionId: '' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid_session_turn' });
    expect(attach).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();
  });
});
