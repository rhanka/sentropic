import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnClaimer } from '../../src/services/chat/session-turn-claim';
import { listWorkspaceSessions } from '../../src/services/chat/session-turn-wiring';

// The list answers from durable state only, so the test seeds the two tables the host reads.
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
const tenantId = `stp-list-tenant-${randomUUID()}`;
const principalId = `stp-list-principal-${randomUUID()}`;
const workspaceId = ADMIN_WORKSPACE_ID;
const currentGeneration = 'generation-current';
const servedGeneration = () => ({ generationId: currentGeneration, status: 'active' });
const input = { limit: 20, principalId, tenantId, workspaceId };
const sessionIds: string[] = [];

const session = (suffix = randomUUID()): string => {
  const id = `stp-list-session-${suffix}`;
  sessionIds.push(id);
  return id;
};

const bind = async (
  sessionId: string, updatedAt: string, boundPrincipalId = principalId,
): Promise<void> => {
  await pool.query(`INSERT INTO control.session_workspace_bindings
    (binding_id, session_id, workspace_id, tenant_id, principal_id, status, version, updated_at)
    VALUES ($1, $2, $3, $4, $5, 'attached', 1, $6)`,
  [randomUUID(), sessionId, workspaceId, tenantId, boundPrincipalId, updatedAt]);
};

const turnJob = async (
  sessionId: string, generationId: string, turnId: string, createdAt: string,
  status = 'turn_dispatched', id = randomUUID(),
): Promise<void> => {
  await pool.query(`INSERT INTO job_queue (id, type, workspace_id, status, data, attempts, created_at)
    VALUES ($1, 'session_turn', $2, $3, $4, 1, $5)`,
  [id, workspaceId, status, JSON.stringify({ generationId, payloadDigest: 'a'.repeat(64),
    sessionId, streamRef: id, turnId }), createdAt]);
};

// One authority the turn claimer accepts: the same invariants the authorizer proves before a submit.
const authorityFor = (sessionId: string, turnId: string) => ({
  binding: { principalId, sessionId, status: 'attached' as const, tenantId, workspaceId },
  context: { generationId: currentGeneration, principal: { principalId }, workspace: { workspaceId } },
  generation: { generationId: currentGeneration, status: 'active' },
  lease: { expiresAt: Date.now() + 600_000, generationId: currentGeneration, sessionRef: { sessionId } },
  tenantId,
});

afterAll(async () => {
  await pool.query(`DELETE FROM job_queue WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = ANY($1)`,
    [sessionIds]);
  await pool.query('DELETE FROM control.session_workspace_bindings WHERE tenant_id = $1', [tenantId]);
  await pool.end();
});

