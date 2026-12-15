import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecutionSessionStatus, StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import {
  isExecutionSessionAccessError,
  PostgresClusterMeshRuntimeStore,
  type ExecutionSessionReadScope,
} from '../../src/services/cluster-mesh/postgres-runtime-store';
import {
  ALLOWED_EXECUTION_SESSION_TRANSITIONS,
  PostgresExecutionSessionTransitions,
} from '../../src/services/cluster-mesh/postgres-runtime-transitions';

const store = new PostgresClusterMeshRuntimeStore();
const transitions = new PostgresExecutionSessionTransitions();
const cleanup = () => db.delete(clusterMeshExecutionSessions);
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };
const gen = { expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1 };
const session = (overrides: Partial<StoredExecutionSessionV1> = {}): StoredExecutionSessionV1 => ({
  schemaVersion: 1, sessionId: 'sess-1', tenantId: 'ten-1', repositoryId: 'repo-1',
  workspaceId: 'ws-1', laneId: 'lane-1', principalId: 'principal-1', agentInstanceId: 'agent-1',
  generationId: 'gen-1', executionGeneration: 1, podUid: 'pod-1',
  registrationId: 'reg-1', ptyIncarnation: 'pty-1', providerAccountId: 'acct-1',
  providerConversationId: 'conv-1', status: 'active', ...overrides,
});

beforeEach(cleanup);
afterEach(cleanup);

