import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ExecutionSessionStatus, StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import {
  isExecutionSessionAccessError,
  PostgresClusterMeshRuntimeStore,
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
      { fromStatus: 'pending' as const, expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1 },
      { fromStatus: 'active' as const, expectedGenerationId: 'gen-0', expectedExecutionGeneration: 1 },
      { fromStatus: 'active' as const, expectedGenerationId: 'gen-1', expectedExecutionGeneration: 2 },
    ]) {
      await expect(transitions.transition({
        sessionId: 'sess-1', scope, toStatus: 'quiescing', ...mismatch,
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
      ['active', 'pending'], ['active', 'suspended'], ['pending', 'suspended'],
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

  it('enforces tenant, workspace, and principal scope parity with E2b1 and reports not_found', async () => {
    await expect(transitions.transition({
      sessionId: 'missing', scope, fromStatus: 'pending', toStatus: 'active', ...gen,
    })).resolves.toEqual({ ok: false, outcome: 'not_found' });
    const initial = await store.createSession(session({ status: 'active' }));
    for (const [badScope, reason] of [
      [{ tenantId: 'ten-2', workspaceId: 'ws-1', principalId: 'principal-1' }, 'tenant_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: 'ws-2', principalId: 'principal-1' }, 'workspace_mismatch'],
      [{ tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-2' }, 'principal_mismatch'],
      [undefined, 'scope_required'],
    ] as const) {
      const err = await transitions.forScope(badScope as typeof scope).transition({
        sessionId: 'sess-1', fromStatus: 'active', toStatus: 'quiescing', ...gen,
      }).catch((e: unknown) => e);
      expect(isExecutionSessionAccessError(err)).toBe(true);
      expect(err).toMatchObject({ code: 'execution_session_access_refused', reason });
    }
    await expect(store.findSession('sess-1', scope)).resolves.toEqual(initial);
  });
});