describe('session turn workspace session list resolution', () => {
  // The list answers every session of the caller, so each assertion addresses its own session.
  const listedFor = async (
    sessionId: string, generation: () => { generationId: string; status: string } = servedGeneration,
  ) => (await listWorkspaceSessions(pool, input, generation)).find(row => row.sessionId === sessionId);

  it('reports a submitted turn as the wire turnId of its session', async () => {
    const sessionId = session();
    await bind(sessionId, '2026-12-12T10:00:00.000Z');
    const task = 'resume the running turn';
    const turn = { generationId: currentGeneration, payloadDigest: createHash('sha256').update(task).digest('hex'),
      sessionId, task, turnId: 'turn-live', workspaceId };
    const claim = createSessionTurnClaimer(pool, {
      launch: async () => { /* the host runs the turn; this test only needs the durable dispatch */ },
      reconcile: async () => 'unknown',
    });
    expect(await claim(turn, authorityFor(sessionId, turn.turnId))).toMatchObject({ status: 'claimed' });

    // The wire `turnId` the client resumes on, never the internal job identifier.
    expect(await listedFor(sessionId)).toMatchObject({ activeTurnId: 'turn-live', workspaceId });
  });

  it('ignores a dispatched turn left by another generation', async () => {
    const sessionId = session();
    await bind(sessionId, '2026-12-12T10:00:00.000Z');
    await turnJob(sessionId, 'generation-previous', 'turn-stale', '2026-12-12T10:05:00.000Z');

    expect((await listedFor(sessionId))?.activeTurnId).toBeNull();
  });

  it('ignores a turn that already reached its terminal state', async () => {
    const sessionId = session();
    await bind(sessionId, '2026-12-12T10:00:00.000Z');
    await turnJob(sessionId, currentGeneration, 'turn-first', '2026-12-12T10:01:00.000Z');
    await turnJob(sessionId, currentGeneration, 'turn-finished', '2026-12-12T10:03:00.000Z', 'turn_final');

    expect((await listedFor(sessionId))?.activeTurnId).toBe('turn-first');
  });

  it('breaks a same-instant dispatch tie on the job id', async () => {
    const sessionId = session();
    await bind(sessionId, '2026-12-12T10:00:00.000Z');
    // The older dispatch carries the greater job id: the instant must win over the id, and the id only
    // decides between dispatches of the same instant.
    await turnJob(sessionId, currentGeneration, 'turn-earlier', '2026-12-12T10:01:00.000Z', 'turn_dispatched', 'job-z');
    await turnJob(sessionId, currentGeneration, 'turn-tie-a', '2026-12-12T10:02:00.000Z', 'turn_dispatched', 'job-a');
    await turnJob(sessionId, currentGeneration, 'turn-tie-b', '2026-12-12T10:02:00.000Z', 'turn_dispatched', 'job-b');

    // The answer never depends on the order the planner happened to read the rows in.
    expect((await listedFor(sessionId))?.activeTurnId).toBe('turn-tie-b');
  });

  it('reports no active turn while the host serves no active generation', async () => {
    const sessionId = session();
    await bind(sessionId, '2026-12-12T10:00:00.000Z');
    await turnJob(sessionId, currentGeneration, 'turn-live', '2026-12-12T10:05:00.000Z');

    const draining = await listedFor(sessionId, () => ({ generationId: currentGeneration, status: 'draining' }));

    expect(draining?.activeTurnId).toBeNull();
  });
});

describe('session turn workspace session list ordering', () => {
  // Own principal per case: the documented order is asserted over the whole answer, never a subset.
  const owner = (): string => `stp-order-principal-${randomUUID()}`;
  const listOrdered = async (principal: string) =>
    listWorkspaceSessions(pool, { ...input, principalId: principal }, servedGeneration);

  it('orders by last activity, not by the binding write', async () => {
    const principal = owner();
    const quiet = session();
    const busy = session();
    const middle = session();
    await bind(quiet, '2026-12-12T12:00:00.000Z', principal);
    await bind(busy, '2026-12-12T09:00:00.000Z', principal);
    await bind(middle, '2026-12-12T10:00:00.000Z', principal);
    // The oldest binding holds the newest turn: its activity is the turn dispatch, not the lease write.
    await turnJob(busy, currentGeneration, 'turn-busy', '2026-12-12T13:00:00.000Z');

    const listed = await listOrdered(principal);

    expect(listed.map(row => row.sessionId)).toEqual([busy, quiet, middle]);
    // The instant the client shows and sorts on is the same activity, session by session.
    expect(listed.map(row => row.updatedAt)).toEqual([
      '2026-12-12T13:00:00.000Z', '2026-12-12T12:00:00.000Z', '2026-12-12T10:00:00.000Z',
    ]);
  });

  it('breaks an identical activity instant on the session id', async () => {
    const principal = owner();
    const tie = randomUUID().slice(0, 8);
    const later = session(`tie-${tie}-z`);
    const earlier = session(`tie-${tie}-a`);
    await bind(later, '2026-12-12T08:00:00.000Z', principal);
    await bind(earlier, '2026-12-12T08:00:00.000Z', principal);

    const listed = await listOrdered(principal);

    // Same instant: the answer is fixed by the session id, so two calls never disagree.
    expect(listed.map(row => row.sessionId)).toEqual([earlier, later]);
  });
});
