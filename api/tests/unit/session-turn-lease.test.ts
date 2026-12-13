import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import { isExpectedBindingState, type SessionWorkspaceBinding } from '@sentropic/cluster-mesh';

import { createSessionTurnPilotRoutes, SESSION_TURN_PILOT_PATHS, SessionTurnAttachError }
  from '../../src/routes/namespaces/session-turn-lease';
import { hasSameBindingIdentity } from '../../src/services/chat/session-turn-adoption';
import type { SessionTurnAdoptionState, SessionTurnSettleInput, SessionTurnSettleOutcome }
  from '../../src/services/chat/session-turn-adoption-store';
import { logger } from '../../src/logger';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../src/logger', () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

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
  /** The generation the host serves; a sequence lets a cutover land between two reads. */
  generation?: () => { generationId: string; status: string; createdAt: string };
  casWins?: boolean;
  attaches?: boolean;
  /** An attachment the host classified, answered as a refusal instead of a host fault. */
  attachRefusal?: 'session_turn_authority_refused' | 'session_turn_conflict' | 'session_turn_unavailable';
  /** A concurrent writer rebinding the session to another principal while the attach runs. */
  reboundPrincipalId?: string;
  /** `false` models an approved tenant member with no role on this workspace. */
  workspaceAccess?: boolean;
  /** Runs on every binding read with its 1-based index: a cutover can land inside the confirmation. */
  onBindingRead?: (read: number) => void;
  /** The confirmation read (the second one) faults: a store error, or a timeout surfacing as one. */
  confirmFault?: 'error' | 'timeout';
  /** The confirmation answers no binding while storage still holds the adopted row. */
  vanishOnConfirm?: boolean;
  /** The CAS detach compensation itself faults. */
  releaseFails?: boolean;
  interleave?: (at: 'adopt' | 'confirm', current: SessionWorkspaceBinding | null) => SessionWorkspaceBinding | null;
  releaseError?: Error;
  deleteOnConfirm?: boolean;
  /** The settlement answer of the store, or an ambiguous one that committed before it faulted. */
  settleOutcome?: 'stale_generation' | 'superseded' | 'ambiguous_committed' | 'ambiguous_lost';
  /** Runs inside the fake settlement, before the answer: models a cutover around the fence. */
  duringSettle?: (fence: () => boolean) => void;
  /** The fence sample (1-based) at which a cutover retires the generation the request entered on. */
  cutoverAtFence?: number;
  /** A cutover that lands in the commit round-trip: the store answers settled, then the host retires. */
  cutoverAfterSettle?: boolean;
} = {}) => {
  let current = options.existing === undefined ? null : options.existing;
  let bindingReads = 0;
  const attach = vi.fn(async (input: { sessionId: string; workspaceId: string; tenantId: string; principalId: string }) => {
    if (options.attachRefusal) throw new SessionTurnAttachError(options.attachRefusal);
    if (options.interleave) current = options.interleave('adopt', current);
    if (current?.status === 'attached') return { binding: current, transitioned: false };
    current = binding({ ...input, ...(options.reboundPrincipalId && { principalId: options.reboundPrincipalId }),
      updatedAt: new Date(NOW).toISOString(), version: 1 });
    pending = true;
    return { binding: current, transitioned: true };
  });
  const renew = vi.fn(async (_from: SessionWorkspaceBinding, next: SessionWorkspaceBinding) => {
    if (!(options.casWins ?? true)) return false;
    current = next;
    return true;
  });
  // The marker this request wrote: only the settlement clears it, and only the state read proves
  // that it is gone. Every consumer here goes through the persisted state, never through a flag.
  let pending = false;
  // A retired generation is the one a cutover left behind: the lease must name the served one.
  let retired: string | null = null;
  const servedGeneration = () => {
    const current = options.generation?.() ?? { createdAt: new Date(NOW - 120_000).toISOString(),
      generationId: GENERATION_ID, status: options.generationStatus ?? 'active' };
    return retired ? { ...current, generationId: retired } : current;
  };
  const adoptionStateOf = (expected: SessionWorkspaceBinding): SessionTurnAdoptionState => (
    current?.status === 'attached' && hasSameBindingIdentity(current, expected)
      ? (pending ? 'pending' : 'settled') : 'superseded');
  const adoptionState = vi.fn(async (expected: SessionWorkspaceBinding) => adoptionStateOf(expected));
  const settle = vi.fn(async (input: SessionTurnSettleInput): Promise<SessionTurnSettleOutcome> => {
    options.duringSettle?.(input.fence);
    // The store samples the fence at entry, after the marker lock, after the state read and again
    // after the marker delete, and rolls its transaction back on every failed sample: the marker it
    // would have deleted survives a cutover that lands inside settlement. The double keeps that
    // order, so a cutover is never modelled as a settlement whose marker is already gone.
    let samples = 0;
    const fenced = (): boolean => {
      samples += 1;
      if (options.cutoverAtFence === samples) retired = 'gen-next';
      return input.fence();
    };
    if (!fenced()) return 'stale_generation';
    if (options.settleOutcome === 'stale_generation') return 'stale_generation';
    if (input.transitioned && !fenced()) return 'stale_generation';
    const state = adoptionStateOf(input.binding);
    if (state === 'superseded') return 'superseded';
    if (options.settleOutcome === 'superseded') return 'superseded';
    if (input.transitioned) {
      if (!fenced()) return 'stale_generation';
      // A settlement that lost its acknowledgement commits first: only `ambiguous_lost` keeps the
      // marker, which is the state the route must read back before it compensates anything.
      if (options.settleOutcome === 'ambiguous_lost') throw new Error('connection terminated');
      if (!fenced()) return 'stale_generation';
      pending = false;
    }
    if (options.settleOutcome === 'ambiguous_committed') throw new Error('connection terminated');
    // No fence sample is left to refuse this cutover: it lands while the COMMIT is acknowledged, so
    // it is the route's own post-commit read, not the store, that must still refuse the lease.
    if (options.cutoverAfterSettle) retired = 'gen-next';
    return input.transitioned ? 'settled' : (state === 'settled' ? 'settled' : 'superseded');
  });
  const release = vi.fn(async (expected: SessionWorkspaceBinding, next: SessionWorkspaceBinding) => {
    if (options.releaseError) throw options.releaseError;
    if (options.releaseFails) throw new Error('store unavailable');
    if (!isExpectedBindingState(current, expected) || current?.bindingId !== expected.bindingId
      || current.tenantId !== expected.tenantId) return false;
    current = next;
    return true;
  });
  const records: AuditRecord[] = [];
  const routes = createSessionTurnPilotRoutes({
    attach,
    audit: record => records.push(record as AuditRecord),
    adoptionState,
    settle,
    binding: vi.fn(async () => {
      bindingReads += 1;
      options.onBindingRead?.(bindingReads);
      if (bindingReads === 2 && options.interleave) current = options.interleave('confirm', current);
      if (bindingReads === 2 && options.deleteOnConfirm) current = null;
      if (bindingReads === 2 && options.confirmFault) {
        const fault = new Error(options.confirmFault === 'timeout' ? 'query timed out' : 'connection terminated');
        if (options.confirmFault === 'timeout') fault.name = 'TimeoutError';
        throw fault;
      }
      if (bindingReads === 2 && options.vanishOnConfirm) return null;
      return current;
    }),
    generation: servedGeneration,
    leaseSeconds: 1800,
    list: vi.fn(async () => []),
    membership: vi.fn(async () => ({ tenantId: 'tenant-1' })),
    now: () => NOW,
    release,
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
  return { adoptionState, app, attach, lease, records, release, renew, settle, stored: () => current };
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
    const { attach, lease, release, renew } = harness({ scopes: ['session:turn:submit'], existing: null });
    const response = await lease();

    expect(response.status).toBe(200);
    expect(attach).toHaveBeenCalledWith({
      principalId: 'principal-1', sessionId: 'session-1', tenantId: 'tenant-1', workspaceId: 'workspace-1',
    });
    expect(renew).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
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

  it('fences the lease on the generation sampled at the gate, read again after the writes', async () => {
    // The host cuts over between the gate read and the renewal: even though the renewal was written
    // after the new generation started, this request entered on the old one, so it is refused rather
    // than handed authority on a generation it never asked for. The client re-leases after a cutover.
    let reads = 0;
    const { lease, release } = harness({
      existing: binding(), scopes: ['session:turn:submit'],
      generation: () => {
        reads += 1;
        return reads === 1
          ? { createdAt: new Date(NOW - 120_000).toISOString(), generationId: 'gen-before', status: 'active' }
          : { createdAt: new Date(NOW - 1_000).toISOString(), generationId: GENERATION_ID, status: 'active' };
      },
    });
    const response = await lease();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    // A renewal of a pre-existing binding is never detached: this request established nothing.
    expect(release).not.toHaveBeenCalled();
  });

  it('refuses a renewal that raced a generation cutover instead of returning stale authority', async () => {
    // The serving generation started after the renewal was written: that renewal is already stale.
    const { lease } = harness({
      existing: binding(), scopes: ['session:turn:submit'],
      generation: () => ({ createdAt: new Date(NOW + 1_000).toISOString(),
        generationId: GENERATION_ID, status: 'active' }),
    });
    const response = await lease();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
  });

  it('refuses a lease when the generation cuts over while the binding confirmation is in flight', async () => {
    // The confirmation read is asynchronous and it is the last thing the answer depends on: a cutover
    // that lands inside it leaves the write older than the generation that now serves it. Reading the
    // generation before that read would answer a lease stamped with the generation the host no longer
    // serves — stale authority, which the client would resume a turn on.
    let cutover = false;
    const { lease, records } = harness({
      existing: binding(), scopes: ['session:turn:submit'],
      // The first read resolves the current binding; the second confirms the renewal it wrote.
      onBindingRead: read => { if (read === 2) cutover = true; },
      generation: () => cutover
        ? { createdAt: new Date(NOW + 1_000).toISOString(), generationId: 'gen-next', status: 'active' }
        : { createdAt: new Date(NOW - 120_000).toISOString(), generationId: GENERATION_ID, status: 'active' },
    });
    const response = await lease();

    // Refused, not stale: no lease body names a generation the host has stopped serving.
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'binding_refused', operation: 'lease', sessionId: 'session-1',
    })]);
  });

  it('answers 503, audits and detaches its adoption when the confirmation read faults', async () => {
    // The adoption committed, then the read that confirms it faults. The refusal is classified, the
    // decision is audited, the served generation is still read after the fault settles, and the
    // binding this request adopted is detached again instead of staying half-bound.
    warn.mockClear();
    let generationReads = 0;
    const { lease, records, release } = harness({
      confirmFault: 'error', existing: null, scopes: ['session:turn:submit'],
      generation: () => {
        generationReads += 1;
        return { createdAt: new Date(NOW - 120_000).toISOString(),
          generationId: GENERATION_ID, status: 'active' };
      },
    });
    const response = await lease();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(generationReads).toBe(2);
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'binding_refused', operation: 'lease', sessionId: 'session-1',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
  });

  it('answers 503, audits and detaches its adoption when the confirmation read times out', async () => {
    let generationReads = 0;
    const { lease, records, release } = harness({
      confirmFault: 'timeout', existing: null, scopes: ['session:turn:submit'],
      generation: () => {
        generationReads += 1;
        return { createdAt: new Date(NOW - 120_000).toISOString(),
          generationId: GENERATION_ID, status: 'active' };
      },
    });
    const response = await lease();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(generationReads).toBe(2);
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'binding_refused', operation: 'lease', sessionId: 'session-1',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
  });

  it('detaches its adoption when the host drains while the confirmation is in flight', async () => {
    let draining = false;
    const { lease, records, release } = harness({
      existing: null, scopes: ['session:turn:submit'],
      onBindingRead: read => { if (read === 2) draining = true; },
      generation: () => ({ createdAt: new Date(NOW - 120_000).toISOString(), generationId: GENERATION_ID,
        status: draining ? 'draining' : 'active' }),
    });
    const response = await lease();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'generation_stale', operation: 'lease', sessionId: 'session-1',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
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

  it('answers a classified attachment failure instead of a host fault', async () => {
    const cases = [
      ['session_turn_authority_refused', 403],
      ['session_turn_conflict', 409],
      ['session_turn_unavailable', 503],
    ] as const;
    for (const [refusal, status] of cases) {
      const { attach, lease, records } = harness({ attachRefusal: refusal, scopes: ['session:turn:submit'] });
      const response = await lease();

      expect(response.status).toBe(status);
      await expect(response.json()).resolves.toEqual({ error: refusal });
      // The failure is a decision like any other: recorded once, refused, without a payload.
      expect(records).toEqual([expect.objectContaining({
        event: 'session.turn.authorize', outcome: 'refused', reasonCode: 'binding_refused',
        operation: 'lease', sessionId: 'session-1', workspaceId: 'workspace-1',
      })]);
      expect(attach).toHaveBeenCalledTimes(1);
    }
  });

  it('re-proves ownership on the binding that landed, not on the one it asked for', async () => {
    // A concurrent writer rebound the session to another principal while the attach ran.
    const { lease, release } = harness({
      existing: null, reboundPrincipalId: 'principal-2', scopes: ['session:turn:submit'],
    });

    const response = await lease();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    // The landed binding is another principal's: never detached by this request's compensation.
    expect(release).not.toHaveBeenCalled();
  });

  it('detaches its adoption and refuses 409 on a same-instant cutover inside the confirmation', async () => {
    // The new generation starts inside the same millisecond the old one did, so no timestamp can
    // tell the writes apart: only the generation identity fences this lease. The adoption this
    // request made is detached again instead of staying bound under the retired generation.
    let cutover = false;
    const { lease, records, release } = harness({
      existing: null, scopes: ['session:turn:submit'],
      onBindingRead: read => { if (read === 2) cutover = true; },
      generation: () => cutover
        ? { createdAt: new Date(NOW - 120_000).toISOString(), generationId: 'gen-next', status: 'active' }
        : { createdAt: new Date(NOW - 120_000).toISOString(), generationId: GENERATION_ID, status: 'active' },
    });
    const response = await lease();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'binding_refused', operation: 'lease', sessionId: 'session-1',
      generationId: 'gen-next',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
  });

  it('never detaches a renewed pre-existing binding when the confirmation races a cutover', async () => {
    let cutover = false;
    const { lease, release } = harness({
      existing: binding(), scopes: ['session:turn:submit'],
      onBindingRead: read => { if (read === 2) cutover = true; },
      generation: () => cutover
        ? { createdAt: new Date(NOW + 1_000).toISOString(), generationId: 'gen-next', status: 'active' }
        : { createdAt: new Date(NOW - 120_000).toISOString(), generationId: GENERATION_ID, status: 'active' },
    });
    const response = await lease();

    expect(response.status).toBe(409);
    expect(release).not.toHaveBeenCalled();
  });

  it('compensates the committed adoption when a null confirmation leaves it persisted', async () => {
    const { lease, release, stored } = harness({
      existing: null, scopes: ['session:turn:submit'], vanishOnConfirm: true,
    });
    const response = await lease();

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_authority_refused' });
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ bindingId: 'binding-1', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
    expect(stored()).toMatchObject({ status: 'detached', version: 2 });
  });

  it('still compares the committed identity when the confirmation follows a real deletion', async () => {
    const { lease, release, stored } = harness({ deleteOnConfirm: true, scopes: ['session:turn:submit'] });
    expect((await lease()).status).toBe(403);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ bindingId: 'binding-1', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
    expect(stored()).toBeNull();
  });

  it('preserves a concurrent adoption that this request only retained', async () => {
    const winner = binding({ updatedAt: new Date(NOW).toISOString(), version: 1 });
    const { lease, release, stored } = harness({ confirmFault: 'error', scopes: ['session:turn:submit'],
      interleave: (at, current) => at === 'adopt' ? winner : current });
    expect((await lease()).status).toBe(503);
    expect(release).not.toHaveBeenCalled();
    expect(stored()).toBe(winner);
  });

  it.each([
    { version: 2 },
    { bindingId: 'binding-replacement' },
  ])('refuses a same-owner change and compensates only its original identity ($version $bindingId)', async change => {
    const { lease, release, stored } = harness({ scopes: ['session:turn:submit'],
      interleave: (at, current) => at === 'confirm' && current ? { ...current, ...change } : current });
    const response = await lease();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ bindingId: 'binding-1', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
    expect(stored()).toMatchObject({ status: 'attached', ...change });
  });

  it.each(['code', 'name'])('normalizes a compensation error with untrusted %s', async field => {
    warn.mockClear();
    const releaseError = Object.assign(new Error('store unavailable'), { [field]: 'untrusted-marker' });
    const { lease } = harness({ confirmFault: 'error', releaseError, scopes: ['session:turn:submit'] });
    expect((await lease()).status).toBe(503);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ errorCode: 'unknown' }),
      'session_turn_attach_compensation_failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('untrusted-marker');
  });

  it('still answers the classified refusal when the detach compensation faults, and logs it', async () => {
    warn.mockClear();
    const { lease, records, release } = harness({
      confirmFault: 'error', existing: null, releaseFails: true, scopes: ['session:turn:submit'],
    });
    const response = await lease();

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(records).toEqual([expect.objectContaining({ outcome: 'refused', operation: 'lease' })]);
    expect(release).toHaveBeenCalledTimes(1);
    // A stranded binding is observable, secret-free: session and workspace only, no error message.
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: 'Error', event: 'session_turn_attach_compensation_failed',
      sessionId: 'session-1', workspaceId: 'workspace-1',
    }), 'session_turn_attach_compensation_failed');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('store unavailable');
  });

  // N10: the settlement is fenced, and a fenced-off settlement still leaves the adoption
  // recoverable instead of handing out authority.
  it('refuses the lease when the settlement is fenced off, and detaches its pending adoption', async () => {
    const { lease, records, release, settle } = harness({
      existing: null, scopes: ['session:turn:submit'], settleOutcome: 'stale_generation',
    });

    const response = await lease();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({
      binding: expect.objectContaining({ status: 'attached', version: 1 }), transitioned: true,
      fence: expect.any(Function),
    }));
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'generation_stale', operation: 'lease',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
  });

  // N11: an ambiguous settlement is resolved against persisted state, so a committed settlement is
  // answered and a lost one is refused — never the other way round.
  it('answers a lease whose settlement committed before its acknowledgement was lost', async () => {
    const { lease, release, settle } = harness({
      existing: null, scopes: ['session:turn:submit'], settleOutcome: 'ambiguous_committed',
    });

    const response = await lease();

    expect(settle).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(200);
    // The adoption is authority now: the fault of its settlement must not detach it.
    expect(release).not.toHaveBeenCalled();
    await expect(response.json()).resolves.toMatchObject({ sessionId: 'session-1', workspaceId: 'workspace-1' });
  });

  it('refuses a lease whose settlement was lost while the marker survived, and compensates it', async () => {
    const { lease, release, settle } = harness({
      existing: null, scopes: ['session:turn:submit'], settleOutcome: 'ambiguous_lost',
    });

    const response = await lease();

    expect(settle).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    // The surviving marker is proof the adoption is unsettled: it is compensated, never ignored.
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
  });

  it('rolls a cutover after the marker delete back into a refusal and detaches the adoption', async () => {
    // The cutover lands on the last fence sample the store takes, after the marker delete was
    // written: the settlement rolls that write back, so the marker survives and the adoption is
    // still recoverable. A route that left it attached without a marker would strand it.
    const { lease, records, release, stored } = harness({
      cutoverAtFence: 4, existing: null, scopes: ['session:turn:submit'],
    });

    const response = await lease();

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_conflict' });
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'generation_stale', operation: 'lease', sessionId: 'session-1',
      generationId: 'gen-next',
    })]);
    expect(release).toHaveBeenCalledWith(expect.objectContaining({ status: 'attached', version: 1 }),
      expect.objectContaining({ status: 'detached', version: 2 }));
    expect(stored()).toMatchObject({ status: 'detached', version: 2 });
  });

  // N17: the settlement is the last asynchronous boundary of the success path, so the generation is
  // read once more after it commits. A cutover that lands in that round-trip must refuse the lease:
  // the answer must never name a generation the host has retired.
  it('refuses a lease whose generation retired during the settlement commit, and keeps it settled', async () => {
    const { lease, records, release, settle, stored } = harness({
      cutoverAfterSettle: true, existing: null, scopes: ['session:turn:submit'],
    });

    const response = await lease();

    expect(settle).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ error: 'session_turn_unavailable' });
    expect(records).toEqual([expect.objectContaining({
      outcome: 'refused', reasonCode: 'generation_stale', operation: 'lease', sessionId: 'session-1',
    })]);
    // The adoption settled before the cutover, so it is the caller's binding and not a recovery
    // record: a refusal must not detach it.
    expect(release).not.toHaveBeenCalled();
    expect(stored()).toMatchObject({ status: 'attached', version: 1 });
  });
});