describe('PostgresExecutionSessionTransitions', () => {
  it('executes legal lifecycle transitions and generation handover CAS', async () => {
    await store.createSession(session({ status: 'pending' }));
    const steps: Array<[ExecutionSessionStatus, ExecutionSessionStatus, string?, number?]> = [
      ['pending', 'active'], ['active', 'quiescing'], ['quiescing', 'checkpointed'],
      ['checkpointed', 'transferring'], ['transferring', 'active', 'gen-2', 2],
      ['active', 'quiescing'], ['quiescing', 'checkpointed'], ['checkpointed', 'suspended'],
      ['suspended', 'active', 'gen-3', 3],
    ];
    let expectedGenerationId = 'gen-1';
    let expectedExecutionGeneration = 1;
    for (const [fromStatus, toStatus, nextGenerationId, nextExecutionGeneration] of steps) {
      const res = await transitions.transition({
        sessionId: 'sess-1', scope, fromStatus, toStatus,
        expectedGenerationId, expectedExecutionGeneration, nextGenerationId, nextExecutionGeneration,
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expectedGenerationId = res.session.generationId;
        expectedExecutionGeneration = res.session.executionGeneration;
      }
    }
    expect(ALLOWED_EXECUTION_SESSION_TRANSITIONS.closed).toEqual([]);
    await expect(store.findSession('sess-1', scope)).resolves.toMatchObject({
      status: 'active', generationId: 'gen-3', executionGeneration: 3,
    });
  });

  it('returns stale without writing when status or generation has moved', async () => {
    const initial = await store.createSession(session({ status: 'active' }));
    for (const mismatch of [
      { fromStatus: 'pending' as const, toStatus: 'active' as const, expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1 },
      { fromStatus: 'active' as const, toStatus: 'quiescing' as const, expectedGenerationId: 'gen-0', expectedExecutionGeneration: 1 },
      { fromStatus: 'active' as const, toStatus: 'quiescing' as const, expectedGenerationId: 'gen-1', expectedExecutionGeneration: 2 },
    ]) {
      await expect(transitions.transition({
        sessionId: 'sess-1', scope, ...mismatch,
      })).resolves.toEqual({
        ok: false, outcome: 'stale', currentStatus: 'active',
        currentGenerationId: 'gen-1', currentExecutionGeneration: 1,
      });
    }
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(initial);
  });

  it('refuses illegal transitions and missing or regressing generation fences', async () => {
    const initial = await store.createSession(session({ status: 'active' }));
    for (const [fromStatus, toStatus] of [
      ['active', 'pending'], ['active', 'suspended'], ['pending', 'quiescing'], ['pending', 'suspended'],
      ['quiescing', 'suspended'], ['transferring', 'closed'], ['active', 'active'],
    ] as const) {
      await expect(transitions.transition({
        sessionId: 'sess-1', scope, fromStatus, toStatus, ...gen,
      })).resolves.toEqual({ ok: false, outcome: 'refused', reason: 'illegal_transition' });
    }
    await expect(transitions.transition({
      sessionId: 'sess-1', scope, fromStatus: 'active', toStatus: 'quiescing',
    })).resolves.toEqual({ ok: false, outcome: 'refused', reason: 'missing_generation_fence' });
    await expect(transitions.transition({
      sessionId: 'sess-1', scope, fromStatus: 'transferring', toStatus: 'active',
      expectedExecutionGeneration: 2, nextExecutionGeneration: 1,
    })).resolves.toEqual({ ok: false, outcome: 'refused', reason: 'generation_regression' });
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(initial);
  });

  it('treats closed as terminal and refuses any transition out of closed', async () => {
    await store.createSession(session({ status: 'active' }));
    expect(await transitions.close({ sessionId: 'sess-1', scope, fromStatus: 'active', ...gen }))
      .toMatchObject({ ok: true, session: { status: 'closed' } });
    for (const toStatus of ['active', 'pending', 'suspended', 'closed'] as const) {
      await expect(transitions.transition({
        sessionId: 'sess-1', scope, fromStatus: 'closed', toStatus, ...gen,
      })).resolves.toEqual({ ok: false, outcome: 'refused', reason: 'terminal_closed' });
    }
    await expect(transitions.transition({
      sessionId: 'sess-1', scope, fromStatus: 'active', toStatus: 'quiescing', ...gen,
    })).resolves.toMatchObject({ ok: false, outcome: 'stale', currentStatus: 'closed' });
  });

  it('produces exactly one winner for two concurrent closes', async () => {
    await store.createSession(session({ status: 'active' }));
    const req = { sessionId: 'sess-1', scope, fromStatus: 'active' as const, ...gen };
    const results = await Promise.all([transitions.close(req), transitions.close(req)]);
    const winners = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok);
    const losers = results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]).toMatchObject({ ok: true, session: { status: 'closed' } });
    expect(losers[0]).toMatchObject({ ok: false, outcome: 'already_closed', session: { status: 'closed' } });
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(winners[0].session);
  });

  it('produces exactly one winner for two concurrent transitions with the same CAS', async () => {
    await store.createSession(session({ status: 'transferring' }));
    const req = {
      sessionId: 'sess-1', scope, fromStatus: 'transferring' as const, toStatus: 'active' as const,
      ...gen, nextGenerationId: 'gen-2', nextExecutionGeneration: 2,
    };
    const results = await Promise.all([transitions.transition(req), transitions.transition(req)]);
    const winners = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok);
    const losers = results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(winners[0]).toMatchObject({ ok: true, session: { status: 'active', generationId: 'gen-2', executionGeneration: 2 } });
    expect(losers[0]).toEqual({
      ok: false, outcome: 'stale', currentStatus: 'active',
      currentGenerationId: 'gen-2', currentExecutionGeneration: 2,
    });
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(winners[0].session);
  });

  it('returns not_found for missing and out-of-scope transitions without leaking existence', async () => {
    const missing = await transitions.transition({
      sessionId: 'missing', scope, fromStatus: 'pending', toStatus: 'active', ...gen,
    });
    expect(missing).toEqual({ ok: false, outcome: 'not_found' });
    const initial = await store.createSession(session({ status: 'active' }));
    for (const outOfScope of [
      { tenantId: 'ten-2', workspaceId: 'ws-1', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: 'ws-2', principalId: 'principal-1' },
      { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-2' },
      { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'agent-1' },
    ]) {
      await expect(transitions.transition({
        sessionId: 'sess-1', scope: outOfScope, fromStatus: 'active', toStatus: 'quiescing', ...gen,
      })).resolves.toEqual(missing);
      await expect(transitions.close({
        sessionId: 'sess-1', scope: outOfScope, fromStatus: 'active', ...gen,
      })).resolves.toEqual(missing);
      await expect(transitions.forScope(outOfScope).transition({
        sessionId: 'sess-1', fromStatus: 'active', toStatus: 'quiescing', ...gen,
      })).resolves.toEqual(missing);
    }
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(initial);
  });

  it('refuses missing or blank scope fields before any query', async () => {
    const initial = await store.createSession(session({ status: 'active' }));
    const spies = [vi.spyOn(db, 'select'), vi.spyOn(db, 'update'), vi.spyOn(db, 'transaction'), vi.spyOn(db, 'execute')];
    try {
      for (const badScope of [
        undefined,
        { tenantId: '  ', workspaceId: 'ws-1', principalId: 'principal-1' },
        { tenantId: 'ten-1', workspaceId: '', principalId: 'principal-1' },
        { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: '  ' },
        { tenantId: 'ten-1' } as unknown as ExecutionSessionReadScope,
        { tenantId: 'ten-1', workspaceId: 'ws-1' } as unknown as ExecutionSessionReadScope,
        { workspaceId: 'ws-1', principalId: 'principal-1' } as unknown as ExecutionSessionReadScope,
      ]) {
        const directErr = await transitions.transition({
          sessionId: 'sess-1', scope: badScope as ExecutionSessionReadScope, fromStatus: 'active', toStatus: 'quiescing', ...gen,
        }).catch((e: unknown) => e);
        expect(isExecutionSessionAccessError(directErr)).toBe(true);
        expect(directErr).toMatchObject({ code: 'execution_session_access_refused', reason: 'scope_required' });
        if (badScope) {
          const scopedErr = await transitions.forScope(badScope).transition({
            sessionId: 'sess-1', fromStatus: 'active', toStatus: 'quiescing', ...gen,
          }).catch((e: unknown) => e);
          expect(isExecutionSessionAccessError(scopedErr)).toBe(true);
          expect(scopedErr).toMatchObject({ code: 'execution_session_access_refused', reason: 'scope_required' });
        }
      }
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(initial);
  });
});
