import { createHash, randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, expect, it, vi } from 'vitest';
import { ADMIN_WORKSPACE_ID } from '../../src/db/schema';
import { createSessionTurnClaimer } from '../../src/services/chat/session-turn-claim';
import { createSessionTurnHost } from '../../src/services/chat/session-turn-host';

const pools = Array.from({ length: 2 }, () => new Pool({ connectionString: process.env.DATABASE_URL, max: 1 }));
const scope = { sessionId: randomUUID(), workspaceId: ADMIN_WORKSPACE_ID, generationId: 'generation-1' };
// The turn deadline is measured on the host's injected clock, so it never depends on how loaded the runner is.
const TURN_DEADLINE_MS = 30_000;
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
  await pools[0]!.query(`DELETE FROM chat_stream_events WHERE stream_id IN (SELECT id FROM job_queue
    WHERE type = 'session_turn' AND data::jsonb->>'sessionId' = $1)`, [scope.sessionId]);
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

it('refuses submit, stream and cancel after a generation cutover', async () => {
  const turn = request('generation-owned', 'read the fixture');
  const host = createSessionTurnHost(pools[0]!, async () => authority, () => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate: async () => ({ answer: 'answer' }) }, memory: { read: async () => 'view' },
      shell: { execute: vi.fn() } },
  }));
  expect(await host.submit(turn, authority)).toMatchObject({ turnId: turn.turnId });
  for await (const event of host.stream({ ...turn, afterSequence: 0 }, authority, new AbortController().signal)) {
    if (event.type === 'terminal') break;
  }
  const generationId = 'generation-2';
  const current = { ...authority, context: { ...authority.context, generationId },
    generation: { ...authority.generation, generationId }, lease: { ...authority.lease, generationId } };
  const cutover = { ...turn, generationId };
  const first = async (candidate: typeof authority) => {
    for await (const event of host.stream({ ...cutover, afterSequence: 0 }, candidate, new AbortController().signal)) {
      return event;
    }
  };
  // The new generation is live, yet the turn stays owned by the generation that launched it.
  await expect.soft(host.submit(cutover, current)).resolves.toBeNull();
  await expect.soft(first(current)).rejects.toThrow('session_turn_authority_refused');
  await expect.soft(host.cancel(cutover, current)).resolves.toBe(false);
  // The owning generation keeps the claim: resubmitting it is idempotent, not a conflict.
  await expect.soft(host.submit(turn, authority)).resolves.toMatchObject({ turnId: turn.turnId });
});

const host = (index: number, generate: (request: { task: string }, signal: AbortSignal) => Promise<unknown>) =>
  createSessionTurnHost(pools[index]!, async () => authority, () => ({
    limits: { deadlineAt: TURN_DEADLINE_MS, now: () => 0, shellTimeoutMs: 500, maxOutputBytes: 100, budgetMicros: 10 },
    ports: { model: { generate: generate as never }, memory: { read: async () => 'view' },
      shell: { execute: async () => ({ stdout: '/repo', stderr: '', exitCode: 0, truncated: false }) } },
  }));
const deferred = () => { let resolve = () => {}; return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() }; };
const replay = async (ports: ReturnType<typeof host>, turn: ReturnType<typeof request>) => {
  const events = [];
  for await (const event of ports.stream({ ...turn, afterSequence: 0 }, authority, new AbortController().signal)) events.push(event);
  return events;
};

it('streams and cancels a live turn from another host sharing PostgreSQL', async () => {
  const [inFlight, stopped] = [deferred(), deferred()];
  const generate = vi.fn().mockResolvedValueOnce({ call: { id: 'call-1', command: 'pwd', timeoutMs: 100 } })
    .mockImplementationOnce((_request, signal: AbortSignal) => new Promise((_resolve, reject) => {
      inFlight.resolve();
      signal.addEventListener('abort', () => { stopped.resolve(); reject(signal.reason); }, { once: true });
    }));
  const [owner, other] = [host(0, generate), host(1, vi.fn())];
  const turn = request('live-turn', 'read the fixture');
  await owner.submit(turn, authority);
  await inFlight.promise;
  const reader = other.stream({ ...turn, afterSequence: 0 }, authority, new AbortController().signal)[Symbol.asyncIterator]();
  expect((await reader.next()).value).toMatchObject({ sequence: 1, type: 'output', data: { tool_call_id: 'call-1' } });
  expect(await other.cancel(turn, authority)).toBe(true);
  expect((await reader.next()).value).toMatchObject({ sequence: 2, type: 'terminal', reason: 'cancelled' });
  await stopped.promise;
  expect(await replay(owner, turn)).toMatchObject([{ sequence: 1 }, { sequence: 2, reason: 'cancelled' }]);
});

it('replays the answer and a persisted failure on another host after completion', async () => {
  const owner = host(0, async ({ task }) => task === 'fail' ? Promise.reject(new Error('provider down')) : { answer: 'src/answer.ts:4' });
  const [answered, failing] = [request('answered-turn', 'answer'), request('failing-turn', 'fail')];
  await owner.submit(answered, authority);
  const { streamRef } = (await owner.submit(failing, authority))!;
  await replay(owner, answered);
  expect(await replay(host(1, vi.fn()), answered)).toMatchObject([
    { sequence: 1, type: 'output', data: { delta: 'src/answer.ts:4' } }, { sequence: 2, type: 'terminal', reason: 'final' }]);
  expect(await replay(host(1, vi.fn()), failing)).toMatchObject([{ sequence: 1, type: 'terminal', reason: 'failed' }]);
  expect((await pools[1]!.query('SELECT status FROM job_queue WHERE id = $1', [streamRef])).rows).toEqual([{ status: 'turn_failed' }]);
});
