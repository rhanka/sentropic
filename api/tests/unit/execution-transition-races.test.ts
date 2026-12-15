import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { afterEach, expect, it, vi } from 'vitest';
import type { ExecutionSessionStatus, StoredExecutionSessionV1 } from '@sentropic/cluster-mesh';
import { db, pool } from '../../src/db/client';
import { clusterMeshExecutionSessions as sessions } from '../../src/db/control-schema';
import { PostgresClusterMeshRuntimeStore } from '../../src/services/cluster-mesh/postgres-runtime-store';
import { PostgresExecutionSessionTransitionBase, type ExecutionSessionTransitionResult } from '../../src/services/cluster-mesh/postgres-runtime-transitions';

const sessionId = randomUUID();
const scope = { tenantId: 'ten-1', workspaceId: 'ws-1', principalId: 'principal-1' };
const store = new PostgresClusterMeshRuntimeStore();
const base = new PostgresExecutionSessionTransitionBase().forExecutionSessionScope(scope);
const closer = async () => new (await import('../../src/services/cluster-mesh/execution-transition-close')).PostgresExecutionSessionTransitions();
const request = { fromStatus: 'active', expectedGenerationId: 'gen-1', expectedExecutionGeneration: 1, expectedTransitionRevision: '0' } as const;
const handover = { ...request, fromStatus: 'transferring', toStatus: 'active', nextGenerationId: 'gen-2', nextExecutionGeneration: 2 } as const;
const create = (status: ExecutionSessionStatus) => store.createSession({
  schemaVersion: 1, sessionId, ...scope, repositoryId: 'repo-1', laneId: 'lane-1',
  agentInstanceId: 'agent-1', generationId: 'gen-1', executionGeneration: 1, status,
});
const read = () => store.findSession(sessionId, scope);
const stale = (session: StoredExecutionSessionV1) => ({
  ok: false, outcome: 'stale', currentStatus: session.status, currentGenerationId: session.generationId,
  currentExecutionGeneration: session.executionGeneration, currentTransitionRevision: session.transitionRevision,
});
afterEach(async () => { await db.delete(sessions).where(eq(sessions.sessionId, sessionId)); });

type Contender = () => Promise<ExecutionSessionTransitionResult>;
async function race(first: Contender, second: Contender) {
  const locker = await pool.connect();
  try {
    const { rows: [{ pid }] } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await locker.query('BEGIN');
    await drizzle(locker).execute(sql`SELECT 1 FROM ${sessions} WHERE ${sessions.sessionId} = ${sessionId} FOR UPDATE`);
    const results = Promise.allSettled([first(), second()]);
    try {
      // A waiter can be blocked by the row locker or by the other waiter.
      await vi.waitFor(async () => {
        const { rows } = await pool.query(`WITH RECURSIVE blocked(pid) AS (
          VALUES ($1::int) UNION
          SELECT activity.pid FROM pg_stat_activity activity JOIN blocked
            ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
        ) SELECT pid FROM blocked WHERE pid <> $1`, [pid]);
        expect(rows).toHaveLength(2);
      });
    } finally {
      await locker.query('ROLLBACK');
      await results;
    }
    const [left, right] = (await results).map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    if (left.ok === right.ok) throw new Error(`Expected one winner: ${JSON.stringify([left, right])}`);
    const [winner, loser] = left.ok ? [left, right] as const : [right, left] as const;
    if (!winner.ok) throw new Error('Expected a successful transition');
    expect(winner.session.transitionRevision).toBe('1');
    await expect(read()).resolves.toEqual(winner.session);
    return { session: winner.session, loser, firstWon: left.ok };
  } finally {
    locker.release();
  }
}

it('close_increments_once_and_is_terminal', async () => {
  const facade = await closer();
  const original = await create('active');
  const closed = { ...original, updatedAt: expect.any(String), status: 'closed', transitionRevision: '1' };
  await expect(facade.closeSession(sessionId, request, scope)).resolves.toEqual({ ok: true, session: closed });
  await expect(base.transitionSession(sessionId, { ...request, fromStatus: 'closed', toStatus: 'active', expectedTransitionRevision: '1' }))
    .resolves.toEqual({ ok: false, outcome: 'refused', reason: 'terminal_closed' });
  await expect(read()).resolves.toEqual(closed);
});

it('duplicate_close_has_one_winner', async () => {
  const bound = (await closer()).forExecutionSessionScope(scope);
  const original = await create('active');
  const close = () => bound.closeSession(sessionId, request);
  const { session, loser } = await race(close, close);
  expect(session).toEqual({ ...original, updatedAt: expect.any(String), status: 'closed', transitionRevision: '1' });
  expect(loser).toEqual({ ok: false, outcome: 'already_closed', session });
});

it.each([
  ['identical_handover_has_one_winner', handover],
  ['different_destinations_have_one_winner', { ...request, fromStatus: 'transferring', toStatus: 'checkpointed' }],
] as const)('%s', async (_name, competing) => {
  const original = await create('transferring');
  const { session, loser, firstWon } = await race(
    () => base.transitionSession(sessionId, handover), () => base.transitionSession(sessionId, competing),
  );
  const changed = firstWon || competing.toStatus === 'active';
  expect(session).toEqual({ ...original, updatedAt: expect.any(String), status: changed ? 'active' : 'checkpointed', transitionRevision: '1',
    generationId: changed ? 'gen-2' : 'gen-1', executionGeneration: changed ? 2 : 1 });
  expect(loser).toEqual(stale(session));
});

it('close_vs_quiesce_has_one_winner', async () => {
  const bound = (await closer()).forExecutionSessionScope(scope);
  const original = await create('active');
  const { session, loser, firstWon } = await race(
    () => bound.closeSession(sessionId, request), () => bound.transitionSession(sessionId, { ...request, toStatus: 'quiescing' }),
  );
  expect(session).toEqual({ ...original, updatedAt: expect.any(String), status: firstWon ? 'closed' : 'quiescing', transitionRevision: '1' });
  expect(loser).toEqual(stale(session));
});

it('out_of_scope_close_is_not_found', async () => {
  const facade = await closer();
  const original = await create('active');
  const other = { ...scope, workspaceId: 'other' };
  const bound = facade.forExecutionSessionScope(other);
  other.workspaceId = scope.workspaceId;
  await expect(bound.closeSession(sessionId, { ...request, ...scope })).resolves.toEqual({ ok: false, outcome: 'not_found' });
  await expect(read()).resolves.toEqual(original);
});

it('rollback_does_not_revalidate_revision_zero', async () => {
  const initial = await create('active');
  const quiesce = { ...request, toStatus: 'quiescing' } as const;
  await expect(base.transitionSession(sessionId, quiesce)).resolves.toMatchObject({ ok: true, session: { transitionRevision: '1', status: 'quiescing' } });
  const restored = { ...initial, updatedAt: expect.any(String), transitionRevision: '2' };
  await expect(base.transitionSession(sessionId, { ...request, fromStatus: 'quiescing', toStatus: 'active', expectedTransitionRevision: '1' }))
    .resolves.toEqual({ ok: true, session: restored });
  await expect(base.transitionSession(sessionId, quiesce)).resolves.toEqual(stale(restored));
  await expect(read()).resolves.toEqual(restored);
});
