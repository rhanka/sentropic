import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { createClusterMeshRuntime, createSessionNamespaceModule } from '@sentropic/cluster-mesh';

import {
  attachRefusalOf, createSessionTurnCapacity, sessionTurnBudgetMicros, sessionTurnPortsFor,
} from '../../src/services/chat/session-turn-wiring';

const generationId = 'generation-1';

const mount = (turns: object | null | undefined) => {
  const unused = vi.fn();
  const runtime = createClusterMeshRuntime({
    generationId, config: { capacity: { poolSize: 1 } }, context: { verify: unused },
    registration: { authorize: unused }, receipts: { append: unused },
  });
  const module = createSessionNamespaceModule({
    handlers: { current: unused, refresh: unused, extensionToken: unused, logout: unused, logoutAll: unused, list: unused },
    devices: { issue: unused, poll: unused, approve: unused },
    projection: { session: '/session', device: '/device', control: '/session/control' },
    control: { runtime, store: { enqueueCommand: unused, updateCommand: unused, markRegistrationLost: unused },
      targets: { inspect: unused }, instructions: { resolve: unused }, author: { ensureAuthor: async () => ({ ok: true }) } },
    turns: turns as never,
  });
  return new Hono().route('/api/v1/auth', module.createRouter({ context: runtime.context, receipts: runtime.receiptPort }));
};

describe('product session-turn wiring', () => {
  it('serves the pilot endpoints on product and keeps them absent on auth-idp', () => {
    expect(sessionTurnPortsFor('product')).toMatchObject({
      authorize: expect.any(Function), lease: expect.any(Function), sessions: expect.any(Function),
    });
    // `auth-idp` never mounts the turn routes at all: the path stays a plain 404.
    expect(sessionTurnPortsFor('auth-idp')).toBeUndefined();
  });

  it('mounts the complete execution host, including submit, stream and cancel', () => {
    expect(sessionTurnPortsFor('product')).toMatchObject({
      authorize: expect.any(Function), preflight: expect.any(Function),
      submit: expect.any(Function), stream: expect.any(Function), cancel: expect.any(Function),
    });
  });

  it('refuses an unauthenticated turn on the real authorizer instead of the unwired 503', async () => {
    const app = mount(sessionTurnPortsFor('product'));
    for (const operation of ['submit', 'stream', 'cancel'] as const) {
      const response = await app.request(`/api/v1/auth/session/turn/v1/${operation}`, {
        body: JSON.stringify({ sessionId: 'session-1', workspaceId: 'workspace-1', generationId, turnId: 'turn-1',
          ...(operation === 'submit' && { task: 'report', payloadDigest: 'a'.repeat(64) }),
          ...(operation === 'stream' && { afterSequence: 0 }) }),
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      });

      // A composed host authenticates every operation; only an unwired one answered `503`.
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    }
  });

  it('keeps the frozen refusal on a namespace that is served but unconfigured', async () => {
    const app = mount(null);
    const response = await app.request('/api/v1/auth/session/turn/v1/submit', {
      body: JSON.stringify({ sessionId: 'session-1', workspaceId: 'workspace-1', generationId, turnId: 'turn-1',
        task: 'report', payloadDigest: 'a'.repeat(64) }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

    // `null` means the root serves the namespace without a control runtime: v1.1 refuses as before.
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
  });

  it('verifies the Bearer token before it serves a lease', async () => {
    const app = mount(sessionTurnPortsFor('product'));
    const response = await app.request('/api/v1/auth/session/turn/v1/lease', {
      body: JSON.stringify({ sessionId: 'session-1', workspaceId: 'workspace-1' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

    // The real authorizer runs (no key IO without a token) instead of the unwired `503`.
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
  });

  it('maps the cluster-mesh capacity reservation to the turn quota port', () => {
    const admission = {
      maxConcurrent: 1, poolSize: 1, reserved: 0,
      reserveBeforeSpawn: vi.fn(() => ({ ok: false, reason: 'capacity_exhausted' as const })),
      release: vi.fn(() => true),
    };
    const capacity = createSessionTurnCapacity(admission);

    expect(capacity.reserveBeforeSpawn({ reservationId: 'turn-1', subjectRef: 'session-1' })).toEqual({ ok: false });
    expect(admission.reserveBeforeSpawn).toHaveBeenCalledWith({ reservationId: 'turn-1', subjectRef: 'session-1' });
    expect(capacity.release('turn-1')).toBe(true);
    expect(admission.release).toHaveBeenCalledWith('turn-1');
  });

  it('maps a workspace-service attachment failure onto the lease refusal taxonomy', () => {
    for (const code of ['workspace_rights_refused', 'workspace_not_found', 'cross_tenant_refused'] as const) {
      expect(attachRefusalOf(code)).toBe('session_turn_authority_refused');
    }
    for (const code of [
      'session_already_attached', 'session_ended', 'session_not_attached', 'binding_not_found',
    ] as const) {
      expect(attachRefusalOf(code)).toBe('session_turn_conflict');
    }
    // A failure the workspace service did not classify is not a decision the caller can act on.
    expect(attachRefusalOf('invalid_request')).toBe('session_turn_unavailable');
  });

  it('reads the turn budget allowance from the deployment, never from a request', () => {
    expect(sessionTurnBudgetMicros()).toBe(2_000_000);
    vi.stubEnv('SESSION_TURN_BUDGET_MICROS', '250000');
    try {
      expect(sessionTurnBudgetMicros()).toBe(250_000);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
