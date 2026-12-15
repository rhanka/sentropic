import { afterEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { ExecutionSessionStatus } from '@sentropic/cluster-mesh';
import { db } from '../../src/db/client';
import { clusterMeshExecutionSessions } from '../../src/db/control-schema';
import { PostgresClusterMeshRuntimeStore } from '../../src/services/cluster-mesh/postgres-runtime-store';
import {
  PostgresExecutionSessionTransitionBase, type ExecutionSessionTransitionInput, type ExecutionSessionReadScope,
} from '../../src/services/cluster-mesh/postgres-runtime-transitions';

const sessionId = 'sess-facade-1';
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };
const store = new PostgresClusterMeshRuntimeStore();
const create = (status: ExecutionSessionStatus) => store.createSession({
  schemaVersion: 1, sessionId, ...scope, repositoryId: 'repo-1', laneId: 'lane-1',
  agentInstanceId: 'agent-1', generationId: 'gen-1', executionGeneration: 1, status,
});
const request: ExecutionSessionTransitionInput = {
  fromStatus: 'pending', toStatus: 'active', expectedGenerationId: 'gen-1',
  expectedExecutionGeneration: 1, expectedTransitionRevision: '0',
};
const watchQueries = () => [vi.spyOn(db, 'update'), vi.spyOn(db, 'select'), vi.spyOn(db, 'execute')];
afterEach(async () => {
  vi.restoreAllMocks();
  await db.delete(clusterMeshExecutionSessions).where(eq(clusterMeshExecutionSessions.sessionId, sessionId));
});

describe('execution session transition facade (E2b2e)', () => {
  it('partial_or_blank_scope_never_queries', async () => {
    const facade = new PostgresExecutionSessionTransitionBase();
    const queries = watchQueries();
    for (const invalid of [undefined, {}, { ...scope, tenantId: '' }, { ...scope, workspaceId: ' ' }, { ...scope, principalId: '' }]) {
      await expect(facade.transitionSession(sessionId, null as unknown as ExecutionSessionTransitionInput, invalid as ExecutionSessionReadScope))
        .rejects.toMatchObject({ code: 'execution_session_access_refused', reason: 'scope_required' });
    }
    queries.forEach((query) => expect(query).not.toHaveBeenCalled());
  });

  it('malformed_status_never_queries', async () => {
    const bound = new PostgresExecutionSessionTransitionBase().forExecutionSessionScope(scope);
    const queries = watchQueries();
    for (const input of [null, { ...request, fromStatus: 'constructor' }, { ...request, toStatus: '__proto__' },
      { ...request, fromStatus: 'closed', toStatus: 'malformed' }, { ...request, toStatus: 'transferring' }]) {
      await expect(bound.transitionSession(sessionId, input as ExecutionSessionTransitionInput))
        .resolves.toEqual({ ok: false, outcome: 'refused', reason: 'illegal_transition' });
    }
    await expect(bound.transitionSession(sessionId, { ...request, fromStatus: 'closed' }))
      .resolves.toEqual({ ok: false, outcome: 'refused', reason: 'terminal_closed' });
    queries.forEach((query) => expect(query).not.toHaveBeenCalled());
  });

  it('invalid_fences_never_query', async () => {
    const facade = new PostgresExecutionSessionTransitionBase();
    const queries = watchQueries();
    for (const [patch, reason] of [
      [{ expectedGenerationId: undefined }, 'missing_generation_fence'],
      [{ expectedExecutionGeneration: undefined, nextExecutionGeneration: 1 }, 'missing_generation_fence'],
      [{ nextGenerationId: ' ' }, 'invalid_generation'],
      [{ expectedExecutionGeneration: 2, nextExecutionGeneration: 1 }, 'generation_regression'],
      [{ expectedTransitionRevision: undefined }, 'missing_revision_fence'],
      [{ expectedTransitionRevision: '01' }, 'invalid_revision'],
    ] as const) {
      await expect(facade.transitionSession(sessionId, { ...request, ...patch }, scope))
        .resolves.toEqual({ ok: false, outcome: 'refused', reason });
    }
    queries.forEach((query) => expect(query).not.toHaveBeenCalled());
  });

  it('bound_scope_cannot_be_overridden', async () => {
    await create('pending');
    const otherScope = { ...scope, tenantId: 'other' };
    const bound = new PostgresExecutionSessionTransitionBase().forExecutionSessionScope(otherScope);
    otherScope.tenantId = scope.tenantId;
    const injected = { ...request, scope };
    await expect(bound.transitionSession(sessionId, injected)).resolves.toEqual({ ok: false, outcome: 'not_found' });
    await expect(store.findSession(sessionId, scope)).resolves.toMatchObject({ status: 'pending', transitionRevision: '0' });
  });

  it('lifecycle_round_trips_every_revision', async () => {
    const bound = new PostgresExecutionSessionTransitionBase().forExecutionSessionScope(scope);
    let current = await create('pending');
    const lifecycle = ['active', 'quiescing', 'checkpointed', 'suspended', 'active', 'quiescing',
      'checkpointed', 'transferring', 'active', 'closed'] as const;
    expect(current.transitionRevision).toBe('0');
    for (const [index, toStatus] of lifecycle.entries()) {
      const result = await bound.transitionSession(sessionId, {
        ...request, fromStatus: current.status, toStatus, expectedTransitionRevision: current.transitionRevision,
      });
      expect(result).toMatchObject({ ok: true, session: { status: toStatus, transitionRevision: String(index + 1) } });
      if (!result.ok) throw new Error('Expected a successful transition');
      current = result.session;
      await expect(store.findSession(sessionId, scope)).resolves.toEqual(current);
    }
  });

  it.each([
    ['changed_id_rejects_old_id_with_current_revision', { nextGenerationId: 'gen-2' }, 'gen-2', 1],
    ['changed_number_rejects_old_number_with_current_revision', { nextExecutionGeneration: 2 }, 'gen-1', 2],
  ] as const)('%s', async (_name, patch, generationId, generation) => {
    const facade = new PostgresExecutionSessionTransitionBase();
    await create('pending');
    await expect(facade.transitionSession(sessionId, { ...request, ...patch }, scope))
      .resolves.toMatchObject({ ok: true, session: { generationId, executionGeneration: generation, transitionRevision: '1' } });
    await expect(facade.transitionSession(sessionId, {
      ...request, fromStatus: 'active', toStatus: 'quiescing', expectedTransitionRevision: '1',
    }, scope)).resolves.toEqual({
      ok: false, outcome: 'stale', currentStatus: 'active', currentGenerationId: generationId,
      currentExecutionGeneration: generation, currentTransitionRevision: '1',
    });
  });
});
