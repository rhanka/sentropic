import { Hono } from 'hono';
import type { Pool } from 'pg';
import { describe, expect, it, vi } from 'vitest';

import { createClusterMeshRuntime, createSessionNamespaceModule, isExpectedBindingState } from '@sentropic/cluster-mesh';
import type { SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { logger } from '../../src/logger';
import { SessionTurnAttachError } from '../../src/routes/namespaces/session-turn-lease';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../src/logger', () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { SessionWorkspaceError } from '../../src/services/cluster-mesh/session-workspace';
import {
  attachRefusalOf, createSessionTurnAttach, createSessionTurnCapacity, listWorkspaceSessions,
  sessionTurnBudgetMicros, sessionTurnPortsFor,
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

/**
 * The listing answers from two asynchronous reads (the query, then the revalidation of what it
 * reported), so the fake database answers each one by the table it addresses.
 */
const listRow = (activeTurnId: string | null = null, sessionId = 'session-1') => ({
  active_turn_id: activeTurnId,
  last_activity_at: new Date('2026-12-12T11:00:00.000Z'),
  session_id: sessionId,
  updated_at: new Date('2026-12-12T10:00:00.000Z'),
  workspace_id: 'workspace-1',
});

const listInput = { limit: 20, principalId: 'principal-1', tenantId: 'tenant-1', workspaceId: 'workspace-1' };
const served = { generationId: 'generation-1', status: 'active' };

const listDb = (
  rows: ReturnType<typeof listRow>[],
  live: { session_id: string; turn_id: string }[] = [],
) => {
  const listing = vi.fn(async () => ({ rows }));
  const liveness = vi.fn(async (_sql: string, _params: unknown[]) => ({ rows: live }));
  const query = vi.fn(async (sql: string, params: unknown[] = []) => (sql.includes('session_workspace_bindings')
    ? listing()
    : liveness(sql, params)));
  return { db: { query } as unknown as Pick<Pool, 'query'>, liveness, listing };
};

const listed = async (
  db: Pick<Pool, 'query'>,
) => (await listWorkspaceSessions(db, listInput, () => served))[0]?.activeTurnId;

describe('session turn workspace session list active turn resolution', () => {
  it('re-reads the dispatched turn it reports on the generation it resolved', async () => {
    const { db, liveness } = listDb([listRow('turn-9')], [{ session_id: 'session-1', turn_id: 'turn-9' }]);

    expect(await listed(db)).toBe('turn-9');
    // The revalidation addresses exactly the turn and session the answer names, on the sampled generation.
    expect(liveness).toHaveBeenCalledWith(expect.any(String), ['generation-1', ['turn-9'], ['session-1']]);
  });

  it('suppresses the active turn when the generation cuts over while the query runs', async () => {
    // The listing query is asynchronous: a cutover inside it leaves the turn it resolved belonging to
    // a generation the host no longer serves, so the answer must name no active turn at all.
    let reads = 0;
    const { db, liveness } = listDb([listRow('turn-9')], [{ session_id: 'session-1', turn_id: 'turn-9' }]);
    const rows = await listWorkspaceSessions(db, listInput, () => (++reads === 1
      ? served
      : { generationId: 'generation-2', status: 'active' }));

    expect(rows[0]?.activeTurnId).toBeNull();
    expect(liveness).not.toHaveBeenCalled();
  });

  it('suppresses the active turn when the host stops serving the generation mid-query', async () => {
    let reads = 0;
    const { db } = listDb([listRow('turn-9')], [{ session_id: 'session-1', turn_id: 'turn-9' }]);
    const rows = await listWorkspaceSessions(db, listInput, () => (++reads === 1
      ? served
      : { generationId: 'generation-1', status: 'draining' }));

    expect(rows[0]?.activeTurnId).toBeNull();
  });

  it('suppresses a turn that reached its terminal state while the query ran', async () => {
    // A cancellation lands during the listing: the turn is no longer dispatched, so it is no longer
    // the session's active turn even though the listing resolved it as one.
    const { db } = listDb([listRow('turn-9')], []);

    expect(await listed(db)).toBeNull();
  });

  it('suppresses the active turn when the generation cuts over during the liveness re-read', async () => {
    // The liveness query is asynchronous too: a cutover inside it leaves the turn it confirmed
    // belonging to a generation the host no longer serves, so the generation is read once more
    // after that query settles and the reference is suppressed.
    let reads = 0;
    const { db, liveness } = listDb([listRow('turn-9')], [{ session_id: 'session-1', turn_id: 'turn-9' }]);
    const rows = await listWorkspaceSessions(db, listInput, () => (++reads <= 2
      ? served
      : { generationId: 'generation-2', status: 'active' }));

    expect(liveness).toHaveBeenCalledTimes(1);
    expect(rows[0]?.activeTurnId).toBeNull();
  });

  it('suppresses the active turn when the host stops serving during the liveness re-read', async () => {
    let reads = 0;
    const { db } = listDb([listRow('turn-9')], [{ session_id: 'session-1', turn_id: 'turn-9' }]);
    const rows = await listWorkspaceSessions(db, listInput, () => (++reads <= 2
      ? served
      : { generationId: 'generation-1', status: 'draining' }));

    expect(rows[0]?.activeTurnId).toBeNull();
  });

  it('never carries a live turn across sessions that share a turn id', async () => {
    // Turn ids are only unique inside a session: the liveness answer names the session it proved,
    // so a collision cannot make another session's live turn active here.
    const { db, liveness } = listDb(
      [listRow('turn-9', 'session-1'), listRow('turn-9', 'session-2')],
      [{ session_id: 'session-2', turn_id: 'turn-9' }],
    );
    const rows = await listWorkspaceSessions(db, listInput, () => served);

    expect(rows.map(row => row.activeTurnId)).toEqual([null, 'turn-9']);
    expect(liveness).toHaveBeenCalledWith(expect.any(String),
      ['generation-1', ['turn-9', 'turn-9'], ['session-1', 'session-2']]);
  });

  it('re-reads no turn while the host serves no active generation', async () => {
    const { db, liveness } = listDb([listRow()], [{ session_id: 'session-1', turn_id: 'turn-9' }]);
    const rows = await listWorkspaceSessions(db, listInput, () => ({ generationId: 'generation-1',
      status: 'draining' }));

    expect(rows[0]?.activeTurnId).toBeNull();
    expect(liveness).not.toHaveBeenCalled();
  });
});

const attachInput = {
  principalId: 'principal-1', sessionId: 'session-1', tenantId: 'tenant-1', workspaceId: 'workspace-1',
};

const attachedBinding = (overrides: Partial<SessionWorkspaceBinding> = {}): SessionWorkspaceBinding => ({
  bindingId: 'binding-1',
  createdAt: '2026-12-12T10:00:00.000Z',
  principalId: 'principal-1',
  sessionId: 'session-1',
  status: 'attached',
  tenantId: 'tenant-1',
  updatedAt: '2026-12-12T10:00:00.000Z',
  version: 1,
  workspaceId: 'workspace-1',
  ...overrides,
});

const attachFailure = async (attach: (input: typeof attachInput) => Promise<unknown>) => {
  try {
    await attach(attachInput);
    return null;
  } catch (error) {
    return error as SessionTurnAttachError;
  }
};

const adoptionResult = (binding = attachedBinding(), transitioned = true) => ({ binding, transitioned });

const compensation = (stored: SessionWorkspaceBinding) => ({
  release: vi.fn(async (expected: SessionWorkspaceBinding, detached: SessionWorkspaceBinding) => {
    if (!isExpectedBindingState(stored, expected) || stored.bindingId !== expected.bindingId
      || stored.tenantId !== expected.tenantId) return false;
    stored = detached;
    return true;
  }),
  current: () => stored,
});

describe('session turn lease attach port', () => {
  it('answers the binding the adoption durably landed', async () => {
    const written = attachedBinding();
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(written);
    const release = vi.fn(async () => true);
    const adoption = adoptionResult(written);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoption), find, release });

    await expect(attach(attachInput)).resolves.toBe(adoption);
    expect(release).not.toHaveBeenCalled();
  });

  it.each([{ bindingId: undefined }, { version: undefined }])('fails closed without committed metadata %j', async missing => {
    const written = attachedBinding();
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValueOnce(written);
    const release = vi.fn(async () => true);
    const committed = { ...written, ...missing };
    const attach = createSessionTurnAttach({
      adopt: vi.fn(async () => adoptionResult(committed as SessionWorkspaceBinding)), find, release,
    });

    expect((await attachFailure(attach))?.refusal).toBe('session_turn_unavailable');
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses a same-owner replacement with a different committed binding id', async () => {
    const written = attachedBinding();
    const replacement = attachedBinding({ bindingId: 'binding-replacement' });
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValue(replacement);
    const { release, current } = compensation(replacement);
    const attach = createSessionTurnAttach({
      adopt: vi.fn(async () => adoptionResult(written)), find, release,
    });

    expect((await attachFailure(attach))?.refusal).toBe('session_turn_conflict');
    expect(release).toHaveBeenCalledExactlyOnceWith(written, expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(replacement);
  });

  it('answers a classified workspace refusal without confirming a binding', async () => {
    const find = vi.fn(async () => null);
    const release = vi.fn(async () => true);
    const attach = createSessionTurnAttach({
      adopt: vi.fn(async () => { throw new SessionWorkspaceError('workspace_rights_refused', 'no role'); }),
      find,
      release,
    });

    const failure = await attachFailure(attach);

    expect(failure).toBeInstanceOf(SessionTurnAttachError);
    expect(failure?.refusal).toBe('session_turn_authority_refused');
    // Only the pre-adoption read ran: no confirmation and no release after a classified refusal.
    expect(find).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('releases the binding it adopted when the confirmation read faults', async () => {
    // The adoption committed and the read that confirms it faults. Answering the raw fault would leave
    // the session bound with no lease: a half-bound attach the caller can neither see nor undo.
    const written = attachedBinding();
    const find = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('connection terminated'));
    const { release, current } = compensation(written);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult(written)), find, release });

    const failure = await attachFailure(attach);

    expect(failure).toBeInstanceOf(SessionTurnAttachError);
    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(release).toHaveBeenCalledWith(written, expect.objectContaining({ status: 'detached', version: 2 }));
    expect(current()).toMatchObject({ status: 'detached', version: 2 });
  });

  it('releases the binding it adopted when the confirmation reads no binding', async () => {
    const written = attachedBinding();
    const find = vi.fn().mockResolvedValue(null);
    const { release, current } = compensation(written);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult(written)), find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(release).toHaveBeenCalledWith(written, expect.objectContaining({ status: 'detached' }));
    expect(current()).toMatchObject({ status: 'detached' });
  });

  it('answers the classified refusal even when the release itself faults, and logs the stranded binding', async () => {
    // A failed confirmation reaches the release with the committed row even when the read faults.
    warn.mockClear();
    const written = attachedBinding();
    const find = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('connection terminated'));
    const release = vi.fn(async () => { throw new Error('connection terminated'); });
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult(written)), find, release });

    const failure = await attachFailure(attach);

    expect(failure).toBeInstanceOf(SessionTurnAttachError);
    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(release).toHaveBeenCalledWith(written, expect.objectContaining({ status: 'detached' }));
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'Error', event: 'session_turn_attach_compensation_failed',
      sessionId: 'session-1', workspaceId: 'workspace-1',
    }), 'session_turn_attach_compensation_failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('connection terminated');
  });

  it('never releases a binding another writer rebound while it confirmed', async () => {
    const foreign = attachedBinding({ principalId: 'principal-2' });
    const find = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('connection terminated'));
    const { release, current } = compensation(foreign);
    const written = attachedBinding();
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult(written)), find, release });

    await attachFailure(attach);

    expect(release).toHaveBeenCalledExactlyOnceWith(written, expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(foreign);
  });

  it('never releases a pre-existing own binding its adoption merely retained', async () => {
    // The binding was already attached to this caller before the request (another tab holds its
    // lease): the adoption retained it unchanged, so a faulting confirmation must not detach it.
    const preExisting = attachedBinding({ version: 3 });
    const find = vi.fn()
      .mockResolvedValueOnce(preExisting)
      .mockRejectedValueOnce(new Error('connection terminated'));
    const release = vi.fn(async () => true);
    const adopt = vi.fn(async () => adoptionResult(preExisting, false));
    const attach = createSessionTurnAttach({ adopt, find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
  });

  it('adopts nothing when the pre-adoption read faults', async () => {
    const find = vi.fn(async () => { throw new Error('connection terminated'); });
    const release = vi.fn(async () => true);
    const adopt = vi.fn(async () => adoptionResult());
    const attach = createSessionTurnAttach({ adopt, find, release });

    const failure = await attachFailure(attach);

    expect(failure).toBeInstanceOf(SessionTurnAttachError);
    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(adopt).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses a confirmation landed on another principal without releasing it', async () => {
    const foreign = attachedBinding({ principalId: 'principal-2' });
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(foreign);
    const { release, current } = compensation(foreign);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult()), find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_authority_refused');
    expect(release).toHaveBeenCalledExactlyOnceWith(attachedBinding(), expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(foreign);
  });

  it('conflicts on a confirmation that landed ended, without releasing it', async () => {
    const ended = attachedBinding({ status: 'ended' });
    const find = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(ended);
    const { release, current } = compensation(ended);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult()), find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_conflict');
    expect(release).toHaveBeenCalledExactlyOnceWith(attachedBinding(), expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(ended);
  });

  it('refuses unavailable on a confirmation that landed detached, without releasing it', async () => {
    const detached = attachedBinding({ detachedAt: '2026-12-12T10:05:00.000Z', status: 'detached' });
    const find = vi.fn().mockResolvedValue(detached);
    find.mockResolvedValueOnce(null);
    const { release, current } = compensation(detached);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult()), find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(release).toHaveBeenCalledExactlyOnceWith(attachedBinding(), expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(detached);
  });

  it('never releases the row a concurrent renewal already moved past the adoption', async () => {
    // This call adopted version 1; another tab renewed the same caller's binding to version 2
    // before the confirmation faulted. Only the exact adopted row is this call's to undo.
    const renewed = attachedBinding({ updatedAt: '2026-12-12T10:01:00.000Z', version: 2 });
    const find = vi.fn()
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error('connection terminated'));
    const { release, current } = compensation(renewed);
    const attach = createSessionTurnAttach({ adopt: vi.fn(async () => adoptionResult()), find, release });

    const failure = await attachFailure(attach);

    expect(failure?.refusal).toBe('session_turn_unavailable');
    expect(release).toHaveBeenCalledExactlyOnceWith(attachedBinding(), expect.objectContaining({ status: 'detached' }));
    expect(current()).toBe(renewed);
  });
});
