import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnClaimer } from '../../src/services/chat/session-turn-claim';

const pools = Array.from({ length: 2 }, () => new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }));
const scope = { sessionId: randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation-1' };
const authority = {
  tenantId: 'tenant-1',
  context: { generationId: scope.generationId, principal: { principalId: 'actor-1' }, workspace: scope },
  binding: { ...scope, tenantId: 'tenant-1', principalId: 'actor-1', status: 'attached' },
  generation: { ...scope, status: 'active' },
  lease: { sessionRef: scope, generationId: scope.generationId, expiresAt: Date.now() + 60_000 },
} as const;
const request = (turnId: string, task: string) => ({
  ...scope, turnId, task, payloadDigest: createHash('sha256').update(task).digest('hex'),
});

afterAll(async () => {
  await pools[0]!.query("DELETE FROM job_queue WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1", [scope.sessionId]);
  await Promise.all(pools.map(pool => pool.end()));
});

it('claims once across hosts, rejoins the stream and refuses different input', async () => {
  const dispatch = { launch: vi.fn(async () => {}), reconcile: vi.fn(async () => 'unknown' as const) };
  const submit = createSessionTurnClaimer(pools[0]!, dispatch);
  const retry = createSessionTurnClaimer(pools[1]!, dispatch);
  const turn = request('racing-turn', 'read the fixture');
  const results = await Promise.all([submit(turn, authority), retry(turn, authority)]);
  expect(results.map(result => result.status).sort()).toEqual(['attached', 'claimed']);
  expect(results[0]).toMatchObject({ receipt: { turnId: turn.turnId, streamRef: expect.any(String) } });
  expect(results[0]).toHaveProperty('receipt', 'receipt' in results[1] ? results[1].receipt : undefined);
  expect(await retry(turn, authority)).toEqual({ ...results[0], status: 'attached' });
  expect(await retry(request(turn.turnId, 'different input'), authority)).toEqual({ status: 'conflict' });
  expect(dispatch.launch).toHaveBeenCalledTimes(1);
});

it.each(['accepted', 'retryable'] as const)('reconciles an uncertain dispatch as %s before retry', async evidence => {
  const dispatch = {
    launch: vi.fn().mockRejectedValueOnce(new Error('dispatch connection lost')).mockResolvedValue(undefined),
    reconcile: vi.fn(async () => evidence),
  };
  const turn = request(`uncertain-${evidence}`, 'read the fixture');
  await expect(createSessionTurnClaimer(pools[0]!, dispatch)(turn, authority)).rejects.toThrow('dispatch connection lost');
  const retry = createSessionTurnClaimer(pools[1]!, dispatch);
  const result = await retry(turn, authority);
  expect(result).toMatchObject({ status: 'attached' });
  expect(dispatch.reconcile).toHaveBeenCalledWith('receipt' in result ? result.receipt : undefined, 1);
  expect(await retry(turn, authority)).toEqual(result);
  expect(dispatch.reconcile).toHaveBeenCalledTimes(1);
  expect(dispatch.launch).toHaveBeenCalledTimes(evidence === 'accepted' ? 1 : 2);
  if (evidence === 'retryable') expect(dispatch.launch.mock.calls[1]?.[2]).toBe(2);
});
